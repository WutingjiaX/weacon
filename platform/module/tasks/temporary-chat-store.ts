import 'server-only';

import { randomUUID } from 'node:crypto';
import { queryOneWeaconRow, executeWeacon, withWeaconTransaction, type WeaconTransaction } from '../rds';
import { ensureTemporaryChatSchema, ensureChatTemporarySchema, chatTemporarySchemaAvailable } from '../rds/schema';
import type { ChatProvider } from './providers';

export type TemporaryChatProvider = ChatProvider;
export interface TemporaryChatSlot {
  main_chat_id?: string;
  task_id: string;
  chat_id: string | null;
  generation: number;
  state: 'ready' | 'resetting' | 'cleanup_failed';
  reset_request_id: string | null;
  pending_chat_id: string | null;
  pending_provider: TemporaryChatProvider | null;
  last_error: string | null;
}

export class TemporaryChatError extends Error {
  constructor(message: string, readonly status = 409) { super(message); }
}

function storage(taskId: string, mainChatId?: string) {
  return mainChatId ? { table: 'weacon_chat_temporary_chats', where: 'task_id = ? AND main_chat_id = ?', args: [taskId, mainChatId] }
    : { table: 'weacon_task_temporary_chats', where: 'task_id = ?', args: [taskId] };
}

export async function getTemporaryChatSlot(taskId: string, mainChatId?: string): Promise<TemporaryChatSlot | null> {
  await (mainChatId ? ensureChatTemporarySchema() : ensureTemporaryChatSchema());
  const s = storage(taskId, mainChatId);
  return queryOneWeaconRow<TemporaryChatSlot>(`SELECT * FROM ${s.table} WHERE ${s.where}`, s.args);
}

async function findSlot(chatId: string, tx?: WeaconTransaction): Promise<TemporaryChatSlot | null> {
  const query = tx ? tx.queryOne.bind(tx) : queryOneWeaconRow;
  const lock = tx ? ' FOR UPDATE' : '';
  if (await chatTemporarySchemaAvailable()) {
    const slot = await query<TemporaryChatSlot>(`SELECT * FROM weacon_chat_temporary_chats WHERE chat_id = ?${lock}`, [chatId]);
    if (slot) return slot;
  }
  await ensureTemporaryChatSchema();
  return query<TemporaryChatSlot>(`SELECT * FROM weacon_task_temporary_chats WHERE chat_id = ?${lock}`, [chatId]);
}

/** Called only for a Chat already identified as temporary, so old schemas keep working. */
export async function requireCurrentTemporaryChat(chatId: string): Promise<{ generation: number; mainChatId?: string }> {
  const slot = await findSlot(chatId);
  if (!slot || slot.state !== 'ready') throw new TemporaryChatError('临时对话已被替换或正在重置，请刷新侧栏');
  return { generation: Number(slot.generation), ...(slot.main_chat_id ? { mainChatId: slot.main_chat_id } : {}) };
}

export async function isCurrentTemporaryChat(chatId: string): Promise<boolean> {
  try { await requireCurrentTemporaryChat(chatId); return true; }
  catch (error) { if (error instanceof TemporaryChatError) return false; throw error; }
}

/** Queue writes take the same slot lock as reset; late drafts cannot resurrect old queues. */
export async function lockCurrentTemporaryChat(tx: WeaconTransaction, chatId: string): Promise<void> {
  const slot = await findSlot(chatId, tx);
  if (!slot || slot.state !== 'ready') throw new TemporaryChatError('临时对话已被替换或正在重置');
}

export interface TemporaryChatResetInput {
  taskId: string;
  mainChatId?: string;
  requestId: string;
  expectedGeneration: number;
  provider: TemporaryChatProvider;
}

