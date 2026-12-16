import 'server-only';

import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { sessionSecret } from '../auth/config';
import { executeWeacon, withWeaconTransaction } from '../rds';
import { isChatTreeDeletionActive } from './chat-creation-links';
import { getChatForOperator, getChatRuntimeSnapshot, getTaskForChatOwner, type TaskChatRow, type TaskRow } from './registry';
import { readTaskChatTree, taskChatTreeBranch, type TaskChatTreeFields } from './task-chat-tree';

const RESERVATION_MS = 5 * 60_000;
const CHAT_IDS_PER_QUERY = 250;

export interface ChatDeletionTarget {
  chat: TaskChatRow;
  task: Pick<TaskRow, 'task_id' | 'agent_id'>;
}

type DeletionPlan = ReturnType<typeof taskChatTreeBranch>;

export class ChatTreeDeletionError extends Error {
  constructor(message: string, readonly status: number, readonly deletedChatIds: string[] = []) { super(message); }
}

const runningError = () => new ChatTreeDeletionError('请先终止分支中正在运行的对话', 409);
const changedError = () => new ChatTreeDeletionError('对话分支已变化，请重新确认删除范围', 409);

function checkedBranch(links: Parameters<typeof taskChatTreeBranch>[0], target: ChatDeletionTarget) {
  const branch = taskChatTreeBranch(links, target.chat.chat_id);
  if (!branch.size) throw changedError();
  return branch;
}

function confirmationFor(ssoId: string, target: ChatDeletionTarget, branch: DeletionPlan): string {
  const identity = [ssoId, target.task.task_id, target.task.agent_id, target.chat.chat_id];
  const edges = [...branch.values()].map((row) => [row.chat_id, row.tree_parent_chat_id]);
  edges.sort((left, right) => left[0]!.localeCompare(right[0]!));
  return createHmac('sha256', sessionSecret()).update(JSON.stringify(['chat-tree-deletion-v1', identity, edges])).digest('hex');
}

function requireConfirmation(ssoId: string, target: ChatDeletionTarget, branch: DeletionPlan, confirmation?: string) {
  if (confirmation === undefined && branch.size === 1) return;
  if (confirmation === undefined) throw new ChatTreeDeletionError('该对话包含子对话，请重新确认删除范围', 409);
  const expected = confirmationFor(ssoId, target, branch);
  if (!/^[a-f0-9]{64}$/.test(confirmation) || !timingSafeEqual(Buffer.from(confirmation), Buffer.from(expected))) {
    throw changedError();
  }
}

function localChatBranch(chatId: string): DeletionPlan {
  return new Map([[chatId, { chat_id: chatId, tree_parent_chat_id: null, tree_has_children: false } satisfies TaskChatTreeFields]]);
}

export function checkLocalChatDeletionConfirmation(ssoId: string, target: ChatDeletionTarget, confirmation?: string) {
  requireConfirmation(ssoId, target, localChatBranch(target.chat.chat_id), confirmation);
}

async function preflight(ssoId: string, target: ChatDeletionTarget, branch: DeletionPlan) {
  const seenOwners = new Map<string, string>();
  for (const chatId of branch.keys()) {
    const chat = chatId === target.chat.chat_id ? target.chat : await getChatForOperator(ssoId, chatId);
    if (!chat || chat.task_id !== target.task.task_id) {
      throw new ChatTreeDeletionError('当前权限无法删除分支中的所有对话', 403);
    }
    if (chat.running || (await getChatRuntimeSnapshot(chatId)).running) throw runningError();
    seenOwners.set(chatId, chat.owner_sso_id);
  }
  return seenOwners;
}

export async function previewChatTreeDeletion(ssoId: string, chatId: string): Promise<{ count: number; confirmation: string }> {
  const chat = await getChatForOperator(ssoId, chatId);
  const task = chat && await getTaskForChatOwner(chat.owner_sso_id, chat.task_id);
  if (!chat || !task) throw new ChatTreeDeletionError('chat not found', 404);
  if (chat.chat_kind === 'temporary-chat') throw new ChatTreeDeletionError('请使用侧栏新建操作替换临时对话', 409);
  const target = { chat, task };
  const branch = chat.chat_kind === 'local-chat' ? localChatBranch(chat.chat_id)
    : checkedBranch(await readTaskChatTree(ssoId, task.task_id), target);
  if (chat.chat_kind !== 'local-chat') await preflight(ssoId, target, branch);
  return { count: branch.size, confirmation: confirmationFor(ssoId, target, branch) };
}

