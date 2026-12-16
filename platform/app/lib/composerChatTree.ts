import type { LocalBranchSummary, LocalFolderSummary } from '@/module/local-chats/types';
import type { ChatProvider } from '@/module/tasks/providers';
import { newestFirst, orderChatsWithSubagents, promoteCurrent, sortAgents } from './taskTreeOrder';
import { withBase } from './basePath';

export interface ChatTreeMention {
  kind: 'chat'; id: string; chatId: string; label: string; detail?: string; provider?: ChatProvider; enabled: boolean;
}
export interface TreeTask {
  task_id: string; agent_id: string; name: string; created_at?: string; pinned_at?: string | null;
  workspace_kind?: string; archived_at?: string | null;
}
export interface TreeAgent {
  agent_id: string; name?: string | null; hostname?: string | null; access_role?: string;
}
export interface TreeChat {
  chat_id: string; title: string | null; provider: ChatProvider; session_id: string | null;
  created_at: string; id?: number; pinned_at?: string | null; last_user_message_at?: string | null;
  chat_kind?: string; parent_chat_id?: string | null; session_task_name?: string;
}
export interface ChatTreeContext {
  task: TreeTask;
  localTreePath?: { agentId: string; folderId: string; taskId: string; chatId: string };
}
export interface ChatTreeNode {
  key: string; label: string; kind: 'agent' | 'task' | 'chat' | 'archive' | 'local' | 'folder' | 'branch';
  agentId: string; taskId?: string; folderId?: string; owner?: boolean; badge?: string;
  mention?: ChatTreeMention; child?: boolean;
}
export interface ChatTreeLayer { items: ChatTreeNode[]; loading?: boolean; error?: string }

export async function treeJson<T>(path: string, signal: AbortSignal): Promise<T> {
  const res = await fetch(withBase(path), { cache: 'no-store', signal });
  const body = await res.json();
  if (!res.ok || !body.ok) throw new Error(body.error || '加载失败，请重试');
  return body as T;
}

export function agentNodes(agents: TreeAgent[], context: ChatTreeContext): ChatTreeNode[] {
  return promoteCurrent(sortAgents(agents), (agent) => agent.agent_id === context.task.agent_id).map((agent) => ({
    key: `agent:${agent.agent_id}`, label: agent.name || agent.hostname || agent.agent_id.slice(0, 8),
    kind: 'agent', agentId: agent.agent_id, owner: agent.access_role === 'owner',
    badge: agent.agent_id === context.task.agent_id ? '当前 DevBox' : undefined,
  }));
}

function taskNode(task: TreeTask, context: ChatTreeContext): ChatTreeNode {
  return { key: `task:${task.task_id}`, label: task.name, kind: 'task', agentId: task.agent_id, taskId: task.task_id,
    badge: task.task_id === context.task.task_id ? '当前 Task' : undefined };
}

export function chatNodes(chats: TreeChat[], parent: ChatTreeNode, sourceChatId: string): ChatTreeNode[] {
  // Temporary chats are never references. Keep unsent chats visible, with a reason.
  const ordered = orderChatsWithSubagents(newestFirst(chats.filter((chat) => chat.chat_kind !== 'temporary-chat')));
  return ordered.filter((chat) => chat.chat_id !== sourceChatId).map((chat) => ({
    key: `${parent.key}/chat:${chat.chat_id}`, label: chat.title || '未命名会话', kind: 'chat',
    agentId: parent.agentId, taskId: parent.taskId, child: Boolean(chat.parent_chat_id),
    mention: { kind: 'chat', id: `chat:${chat.chat_id}`, chatId: chat.chat_id, label: chat.title || '未命名会话',
      provider: chat.provider, enabled: Boolean(chat.session_id), detail: chat.session_id ? undefined : '尚未生成 session' },
  }));
}

