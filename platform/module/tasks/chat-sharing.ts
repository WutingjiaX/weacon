import 'server-only';
import { dispatchAction } from '../agents/registry';
import { withWeaconTransaction } from '../rds';
import { ensureChatSharingSchema } from '../rds/schema';
import { getTaskForChatOwner, type TaskChatRow } from './registry';
import { publishChatEvent } from './bus';
import { isLocalChat, LOCAL_CHAT_READ_ONLY_MESSAGE } from '../local-chats/policy.mjs';

export class ChatSharingError extends Error {
  constructor(message: string, readonly status = 409) { super(message); }
}

/** Only the existing Agent can prove that a provider preserves message identity. */
export async function requireSharedChatCapability(chat: TaskChatRow): Promise<void> {
  if (chat.chat_kind === 'temporary-chat') throw new ChatSharingError('临时对话不支持分享续聊');
  if (isLocalChat(chat)) throw new ChatSharingError(LOCAL_CHAT_READ_ONLY_MESSAGE);
  await ensureChatSharingSchema();
  const task = await getTaskForChatOwner(chat.owner_sso_id, chat.task_id);
  if (!task || task.archived_at || task.status === 'deleting') throw new ChatSharingError('当前任务不可续聊');
  const dispatch = await dispatchAction(task.agent_id, { type: 'aiagent-capabilities' }, { affectsCircuitBreaker: false });
  const body = dispatch.body as { ok?: boolean; result?: { providers?: Record<string, { messageAttribution?: number }> } } | null;
  if (!dispatch.ok || body?.ok !== true || body.result?.providers?.[chat.provider]?.messageAttribution !== 1) {
    throw new ChatSharingError('当前 Agent 或 Provider 不支持分享续聊的消息归属，请升级 Agent 后重试');
  }
}

export async function updateChatSharing(chat: TaskChatRow, enabled: boolean): Promise<void> {
  if (chat.chat_kind === 'temporary-chat') throw new ChatSharingError('临时对话不支持分享续聊');
  await ensureChatSharingSchema();
  if (enabled) await requireSharedChatCapability(chat);
  await withWeaconTransaction(async (transaction) => {
    const current = await transaction.queryOne<{ chat_id: string }>('SELECT chat_id FROM weacon_task_chats WHERE chat_id = ? FOR UPDATE', [chat.chat_id]);
    if (!current) throw new ChatSharingError('chat not found', 404);
    await transaction.execute('UPDATE weacon_task_chats SET allow_shared_continue = ? WHERE chat_id = ?', [enabled ? 1 : 0, chat.chat_id]);
    if (!enabled) await transaction.execute(
      `UPDATE weacon_chat_message_queue SET status = 'cancelled', lease_expires_at = NULL,
        last_error = '分享续聊已关闭', completed_at = CURRENT_TIMESTAMP(3)
        WHERE chat_id = ? AND status IN ('queued','failed')
          AND JSON_EXTRACT(payload_json, '$.sharedContinue') = true`, [chat.chat_id]);
  });
  publishChatEvent({ chatId: chat.chat_id, stage: 'sharing-changed', payload: { allowSharedContinue: enabled }, createdAt: new Date().toISOString() });
}
