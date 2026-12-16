import 'server-only';

import type { SessionIdentity } from '../auth';
import { withWeaconTransaction, type WeaconTransaction } from '../rds';
import {
  chatCreationLinksSchemaAvailable, ensureAgentRuntimeSnapshotSchema, ensureChatLineageMessageSchema, ensureDevboxSharingSchema,
} from '../rds/schema';
import { buildChatSearchVisibility, type SearchVisibility } from '../search/visibility.mjs';
import { teamActorIds } from '../teams/http';
import type { ChatProvider } from './providers';
import { getChatForViewer, getTaskForViewer } from './registry';

export interface ChatLineageNode {
  restricted?: false;
  chatId: string;
  taskId: string;
  taskName: string;
  title: string | null;
  provider: ChatProvider;
  devboxOwnerName?: string | null;
  runState?: 'idle' | 'running' | 'stale';
}

export interface ChatLineageEdge {
  sourceChatId: string;
  targetChatId: string;
  kind: string;
  messageCount?: number;
}

export interface ChatLineageResponse {
  ok: true;
  // In v3 this is the entry's creation ancestor, not a unique root of the graph.
  rootChatId: string;
  currentChatId: string;
  // Restricted nodes use graph-local IDs. Real Chat IDs are read capabilities.
  nodes: (ChatLineageNode | { restricted: true; chatId: string })[];
  edges: ChatLineageEdge[];
  truncated: boolean;
}

export class ChatLineageUnavailableError extends Error {}

interface LineageLink extends ChatLineageEdge {
  createdAt: string;
}

const MAX_NODES = 120;
const MAX_DEPTH = 32;
const MAX_EDGES = 240;
function lineageVisibility(actorIds: string[]): SearchVisibility {
  const discovery = buildChatSearchVisibility(actorIds);
  return { ...discovery, sql: `${discovery.sql} AND task.workspace_kind <> 'local' AND chat.chat_kind <> 'local-chat'` };
}
const CHAT_FIELDS = `chat.chat_id AS chatId, chat.task_id AS taskId, task.name AS taskName, chat.title, chat.provider,
  COALESCE(NULLIF(TRIM(devbox_owner.name), ''), NULLIF(TRIM(devbox_owner.username), '')) AS devboxOwnerName,
  CASE
    WHEN JSON_CONTAINS(COALESCE(agent.active_chats, JSON_ARRAY()), JSON_QUOTE(chat.chat_id))
      THEN CASE WHEN agent.runtime_report_at >= CURRENT_TIMESTAMP - INTERVAL 30 SECOND THEN 'running' ELSE 'stale' END
    ELSE 'idle'
  END AS runState`;
const EDGE_FIELDS = `link.source_chat_id AS sourceChatId, link.target_chat_id AS targetChatId,
                     link.creation_kind AS kind, CAST(link.created_at AS CHAR) AS createdAt`;
const CHAT_JOINS = `JOIN weacon_tasks task ON task.task_id = chat.task_id
  JOIN weacon_agents agent ON agent.agent_id = task.agent_id
  LEFT JOIN weacon_users devbox_owner ON devbox_owner.sso_id = agent.owner_sso_id
  LEFT JOIN weacon_requirements requirement ON requirement.id = task.requirement_id
  LEFT JOIN weacon_teams team ON team.id = requirement.team_id
  LEFT JOIN weacon_chat_collaborations collaboration ON collaboration.chat_id = chat.chat_id`;

function placeholders(ids: readonly string[]) {
  return ids.map(() => '?').join(', ');
}

function readParent(tx: WeaconTransaction, chatId: string, visibility: SearchVisibility) {
  return tx.queryOne<LineageLink>(
    `SELECT ${EDGE_FIELDS}
       FROM weacon_chat_creation_links link
       JOIN weacon_task_chats chat ON chat.chat_id = link.source_chat_id
       ${CHAT_JOINS}
      WHERE link.target_chat_id = ? AND ${visibility.sql}`,
    [chatId, ...visibility.params],
  );
}

