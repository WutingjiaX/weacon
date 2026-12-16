import 'server-only';
import type { SessionIdentity } from '../auth';
import { requireDevboxUse } from '../agents/access';
import { analyticsEventId, recordAnalyticsBestEffort } from '../analytics/events';
import { withWeaconTransaction, type WeaconTransaction } from '../rds';
import { getTaskForViewer, type TaskRow } from './registry';
import { isChatProvider, type ChatProvider } from './providers';

export class TaskChatCreationError extends Error {
  constructor(message: string, readonly status: number) { super(message); }
}

export function parseTaskChatCreation(provider: unknown, title: unknown): { provider: ChatProvider; title?: string } {
  if (!isChatProvider(provider)) throw new TaskChatCreationError('invalid chat provider', 400);
  return { provider, title: parseTaskChatTitle(title) };
}

export function parseTaskChatTitle(title: unknown): string | undefined {
  if (title !== undefined && typeof title !== 'string') throw new TaskChatCreationError('invalid chat title', 400);
  const normalized = title?.trim();
  if (normalized && [...normalized].length > 255) throw new TaskChatCreationError('chat title must be at most 255 characters', 400);
  return normalized || undefined;
}

export function canCreateTaskChat(task: Pick<TaskRow, 'workspace_kind' | 'worktree_status' | 'archived_at' | 'status'>): boolean {
  return task.workspace_kind === 'task' && task.worktree_status === 'ready' && !task.archived_at
    && task.status !== 'deleting' && task.status !== 'delete_failed';
}

export async function authorizeTaskChatTarget(identity: SessionIdentity, taskId: string) {
  const task = await getTaskForViewer(identity.ssoId, taskId);
  if (!task) throw new TaskChatCreationError('task not found', 404);
  await requireDevboxUse(task.agent_id, identity);
  return task;
}

export async function withReadyChatTask<T>(task: TaskRow,
  work: (transaction: WeaconTransaction, sourceTask: TaskRow | null) => Promise<T>, sourceTaskId?: string): Promise<T> {
  return withWeaconTransaction(async (transaction) => {
    // Take the same locks for A → B and B → A, before taking any Chat lock.
    const taskIds = sourceTaskId && sourceTaskId !== task.task_id ? [task.task_id, sourceTaskId].sort() : [task.task_id];
    const locked = new Map<string, TaskRow | null>();
    for (const taskId of taskIds) {
      locked.set(taskId, await transaction.queryOne<TaskRow>('SELECT * FROM weacon_tasks WHERE task_id = ? FOR UPDATE', [taskId]));
    }
    const current = locked.get(task.task_id);
    if (!current || current.agent_id !== task.agent_id || !canCreateTaskChat(current)) {
      throw new TaskChatCreationError('任务未就绪、已归档或正在删除，不可创建对话', 409);
    }
    return work(transaction, sourceTaskId ? locked.get(sourceTaskId) ?? null : null);
  });
}

export async function recordTaskChatCreation(creator: string, chatId: string, taskId: string, provider: ChatProvider): Promise<void> {
  await recordAnalyticsBestEffort({
    eventId: analyticsEventId('chat_created', chatId), eventName: 'chat_created', eventSource: 'server',
    actorSsoId: creator, entityType: 'chat', entityId: chatId, correlationId: chatId, result: 'success',
    properties: { chat_id: chatId, task_id: taskId, provider },
  });
}
