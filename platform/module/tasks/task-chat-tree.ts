import 'server-only';

import { queryWeaconRows, type WeaconTransaction } from '../rds';
import { chatCreationLinksSchemaAvailable } from '../rds/schema';

export interface TaskChatTreeLink {
  chat_id: string;
  tree_parent_chat_id: string | null;
}

export interface TaskChatTreeFields extends TaskChatTreeLink {
  tree_has_children: boolean;
}

// Older deletes could leave a Subagent row behind. Check the stored parent
// before applying tree eligibility or any viewer-specific filtering.
export function taskChatListParentExistsSql(chat = 'tc') {
  return `(${chat}.parent_chat_id IS NULL OR EXISTS (
    SELECT 1 FROM weacon_task_chats stored_parent WHERE stored_parent.chat_id = ${chat}.parent_chat_id
  ))`;
}

// All writers link an existing source to a newly inserted chat. Requiring
// that order also makes a malformed historical edge fall back safely.
function eligibleParent(parent: string, chat: string) {
  return `${parent}.task_id = ${chat}.task_id
           AND ${parent}.chat_kind NOT IN ('temporary-chat', 'local-chat')
           AND ${chat}.chat_kind <> 'local-chat'
           AND ${parent}.id < ${chat}.id`;
}

function creationJoins(chat: string, link: string, parent: string) {
  return `LEFT JOIN weacon_chat_creation_links ${link} ON ${link}.target_chat_id = ${chat}.chat_id
             AND ${link}.creation_kind <> 'agent_workspace_mention'
          LEFT JOIN weacon_task_chats ${parent} ON ${parent}.chat_id = ${link}.source_chat_id
             AND ${eligibleParent(parent, chat)}`;
}

function parentSql(hasCreationLinks: boolean) {
  return {
    joins: `${hasCreationLinks ? creationJoins('tc', 'tree_link', 'tree_source') : ''}
            LEFT JOIN weacon_task_chats legacy_parent ON legacy_parent.chat_id = tc.parent_chat_id
               AND ${eligibleParent('legacy_parent', 'tc')}`,
    parent: hasCreationLinks ? 'COALESCE(tree_source.chat_id, legacy_parent.chat_id)' : 'legacy_parent.chat_id',
  };
}

function parentColumn(parent: string) {
  // A collaboration mapped into this Task stays a root here. Its edges belong to the actual Task.
  return `CASE WHEN tc.task_id = ? THEN ${parent} ELSE NULL END AS tree_parent_chat_id`;
}

export async function taskChatBoardProjection(taskId: string) {
  const { parent, joins } = parentSql(await chatCreationLinksSchemaAvailable());
  return {
    fields: `, ${parentColumn(parent)}`,
    fieldParams: [taskId],
    joins,
    predicate: `AND ${taskChatListParentExistsSql()}`,
    predicateParams: [],
  };
}

export function projectTaskChatBoard<T extends TaskChatTreeLink>(rows: readonly T[]) {
  const children = taskChatChildrenByParent(rows);
  const roots = rows.filter((chat) => chat.tree_parent_chat_id === null).map(({ chat_id }): TaskChatTreeFields => ({
    chat_id, tree_parent_chat_id: null, tree_has_children: children.has(chat_id),
  }));
  // A derived Chat can still have a recorded parent that was filtered out.
  // Keep only branches that reach a visible root, in the original board order.
  const pending = roots.map(({ chat_id }) => chat_id);
  const visible = new Set(pending);
  for (let index = 0; index < pending.length; index++) {
    for (const childId of children.get(pending[index]) ?? []) {
      if (visible.has(childId)) continue;
      visible.add(childId);
      pending.push(childId);
    }
  }
  const chats = rows.filter(({ chat_id }) => visible.has(chat_id)).map(({ tree_parent_chat_id, ...chat }) => chat);
  return { chats, roots };
}

function directChildrenSql(hasCreationLinks: boolean, visibleOnly = false) {
  // Each EXISTS starts from an indexed child relation and stops at the first
  // eligible child. Polling never traverses descendants of a root.
  const creationChildren = hasCreationLinks ? `EXISTS (
      SELECT 1 FROM weacon_chat_creation_links child_link
      JOIN weacon_task_chats child_chat ON child_chat.chat_id = child_link.target_chat_id
      WHERE child_link.source_chat_id = tc.chat_id AND ${eligibleParent('tc', 'child_chat')}
        AND child_link.creation_kind <> 'agent_workspace_mention'
        AND child_chat.chat_kind <> 'temporary-chat'
        ${visibleOnly ? `AND ${taskChatListParentExistsSql('child_chat')}` : ''}
    ) OR ` : '';
  const legacyChildren = `EXISTS (
      SELECT 1 FROM weacon_task_chats legacy_child
      ${hasCreationLinks ? creationJoins('legacy_child', 'legacy_link', 'legacy_source') : ''}
      WHERE legacy_child.parent_chat_id = tc.chat_id AND ${eligibleParent('tc', 'legacy_child')}
        AND legacy_child.chat_kind <> 'temporary-chat'
        ${hasCreationLinks ? 'AND legacy_source.chat_id IS NULL' : ''}
    )`;
  return `${creationChildren}${legacyChildren}`;
}