function readChildren(tx: WeaconTransaction, parentIds: string[], knownIds: string[], visibility: SearchVisibility, limit: number) {
  // The limit comes from the traversal budget. MySQL may reject numeric LIMIT bindings sent as DOUBLE by mysql2.
  return tx.query<LineageLink>(
    `SELECT ${EDGE_FIELDS}
       FROM weacon_chat_creation_links link
       JOIN weacon_task_chats chat ON chat.chat_id = link.target_chat_id
       ${CHAT_JOINS}
      WHERE link.source_chat_id IN (${placeholders(parentIds)})
        AND link.target_chat_id NOT IN (${placeholders(knownIds)}) AND ${visibility.sql}
      ORDER BY link.source_chat_id, link.created_at, link.target_chat_id LIMIT ${limit}`,
    [...parentIds, ...knownIds, ...visibility.params],
  );
}

async function readCreationPath(tx: WeaconTransaction, currentId: string, visibility: SearchVisibility) {
  const nodes = new Set([currentId]);
  const links: LineageLink[] = [];
  const path = [currentId];
  let truncated = false;
  let root = currentId;

  for (;;) {
    const parent = await readParent(tx, root, visibility);
    if (!parent || nodes.has(parent.sourceChatId)) break;
    if (path.length > MAX_DEPTH) {
      truncated = true;
      break;
    }
    root = parent.sourceChatId;
    nodes.add(root);
    path.push(root);
    links.push(parent);
  }
  return { root, path: path.reverse(), links, nodes, truncated };
}

async function readCreationTree(tx: WeaconTransaction, currentId: string, visibility: SearchVisibility) {
  const ancestry = await readCreationPath(tx, currentId, visibility);
  const { root, path, links, nodes } = ancestry;
  let truncated = ancestry.truncated;

  // Preserve the current path through wide levels before adding sibling branches.
  let parents = [root];
  for (let depth = 0; parents.length; depth += 1) {
    const remaining = depth < MAX_DEPTH ? MAX_NODES - nodes.size : 0;
    const children = await readChildren(tx, parents, [...nodes], visibility, remaining + 1);
    if (children.length > remaining) truncated = true;
    const next = path.slice(depth + 1, depth + 2);
    for (const child of children.slice(0, remaining)) {
      nodes.add(child.targetChatId);
      links.push(child);
      next.push(child.targetChatId);
    }
    parents = next;
  }

  return { root, links, truncated };
}

// Each direction has an indexed starting column. Returning the opposite endpoint
// lets the outer visibility predicate cut an entire hidden branch before LIMIT.
function adjacentLinks(direction: 'in' | 'out', ids: string[]) {
  const incoming = direction === 'in';
  const creationNeighbor = incoming ? 'link.source_chat_id' : 'link.target_chat_id';
  const creationStart = incoming ? 'link.target_chat_id' : 'link.source_chat_id';
  const messageNeighbor = incoming ? 'msg.source_chat_id' : 'msg.chat_id';
  const messageStart = incoming ? 'msg.chat_id' : 'msg.source_chat_id';
  // Attribution is written before dispatch. Require acceptance, including a
  // dispatched FIFO item or an accepted steer before the CLI refreshes its receipt.
  // Steering a queued item can create a second attribution for one logical input.
  return `SELECT ${EDGE_FIELDS}, NULL AS messageCount, ${creationNeighbor} AS neighborId
            FROM weacon_chat_creation_links link WHERE ${creationStart} IN (${placeholders(ids)})
          UNION ALL
          SELECT msg.source_chat_id, msg.chat_id, 'message', CAST(MIN(msg.created_at) AS CHAR),
                 COUNT(DISTINCT COALESCE(delivery.source_queue_id, msg.message_id)), ${messageNeighbor}
            FROM weacon_chat_message_attributions msg
            JOIN weacon_task_chats sender ON sender.chat_id = msg.source_chat_id AND sender.task_id = msg.source_task_id
            LEFT JOIN weacon_chat_operation_requests op ON op.actor_sso_id = msg.actor_sso_id
              AND op.request_id = msg.message_id AND op.message_id = msg.message_id AND op.chat_id = msg.chat_id
              AND op.operation IN ('send','queue-add','steer')
            LEFT JOIN weacon_chat_message_queue queued ON queued.chat_id = msg.chat_id AND queued.message_id = msg.message_id
              AND queued.action_id = msg.action_id
            LEFT JOIN weacon_chat_message_deliveries delivery ON delivery.chat_id = msg.chat_id
              AND delivery.message_id = msg.message_id AND delivery.attempt_id = msg.action_id AND delivery.status = 'accepted'
           WHERE ${messageStart} IN (${placeholders(ids)}) AND msg.source = 'cli' AND msg.source_chat_id <> msg.chat_id
             AND (op.status = 'accepted' OR queued.dispatched_at IS NOT NULL OR queued.status IN ('running','succeeded')
                  OR delivery.message_id IS NOT NULL)
           GROUP BY msg.source_chat_id, msg.chat_id`;
}

