import 'server-only';
import { NextResponse } from 'next/server';
import { queryOneWeaconRow } from '../rds';
import { isChatTreeDeletionActive } from '../tasks/chat-creation-links';
import { guardLocalAction, isLocalChat, isLocalControlAction, isLocalTask, LOCAL_CHAT_READ_ONLY, LOCAL_CHAT_READ_ONLY_MESSAGE } from './policy.mjs';

export class LocalChatReadOnlyError extends Error {
  readonly code = LOCAL_CHAT_READ_ONLY;
  readonly status = 409;
  constructor() { super(LOCAL_CHAT_READ_ONLY_MESSAGE); }
}

export class ManagedChatDeletingError extends Error {
  readonly code = 'CHAT_TREE_DELETING';
  readonly status = 409;
  constructor() { super('对话正在删除，请稍后重试'); }
}

export function assertManagedChat(chat: { chat_kind?: string } | null | undefined): void {
  if (isLocalChat(chat)) throw new LocalChatReadOnlyError();
}

export function localReadOnlyResponse(target: { chat_kind?: string; workspace_kind?: string } | null | undefined): NextResponse | null {
  return isLocalChat(target) || isLocalTask(target)
    ? NextResponse.json({ ok: false, code: LOCAL_CHAT_READ_ONLY, error: LOCAL_CHAT_READ_ONLY_MESSAGE }, { status: 409 }) : null;
}

/** Defense in depth for Bot, scheduled, queue, and direct dispatch callers.
 * No new table/schema dependency is added to existing managed actions. */
export async function assertManagedActionTarget(action: { type: string; payload?: unknown }, localChatControl = false): Promise<string | undefined> {
  // Only the owner-authorized local Chat service sets this server-side option.
  // Payload fields can never opt ordinary send/Bot/queue consumers into it.
  const operation = (action.payload as { operation?: string } | undefined)?.operation;
  if (localChatControl && isLocalControlAction(action.type)
    && ['local-control', 'local-send', 'local-receipt'].includes(operation ?? '')) return;
  if (!guardLocalAction(action.type, action.payload)) return;
  const body = action.payload && typeof action.payload === 'object' && !Array.isArray(action.payload)
    ? action.payload as Record<string, unknown> : {};
  const chatId = typeof body.chatId === 'string' ? body.chatId : null;
  const taskId = typeof body.taskId === 'string' ? body.taskId : null;
  let chatKind: string | undefined;
  if (chatId) {
    const startsTurn = action.type.startsWith('task-chat-send') && (operation === undefined || operation === 'turn');
    const row = await queryOneWeaconRow<{ chat_kind: string; workspace_kind: string; settings_json?: unknown }>(
      `SELECT c.chat_kind, t.workspace_kind${startsTurn ? ', c.settings_json' : ''} FROM weacon_task_chats c
       JOIN weacon_tasks t ON t.task_id = c.task_id WHERE c.chat_id = ? LIMIT 1`, [chatId]);
    if (isLocalChat(row) || isLocalTask(row)) throw new LocalChatReadOnlyError();
    if (startsTurn && row?.settings_json && isChatTreeDeletionActive(row.settings_json)) throw new ManagedChatDeletingError();
    chatKind = row?.chat_kind;
  }
  if (taskId) {
    const row = await queryOneWeaconRow<{ workspace_kind: string }>(
      'SELECT workspace_kind FROM weacon_tasks WHERE task_id = ? LIMIT 1', [taskId]);
    if (isLocalTask(row)) throw new LocalChatReadOnlyError();
  }
  return chatKind;
}