export async function beginTemporaryChatReset(input: TemporaryChatResetInput): Promise<TemporaryChatSlot> {
  await (input.mainChatId ? ensureChatTemporarySchema() : ensureTemporaryChatSchema());
  const s = storage(input.taskId, input.mainChatId);
  return withWeaconTransaction(async (tx) => {
    // Task lock serializes first-slot insertion with workspace archive/delete.
    const task = await tx.queryOne<{ workspace_kind: string; worktree_status: string; status: string; archive_job_id: unknown; archived_at: unknown }>(
      'SELECT workspace_kind, worktree_status, status, archive_job_id, archived_at FROM weacon_tasks WHERE task_id = ? FOR UPDATE', [input.taskId],
    );
    if (!task || task.workspace_kind !== 'task' || task.worktree_status !== 'ready' || task.archived_at || task.archive_job_id
      || ['deleting', 'delete_failed', 'archiving', 'archived'].includes(task.status)) {
      throw new TemporaryChatError('工作区未就绪或已归档，不可创建临时对话');
    }
    if (input.mainChatId) {
      const main = await tx.queryOne<{ provider: ChatProvider; chat_kind: string }>(
        'SELECT provider, chat_kind FROM weacon_task_chats WHERE chat_id = ? AND task_id = ? FOR UPDATE', [input.mainChatId, input.taskId],
      );
      if (!main || !['task-chat', 'feature-chat'].includes(main.chat_kind) || main.provider !== input.provider) {
        throw new TemporaryChatError('主对话不存在、类型已变化或不属于此工作区');
      }
      await tx.execute('INSERT IGNORE INTO weacon_chat_temporary_chats (main_chat_id, task_id) VALUES (?, ?)', [input.mainChatId, input.taskId]);
    } else await tx.execute('INSERT IGNORE INTO weacon_task_temporary_chats (task_id) VALUES (?)', [input.taskId]);
    const slot = (await tx.queryOne<TemporaryChatSlot>(
      `SELECT * FROM ${s.table} WHERE ${s.where} FOR UPDATE`, s.args,
    ))!;
    const generation = Number(slot.generation);
    if (slot.reset_request_id === input.requestId) {
      const originalGeneration = slot.state === 'ready' ? generation - 1 : generation;
      if (input.expectedGeneration !== originalGeneration || input.provider !== slot.pending_provider) {
        throw new TemporaryChatError('新建请求 ID 已用于其他临时对话');
      }
      return slot;
    }
    if (slot.state !== 'ready' || input.expectedGeneration !== generation) {
      throw new TemporaryChatError('临时对话已变化或有新建操作尚未完成，请刷新后重试');
    }
    const next: TemporaryChatSlot = { ...slot, state: 'resetting', reset_request_id: input.requestId,
      pending_chat_id: randomUUID(), pending_provider: input.provider, last_error: null };
    await tx.execute(
      `UPDATE ${s.table} SET state = 'resetting', reset_request_id = ?,
        pending_chat_id = ?, pending_provider = ?, last_error = NULL WHERE ${s.where}`,
      [input.requestId, next.pending_chat_id, input.provider, ...s.args],
    );
    return next;
  });
}

export async function failTemporaryChatReset(taskId: string, requestId: string, message: string, mainChatId?: string): Promise<void> {
  const s = storage(taskId, mainChatId);
  await executeWeacon(
    `UPDATE ${s.table} SET state = 'cleanup_failed', last_error = ?
      WHERE ${s.where} AND reset_request_id = ? AND state <> 'ready'`,
    [message.slice(0, 512), ...s.args, requestId],
  );
}

