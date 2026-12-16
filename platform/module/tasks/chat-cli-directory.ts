import 'server-only';
import type { SessionIdentity } from '../auth';
import { listConfigSummaries, readConfigReference } from '../agent-configs/store';
import { requireTeamAgentAccess } from '../agent-configs/access';
import { queryWeaconRows } from '../rds';
import { localChatsSchemaAvailable, localFolderArchiveBridgeAvailable } from '../rds/schema';
import { buildLocalChatDiscovery } from '../local-chats/discovery-policy.mjs';
import { listMyTeams } from '../teams/service';
import { CHAT_CREATION_TARGET_ID, listChatCreationDevboxes, listChatCreationTasks } from './chat-creation-targets';
import type { ChatOperationResult } from './chat-operation-requests';
import { TaskChatCreationError } from './create-task-chat';

const pageSize = 50;
const positive = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
const validId = (value: unknown): value is string => typeof value === 'string' && CHAT_CREATION_TARGET_ID.test(value);

type Selector =
  | { kind: 'devboxes'; search: string; after?: string }
  | { kind: 'tasks'; search: string; after?: string; devboxId: string }
  | { kind: 'chats'; search: string; after?: string; devboxId?: string; taskId?: string; chatId?: string }
  | { kind: 'agents'; search: string; after?: string; configId?: number; teamId?: number };

function invalid(): never {
  throw new TaskChatCreationError('无效的 Weacon 选择器参数', 400);
}

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) invalid();
  return value as Record<string, unknown>;
}

export function validateChatDirectoryRequest(value: unknown) {
  const body = record(value);
  if (body.operation !== 'directory' || !validId(body.agentId)
    || Object.keys(body).some((key) => !['operation', 'agentId', 'selector'].includes(key))) invalid();
  const input = record(body.selector);
  const { kind, devboxId, taskId, chatId, configId, teamId, after, search = '' } = input;
  const common = ['kind', 'search', 'after'];
  const optional = kind === 'devboxes' ? [] : kind === 'tasks' ? ['devboxId']
    : kind === 'chats' ? ['devboxId', 'taskId', 'chatId'] : kind === 'agents' ? ['configId', 'teamId'] : invalid();
  if (Object.keys(input).some((key) => !common.includes(key) && !optional.includes(key))
    || typeof search !== 'string' || search.length > 200
    || after !== undefined && (typeof after !== 'string' || !/^\d{1,20}$/.test(after))) invalid();
  const options = { search: search.trim(), after };
  let selector: Selector;
  switch (kind) {
    case 'devboxes':
      selector = { kind, ...options };
      break;
    case 'tasks':
      if (!validId(devboxId)) invalid();
      selector = { kind, ...options, devboxId };
      break;
    case 'chats':
      if (devboxId !== undefined && !validId(devboxId) || taskId !== undefined && (!validId(taskId) || !devboxId)
        || chatId !== undefined && (!validId(chatId) || !taskId || after !== undefined || search)) invalid();
      selector = { kind, ...options, devboxId, taskId, chatId };
      break;
    case 'agents':
      if (configId !== undefined && (!positive(configId) || after !== undefined || search)
        || teamId !== undefined && (!positive(teamId) || configId === undefined)) invalid();
      selector = { kind, ...options, configId, teamId };
      break;
    default:
      return invalid();
  }
  return { operation: 'directory' as const, agentId: body.agentId, selector };
}

function page<T>(items: T[], after = '0') {
  const start = Number(after);
  if (!Number.isSafeInteger(start)) invalid();
  return { items: items.slice(start, start + pageSize), nextCursor: start + pageSize < items.length ? String(start + pageSize) : null };
}

function matches(search: string, ...values: string[]) {
  const content = values.join(' ').normalize('NFKC').toLowerCase();
  return search.normalize('NFKC').toLowerCase().split(/\s+/u).every((term) => content.includes(term));
}

async function listAgents(identity: SessionIdentity, input: Extract<Selector, { kind: 'agents' }>) {
  if (input.configId !== undefined) {
    const owner = input.teamId === undefined ? { type: 'personal' as const } : { type: 'team' as const, teamId: input.teamId };
    const { id, name, scope, teamId, readonly } = await readConfigReference(identity, owner, input.configId, undefined, true);
    const canDispatch = teamId === undefined ? !readonly : await requireTeamAgentAccess(identity, teamId) !== 'observer';
    return { items: [{ configId: id, name, scope, teamId, canDispatch }], nextCursor: null };
  }
  const teams = (await listMyTeams([identity.email, identity.ssoId])).filter((team) => !team.archived_at);
  const [personal, configsByTeam] = await Promise.all([
    listConfigSummaries(identity, { type: 'personal' }),
    Promise.all(teams.map(async (team) => ({
      teamName: team.name, configs: await listConfigSummaries(identity, { type: 'team', teamId: Number(team.id) }),
      canDispatch: team.my_role !== 'observer',
    }))),
  ]);
  const items = [
    ...personal.map((item) => ({ configId: item.id, name: item.name, scope: item.scope, teamId: item.teamId, teamName: '个人', canDispatch: !item.readonly })),
    ...configsByTeam.flatMap(({ teamName, configs, canDispatch }) =>
      configs.map((item) => ({ configId: item.id, name: item.name, scope: item.scope, teamId: item.teamId, teamName, canDispatch }))),
  ].filter((item) => matches(input.search, item.name, item.teamName, String(item.configId)));
  return page(items, input.after);
}