async function reserve(ssoId: string, target: ChatDeletionTarget, plan: DeletionPlan, owners: ReadonlyMap<string, string>, id: string) {
  return withWeaconTransaction(async (tx) => {
    // All creation paths take the Task lock before adding an edge or checking a source Chat.
    const task = await tx.queryOne<Pick<TaskRow, 'agent_id' | 'status'>>(
      'SELECT agent_id, status FROM weacon_tasks WHERE task_id = ? FOR UPDATE', [target.task.task_id],
    );
    if (!task || task.agent_id !== target.task.agent_id || task.status === 'deleting') throw changedError();
    const live = checkedBranch(await readTaskChatTree(ssoId, target.task.task_id, { tx }), target);
    if (confirmationFor(ssoId, target, live) !== confirmationFor(ssoId, target, plan)) throw changedError();
    const ids = [...plan.keys()].reverse();
    const reserved = new Map<string, TaskChatRow>();
    const expiresAt = Date.now() + RESERVATION_MS;
    for (let offset = 0; offset < ids.length; offset += CHAT_IDS_PER_QUERY) {
      const batch = ids.slice(offset, offset + CHAT_IDS_PER_QUERY);
      const slots = batch.map(() => '?').join(', ');
      const rows = await tx.query<TaskChatRow>(
        `SELECT * FROM weacon_task_chats WHERE task_id = ? AND chat_id IN (${slots}) FOR UPDATE`,
        [target.task.task_id, ...batch],
      );
      if (rows.length !== batch.length || rows.some((row) => owners.get(row.chat_id) !== row.owner_sso_id)) throw changedError();
      if (rows.some((row) => isChatTreeDeletionActive(row.settings_json))) {
        throw new ChatTreeDeletionError('分支中的对话正在删除，请稍后刷新', 409);
      }
      for (const row of rows) reserved.set(row.chat_id, row);
      await tx.execute(`UPDATE weacon_task_chats SET settings_json = JSON_SET(COALESCE(settings_json, JSON_OBJECT()),
        '$.chatTreeDeleting', JSON_OBJECT('id', ?, 'expiresAt', ?)) WHERE task_id = ? AND chat_id IN (${slots})`,
      [id, expiresAt, target.task.task_id, ...batch]);
    }
    return { chats: ids.map((chatId) => reserved.get(chatId)!), expiresAt };
  }, { isolationLevel: 'READ COMMITTED' });
}

function renewReservation(taskId: string, id: string, now: number, expiresAt: number) {
  return executeWeacon(`UPDATE weacon_task_chats SET settings_json = JSON_SET(settings_json, '$.chatTreeDeleting.expiresAt', ?)
    WHERE task_id = ? AND JSON_UNQUOTE(JSON_EXTRACT(settings_json, '$.chatTreeDeleting.id')) = ?
      AND JSON_EXTRACT(settings_json, '$.chatTreeDeleting.expiresAt') > ?`,
  [expiresAt, taskId, id, now]);
}

async function releaseReservation(taskId: string, id: string) {
  await executeWeacon(`UPDATE weacon_task_chats SET settings_json = JSON_REMOVE(settings_json, '$.chatTreeDeleting')
    WHERE task_id = ? AND JSON_UNQUOTE(JSON_EXTRACT(settings_json, '$.chatTreeDeleting.id')) = ?`, [taskId, id]);
}

export async function deleteChatTree(ssoId: string, target: ChatDeletionTarget, confirmation: string | undefined,
  removeChat: (target: ChatDeletionTarget) => Promise<void>,
): Promise<string[]> {
  const branch = checkedBranch(await readTaskChatTree(ssoId, target.task.task_id), target);
  requireConfirmation(ssoId, target, branch, confirmation);
  const owners = await preflight(ssoId, target, branch);
  const id = randomUUID();
  const { chats, expiresAt } = await reserve(ssoId, target, branch, owners, id);
  let reservationDeadline = expiresAt;
  const deletedChatIds: string[] = [];
  try {
    for (const chat of chats) {
      const now = Date.now();
      if (now + RESERVATION_MS / 2 >= reservationDeadline) {
        reservationDeadline = now + RESERVATION_MS;
        const renewed = await renewReservation(target.task.task_id, id, now, reservationDeadline);
        if (renewed.affectedRows !== chats.length - deletedChatIds.length) throw changedError();
      }
      const current = await getChatForOperator(ssoId, chat.chat_id);
      if (!current || current.task_id !== chat.task_id || current.owner_sso_id !== chat.owner_sso_id || current.provider !== chat.provider) {
        throw changedError();
      }
      if (!isChatTreeDeletionActive(current.settings_json, Date.now(), id)) throw changedError();
      if (current.running || (await getChatRuntimeSnapshot(current.chat_id)).running) throw runningError();
      await removeChat({ chat: current, task: target.task });
      deletedChatIds.push(chat.chat_id);
    }
  } catch (error) {
    const status = error instanceof ChatTreeDeletionError ? error.status : 502;
    const detail = error instanceof Error ? error.message : '删除未完成，请重新确认后重试';
    throw new ChatTreeDeletionError(detail, status, deletedChatIds);
  } finally {
    // Lease expiry restores access if the database is unavailable while releasing it.
    await releaseReservation(target.task.task_id, id).catch(() => undefined);
  }
  return deletedChatIds;
}