function readNeighbors(tx: WeaconTransaction, frontier: string[], expanded: string[], visibility: SearchVisibility) {
  // An edge within a single frontier can appear in both directions of the scan.
  return tx.query<LineageLink>(
    `SELECT DISTINCT adjacent.sourceChatId, adjacent.targetChatId, adjacent.kind, adjacent.createdAt, adjacent.messageCount
       FROM (${adjacentLinks('out', frontier)} UNION ALL ${adjacentLinks('in', frontier)}) adjacent
       JOIN weacon_task_chats chat ON chat.chat_id = adjacent.neighborId
       ${CHAT_JOINS}
      WHERE ${visibility.sql} ${expanded.length ? `AND adjacent.neighborId NOT IN (${placeholders(expanded)})` : ''}
      ORDER BY adjacent.createdAt, adjacent.sourceChatId, adjacent.targetChatId, adjacent.kind LIMIT ${MAX_EDGES + 1}`,
    [...frontier, ...frontier, ...frontier, ...frontier, ...visibility.params, ...expanded],
  );
}

async function readGraph(tx: WeaconTransaction, currentId: string, visibility: SearchVisibility) {
  // Keep the current creation path even in a wide graph. A message never
  // re-parents a Chat. Traverse from the entry so its direct calls come first.
  const { root, nodes, links, truncated: pathTruncated } = await readCreationPath(tx, currentId, visibility);
  const reserved = new Set(links.map(link => link.targetChatId));
  const visited = new Set([currentId]);
  const expanded: string[] = [];
  let truncated = pathTruncated;
  let frontier = [currentId];
  for (let depth = 0; frontier.length; depth++) {
    const adjacent = await readNeighbors(tx, frontier, expanded, visibility);
    expanded.push(...frontier);
    const next: string[] = [];
    for (const link of adjacent) {
      const { sourceChatId, targetChatId, kind } = link;
      const neighbor = visited.has(sourceChatId) ? targetChatId : sourceChatId;
      const onPath = kind !== 'message' && reserved.has(targetChatId);
      const beyondNodeLimit = !nodes.has(neighbor) && (depth >= MAX_DEPTH || nodes.size >= MAX_NODES);
      if (!onPath && (links.length >= MAX_EDGES || beyondNodeLimit)) {
        truncated = true;
        continue;
      }
      if (!onPath) links.push(link);
      if (!visited.has(neighbor)) {
        nodes.add(neighbor);
        visited.add(neighbor);
        next.push(neighbor);
      }
    }
    frontier = next;
  }
  return { root, links, truncated };
}