async function localLayer<T>(params: Record<string, string>, signal: AbortSignal): Promise<T[]> {
  const items: T[] = [], cursors = new Set<string>();
  let after: string | null = null;
  do {
    const query: URLSearchParams = new URLSearchParams({ ...params, limit: '100', ...(after ? { after } : {}) });
    const page: { items: T[]; nextCursor: string | null } = await treeJson(`/api/tasks/local-tree?${query}`, signal);
    if (signal.aborted) throw new DOMException('Aborted', 'AbortError');
    items.push(...page.items);
    after = page.nextCursor;
    if (after && cursors.has(after)) throw new Error('分页状态异常，请重试');
    if (after) cursors.add(after);
  } while (after);
  return items;
}

export async function loadChatTreeChildren(node: ChatTreeNode, context: ChatTreeContext, sourceChatId: string, signal: AbortSignal): Promise<ChatTreeNode[]> {
  const agentId = node.agentId;
  if (node.kind === 'agent' || node.kind === 'archive') {
    const query = new URLSearchParams({ agentId, ...(node.kind === 'archive' ? { archived: 'true' } : {}) });
    const body = await treeJson<{ tasks: TreeTask[] }>(`/api/tasks?${query}`, signal);
    let tasks = body.tasks;
    const current = context.task;
    if (node.kind === 'agent' && current.agent_id === agentId && current.workspace_kind !== 'local'
      && !tasks.some((task) => task.task_id === current.task_id)) tasks = [current, ...tasks];
    if (node.kind === 'archive') tasks = tasks.filter((task) => task.task_id !== current.task_id);
    const sorted = newestFirst(tasks.map((task) => ({ ...task, created_at: task.created_at ?? '' })));
    const nodes = promoteCurrent(sorted, (task) => task.task_id === current.task_id).map((task) => taskNode(task, context));
    if (node.kind === 'agent') {
      if (node.owner) nodes.push({ key: `local:${agentId}`, label: '本地会话', kind: 'local', agentId });
      nodes.push({ key: `archive:${agentId}`, label: '已归档 Task', kind: 'archive', agentId });
    }
    return nodes;
  }
  if (node.kind === 'task') {
    const body = await treeJson<{ chats: TreeChat[] }>(`/api/tasks/${encodeURIComponent(node.taskId!)}/chats`, signal);
    return chatNodes(body.chats, node, sourceChatId);
  }
  if (node.kind === 'local') {
    const folders = await localLayer<LocalFolderSummary>({ agentId, level: 'folders' }, signal);
    return promoteCurrent(folders, (folder) => folder.folderId === context.localTreePath?.folderId).map((folder) => ({
      key: `folder:${folder.folderId}`, label: folder.name, kind: 'folder', agentId, folderId: folder.folderId,
    }));
  }
  if (node.kind === 'folder') {
    const branches = await localLayer<LocalBranchSummary>({ agentId, folderId: node.folderId!, level: 'branches' }, signal);
    return promoteCurrent([...branches].sort((a, b) => b.task.created_at.localeCompare(a.task.created_at)),
      (branch) => branch.task.task_id === context.task.task_id).map((branch) => ({
        key: `branch:${branch.task.task_id}`, label: branch.branchName || branch.task.name, kind: 'branch',
        agentId, folderId: node.folderId, taskId: branch.task.task_id,
        badge: branch.task.task_id === context.task.task_id ? '当前 Task' : undefined,
      }));
  }
  if (node.kind === 'branch') {
    return chatNodes(await localLayer<TreeChat>({ agentId, folderId: node.folderId!, taskId: node.taskId!, level: 'chats' }, signal), node, sourceChatId);
  }
  return [];
}

export function currentTreePath(context: ChatTreeContext): string[] {
  const path = context.localTreePath;
  return path ? [`agent:${path.agentId}`, `local:${path.agentId}`, `folder:${path.folderId}`, `branch:${path.taskId}`]
    : [`agent:${context.task.agent_id}`, `task:${context.task.task_id}`];
}