export async function taskChatRootsProjection(taskId: string) {
  const hasCreationLinks = await chatCreationLinksSchemaAvailable();
  const { parent, joins } = parentSql(hasCreationLinks);
  // Collaboration entries mapped from another Task remain independent roots in
  // this list. Their actual Task owns the tree and its visibility boundary.
  return {
    fields: `, NULL AS tree_parent_chat_id,
             (tc.task_id = ? AND (${directChildrenSql(hasCreationLinks, true)})) AS tree_has_children`,
    fieldParams: [taskId],
    joins,
    predicate: `AND (tc.task_id <> ? OR ${parent} IS NULL) AND ${taskChatListParentExistsSql()}`,
    predicateParams: [taskId],
  };
}

/** Run under the Task lock immediately before removing a confirmed Chat. */
export async function taskChatHasChildren(tx: WeaconTransaction, taskId: string, chatId: string): Promise<boolean> {
  const hasCreationLinks = await chatCreationLinksSchemaAvailable(tx);
  const result = await tx.queryOne<{ has_children: number | boolean }>(
    `SELECT (${directChildrenSql(hasCreationLinks)}) AS has_children
       FROM weacon_task_chats tc WHERE tc.task_id = ? AND tc.chat_id = ?`, [taskId, chatId],
  );
  return Number(result?.has_children) === 1;
}

export async function readTaskChatTree(ssoId: string, taskId: string, { tx, forList = false }: {
  tx?: WeaconTransaction;
  forList?: boolean;
} = {}) {
  const { parent, joins } = parentSql(await chatCreationLinksSchemaAvailable(tx));
  const query = tx ? tx.query.bind(tx) : queryWeaconRows;
  // Authorization for this projection is the same as the shared Task list.
  // Read IDs only here, then fetch full rows for the selected branch.
  const links = await query<TaskChatTreeLink>(
    `SELECT tc.chat_id, ${parentColumn(parent)}
       FROM weacon_task_chats tc
       LEFT JOIN weacon_chat_collaborations collaboration ON collaboration.chat_id = tc.chat_id
       ${joins}
      WHERE tc.chat_kind <> 'temporary-chat' AND (tc.chat_kind <> 'local-chat' OR (? = 1 AND tc.owner_sso_id = ?))
        AND (tc.task_id = ? OR (collaboration.source_task_id = ? AND collaboration.source_owner_sso_id = ?))
        ${forList ? `AND ${taskChatListParentExistsSql()}` : ''}`,
    [taskId, forList ? 1 : 0, ssoId, taskId, taskId, ssoId],
  );
  return new Map(links.map((link) => [link.chat_id, link]));
}

export function taskChatTreeRoot(links: ReadonlyMap<string, TaskChatTreeLink>, chatId: string): string | null {
  let link = links.get(chatId);
  while (link && link.tree_parent_chat_id !== null) {
    link = links.get(link.tree_parent_chat_id);
  }
  return link?.chat_id ?? null;
}

function taskChatChildrenByParent(links: Iterable<TaskChatTreeLink>) {
  const children = new Map<string, string[]>();
  for (const { chat_id, tree_parent_chat_id } of links) {
    if (tree_parent_chat_id === null) continue;
    const siblings = children.get(tree_parent_chat_id);
    if (siblings) siblings.push(chat_id);
    else children.set(tree_parent_chat_id, [chat_id]);
  }
  return children;
}

export function taskChatTreeBranch(links: ReadonlyMap<string, TaskChatTreeLink>, rootChatId: string): Map<string, TaskChatTreeFields> {
  const branch = new Map<string, TaskChatTreeFields>();
  if (!links.has(rootChatId)) return branch;

  const children = taskChatChildrenByParent(links.values());
  const pending = [rootChatId];
  while (pending.length) {
    const chatId = pending.pop()!;
    const descendants = children.get(chatId) ?? [];
    branch.set(chatId, {
      chat_id: chatId,
      tree_parent_chat_id: chatId === rootChatId ? null : links.get(chatId)!.tree_parent_chat_id,
      tree_has_children: descendants.length > 0,
    });
    for (const childId of descendants) pending.push(childId);
  }
  return branch;
}