export async function readChatLineage(identity: SessionIdentity, chatId: string, version: 1 | 2 | 3 = 1): Promise<ChatLineageResponse | null> {
  const chat = await getChatForViewer(identity.ssoId, chatId);
  if (!chat || chat.chat_kind === 'local-chat' || chat.chat_kind === 'temporary-chat') return null;
  const task = await getTaskForViewer(identity.ssoId, chat.task_id);
  if (!task || task.workspace_kind === 'local') return null;
  if (!await chatCreationLinksSchemaAvailable()) throw new ChatLineageUnavailableError('调用链暂不可用');
  if (version === 3) {
    try { await ensureChatLineageMessageSchema(); }
    catch (cause) { throw new ChatLineageUnavailableError('调用链暂不可用', { cause }); }
  }
  await Promise.all([ensureDevboxSharingSchema(), ensureAgentRuntimeSnapshotSchema()]);

  const visibility = lineageVisibility(teamActorIds(identity));
  const linkedChat: ChatLineageNode = {
    chatId: chat.chat_id, taskId: task.task_id, taskName: task.name, title: chat.title, provider: chat.provider,
  };
  const single: ChatLineageResponse = {
    ok: true, rootChatId: chat.chat_id, currentChatId: chat.chat_id, nodes: [linkedChat], edges: [], truncated: false,
  };
  return withWeaconTransaction(async (tx) => {
    let scope = visibility;
    if (version === 1) {
      // Older clients treat every node as a working Chat URL.
      const discoverable = await tx.queryOne(
        `SELECT chat.chat_id FROM weacon_task_chats chat ${CHAT_JOINS}
          WHERE chat.chat_id = ? AND ${visibility.sql} LIMIT 1`,
        [chat.chat_id, ...visibility.params],
      );
      if (!discoverable) return single;
    } else if (chat.owner_sso_id !== identity.ssoId) {
      // Shared topology is bounded by the Chat owner's discoverable paths.
      // Resolve the owner's membership aliases on the server, within this snapshot.
      const owner = await tx.queryOne<{ email: string | null }>(
        'SELECT email FROM weacon_users WHERE sso_id = ? LIMIT 1', [chat.owner_sso_id],
      );
      if (!owner) return single;
      scope = lineageVisibility([chat.owner_sso_id, owner.email ?? '']);
    }
    const read = version === 3 ? readGraph : readCreationTree;
    const { root, links, truncated } = await read(tx, chat.chat_id, scope);
    // The reserved path was walked backwards. Restore stable sibling order for layout.
    links.sort((left, right) => left.createdAt.localeCompare(right.createdAt)
      || left.targetChatId.localeCompare(right.targetChatId)
      || left.sourceChatId.localeCompare(right.sourceChatId) || left.kind.localeCompare(right.kind));
    const ids = [...new Set([root, ...links.map(link => link.targetChatId), ...links.map(link => link.sourceChatId)])];
    const visible = await tx.query<ChatLineageNode>(
      `SELECT ${CHAT_FIELDS} FROM weacon_task_chats chat
         ${CHAT_JOINS}
        WHERE chat.chat_id IN (${placeholders(ids)}) AND ${visibility.sql}`,
      [...ids, ...visibility.params],
    );
    const byId = new Map(visible.map((node) => [node.chatId, node]));
    // The URL itself grants a read of this Chat, but not its DevBox owner's profile.
    if (!byId.has(chat.chat_id)) byId.set(chat.chat_id, linkedChat);
    if (version === 1 && ids.some((id) => !byId.has(id))) return single;
    const nodes = ids.map((id, index) => byId.get(id) ?? { restricted: true as const, chatId: `restricted:${index}` });
    const publicIds = new Map(ids.map((id, index) => [id, nodes[index].chatId]));
    return {
      ok: true,
      rootChatId: publicIds.get(root)!,
      currentChatId: chat.chat_id,
      nodes,
      edges: links.map(({ sourceChatId, targetChatId, kind, messageCount }) => ({
        sourceChatId: publicIds.get(sourceChatId)!, targetChatId: publicIds.get(targetChatId)!, kind,
        ...(messageCount && byId.has(sourceChatId) && byId.has(targetChatId) ? { messageCount: Number(messageCount) } : {}),
      })),
      truncated,
    };
  });
}