interface ChatDirectoryRow {
  id: string | number; chat_id: string; title: string | null; provider: string; chat_kind: string;
  task_id: string; task_name: string; agent_id: string;
}

async function listChats(identity: SessionIdentity, devboxes: Awaited<ReturnType<typeof listChatCreationDevboxes>>,
  input: Extract<Selector, { kind: 'chats' }>,
) {
  if (!devboxes.length) return { items: [], nextCursor: null };
  const accessible = new Map(devboxes.map((item) => [item.devboxId, item.name]));
  const filter: string[] = [
    `task.agent_id IN (${devboxes.map(() => '?').join(',')})`,
    "(task.workspace_kind = 'local' OR (task.workspace_kind = 'task' AND task.worktree_status = 'ready'))",
    "task.archived_at IS NULL AND task.status NOT IN ('deleting', 'delete_failed')",
    "chat.owner_sso_id = ? AND chat.chat_kind <> 'temporary-chat'",
  ];
  const params: string[] = [...accessible.keys(), identity.ssoId];
  const discovery = buildLocalChatDiscovery([identity.ssoId], await localChatsSchemaAvailable());
  filter.push(discovery.sql);
  params.push(...discovery.params);
  if (await localFolderArchiveBridgeAvailable()) {
    filter.push(`(task.workspace_kind <> 'local' OR EXISTS (
      SELECT 1 FROM weacon_local_task_bindings binding
        JOIN weacon_local_folders folder ON folder.folder_id = binding.folder_id
       WHERE binding.task_id = task.task_id AND folder.owner_sso_id = task.owner_sso_id
         AND folder.agent_id = task.agent_id AND folder.archived_at IS NULL
    ))`);
  }
  if (input.taskId) {
    filter.push('task.task_id = ?');
    params.push(input.taskId);
  }
  if (input.chatId) {
    filter.push('chat.chat_id = ?');
    params.push(input.chatId);
  }
  if (input.after) {
    filter.push('chat.id < ?');
    params.push(input.after);
  }
  for (const term of input.search.split(/\s+/u).filter(Boolean)) {
    const pattern = `%${term.replace(/[!%_]/g, '!$&')}%`;
    filter.push(`(chat.title LIKE ? ESCAPE '!' OR task.name LIKE ? ESCAPE '!'
      OR COALESCE(NULLIF(agent.name, ''), agent.hostname, agent.agent_id) LIKE ? ESCAPE '!' OR chat.chat_id = ?)`);
    params.push(pattern, pattern, pattern, term);
  }
  const rows = await queryWeaconRows<ChatDirectoryRow>(
    `SELECT chat.id, chat.chat_id, chat.title, chat.provider, chat.chat_kind,
            task.task_id, task.name AS task_name, task.agent_id
       FROM weacon_task_chats chat JOIN weacon_tasks task ON task.task_id = chat.task_id
       JOIN weacon_agents agent ON agent.agent_id = task.agent_id
      WHERE ${filter.join(' AND ')} ORDER BY chat.id DESC LIMIT ${pageSize + 1}`, params);
  return {
    items: rows.slice(0, pageSize).map((row) => ({
      chatId: row.chat_id, name: row.title?.trim() || '未命名对话', provider: row.provider,
      devboxId: row.agent_id, devboxName: accessible.get(row.agent_id), taskId: row.task_id, taskName: row.task_name,
      local: row.chat_kind === 'local-chat',
    })),
    nextCursor: rows.length > pageSize ? String(rows[pageSize - 1].id) : null,
  };
}

export async function executeChatDirectory(input: Selector, identity: SessionIdentity): Promise<ChatOperationResult> {
  if (input.kind === 'agents') return { statusCode: 200, body: { ok: true, ...await listAgents(identity, input) } };
  const devboxes = await listChatCreationDevboxes(identity, 'devboxId' in input ? input.devboxId : undefined);
  if (input.kind === 'devboxes') {
    return { statusCode: 200, body: { ok: true, ...page(devboxes.filter((item) => matches(input.search, item.name, item.devboxId)), input.after) } };
  }
  if (input.kind === 'tasks') {
    const tasks = await listChatCreationTasks(identity, [input.devboxId]);
    if (await localChatsSchemaAvailable()) {
      const archiveClause = await localFolderArchiveBridgeAvailable() ? 'AND folder.archived_at IS NULL' : '';
      const local = await queryWeaconRows<{ taskId: string; name: string }>(
        `SELECT task.task_id AS taskId, task.name
           FROM weacon_tasks task JOIN weacon_local_task_bindings binding ON binding.task_id = task.task_id
           JOIN weacon_local_folders folder ON folder.folder_id = binding.folder_id
             AND folder.owner_sso_id = task.owner_sso_id AND folder.agent_id = task.agent_id
           JOIN weacon_agents agent ON agent.agent_id = task.agent_id
          WHERE task.agent_id = ? AND task.owner_sso_id = ? AND task.owner_sso_id = agent.owner_sso_id
            AND task.workspace_kind = 'local' AND task.archived_at IS NULL AND binding.hidden_at IS NULL
            AND task.status NOT IN ('deleting', 'delete_failed') ${archiveClause}
          ORDER BY task.id DESC`, [input.devboxId, identity.ssoId]);
      tasks.push(...local.map((task) => ({ ...task, devboxId: input.devboxId })));
    }
    return { statusCode: 200, body: { ok: true, ...page(tasks.filter((item) => matches(input.search, item.name, item.taskId)), input.after) } };
  }
  return { statusCode: 200, body: { ok: true, ...await listChats(identity, devboxes, input) } };
}