export async function completeTemporaryChatReset(taskId: string, requestId: string, mainChatId?: string): Promise<void> {
  const s = storage(taskId, mainChatId);
  await withWeaconTransaction(async (tx) => {
    const task = await tx.queryOne<{ owner_sso_id: string; status: string; archive_job_id: unknown; archived_at: unknown }>(
      'SELECT owner_sso_id, status, archive_job_id, archived_at FROM weacon_tasks WHERE task_id = ? FOR UPDATE', [taskId],
    );
    if (!task || task.archived_at || task.archive_job_id || ['deleting', 'delete_failed', 'archiving', 'archived'].includes(task.status)) {
      throw new TemporaryChatError('工作区已删除或归档');
    }
    let mainProvider: ChatProvider | undefined;
    if (mainChatId) {
      const main = await tx.queryOne<{ provider: ChatProvider; chat_kind: string }>(
        'SELECT provider, chat_kind FROM weacon_task_chats WHERE chat_id = ? AND task_id = ? FOR UPDATE', [mainChatId, taskId],
      );
      if (!main || !['task-chat', 'feature-chat'].includes(main.chat_kind)) throw new TemporaryChatError('主对话已删除或不可操作');
      mainProvider = main.provider;
    }
    const slot = await tx.queryOne<TemporaryChatSlot>(
      `SELECT * FROM ${s.table} WHERE ${s.where} FOR UPDATE`, s.args,
    );
    if (!slot || slot.reset_request_id !== requestId) throw new TemporaryChatError('临时对话的新建操作已过期');
    if (slot.state === 'ready') return;
    if (!slot.pending_chat_id || !slot.pending_provider) throw new TemporaryChatError('临时对话的新建状态不完整');
    if (mainProvider && mainProvider !== slot.pending_provider) throw new TemporaryChatError('主对话类型已变化，请刷新后重试');
    if (slot.chat_id) {
      // The native reset has already fenced and stopped this Chat. Delete its
      // metadata and queue atomically with publishing the replacement.
      await cleanupTemporaryChatMetadata(tx, slot.chat_id);
    }
    await tx.execute(
      `INSERT INTO weacon_task_chats (chat_id, task_id, owner_sso_id, provider, chat_kind, title, title_source, status)
        VALUES (?, ?, ?, ?, 'temporary-chat', '临时对话', 'explicit', NULL)`,
      [slot.pending_chat_id, taskId, task.owner_sso_id, slot.pending_provider],
    );
    await tx.execute(
      `UPDATE ${s.table} SET chat_id = pending_chat_id, generation = generation + 1,
        state = 'ready', last_error = NULL WHERE ${s.where}`, s.args,
    );
  });
}

async function cleanupTemporaryChatMetadata(tx: WeaconTransaction, chatId: string): Promise<void> {
  await (await import('./user-session-reference-store')).scheduleUserSessionReferenceCleanup({ targetChatId: chatId, sourceChatId: chatId }, tx);
  await (await import('./chat-message-attributions')).deleteChatMessageMetadata(tx, { chatId });
  await tx.execute('DELETE FROM weacon_chat_message_deliveries WHERE chat_id = ?', [chatId]);
  await tx.execute('DELETE FROM weacon_chat_message_queue WHERE chat_id = ?', [chatId]);
  await tx.execute('DELETE FROM weacon_chat_resources WHERE chat_id = ?', [chatId]);
  await tx.execute('DELETE FROM weacon_task_chats WHERE chat_id = ? AND chat_kind = \'temporary-chat\'', [chatId]);
}

/** Caller holds the Task and parent Chat locks; native deletion has fenced its private scope. */
export async function cleanupMainChatTemporary(tx: WeaconTransaction, mainChatId: string): Promise<void> {
  if (!await chatTemporarySchemaAvailable()) return;
  const slot = await tx.queryOne<TemporaryChatSlot>('SELECT * FROM weacon_chat_temporary_chats WHERE main_chat_id = ? FOR UPDATE', [mainChatId]);
  if (slot?.chat_id) await cleanupTemporaryChatMetadata(tx, slot.chat_id);
  await tx.execute('DELETE FROM weacon_chat_temporary_chats WHERE main_chat_id = ?', [mainChatId]);
}

export async function cleanupTaskChatTemporaries(tx: WeaconTransaction, taskId: string): Promise<void> {
  if (!await chatTemporarySchemaAvailable()) return;
  const slots = await tx.query<TemporaryChatSlot>('SELECT * FROM weacon_chat_temporary_chats WHERE task_id = ? FOR UPDATE', [taskId]);
  for (const slot of slots) if (slot.chat_id) await cleanupTemporaryChatMetadata(tx, slot.chat_id);
  await tx.execute('DELETE FROM weacon_chat_temporary_chats WHERE task_id = ?', [taskId]);
}
