import { randomUUID } from 'node:crypto';
import type { WeaconTransaction } from '../rds';
import type { ChatMessageQueueRow, QueuedChatPayload } from './chat-message-queue';
import { assertNoSelfChatMention, pruneChatMentions, SELF_CHAT_REFERENCE_ERROR } from '../../app/lib/chatMentions.mjs';

/** Only rewrite payloads that conclusively failed before Provider dispatch. */
export async function retryChatMessageInTransaction(
  transaction: WeaconTransaction, ownerSsoId: string, chatId: string, messageId: string,
): Promise<boolean> {
  const row = await transaction.queryOne<ChatMessageQueueRow>(
    `SELECT * FROM weacon_chat_message_queue
      WHERE owner_sso_id = ? AND chat_id = ? AND message_id = ?
        AND status IN ('dispatch_unknown','failed')
        AND (status <> 'failed' OR completed_at IS NULL) FOR UPDATE`,
    [ownerSsoId, chatId, messageId],
  );
  if (!row) return false;
  const original: QueuedChatPayload = typeof row.payload_json === 'string' ? JSON.parse(row.payload_json) : row.payload_json;
  if (original.agentMentionChild && row.status === 'failed') return false;
  if (original?.messageSource === 'cli' && original.submittedBySsoId) {
    await (await import('./chat-operation-requests')).assertChatQueueOperationOpen({ actorSsoId: original.submittedBySsoId, chatId, messageId }, transaction);
  }
  if (row.status === 'failed' && row.last_error === SELF_CHAT_REFERENCE_ERROR && !row.dispatched_at) {
    const item: QueuedChatPayload = typeof row.payload_json === 'string' ? JSON.parse(row.payload_json) : row.payload_json;
    const mentions = pruneChatMentions(item.text, item.mentions ?? []);
    assertNoSelfChatMention(item.text, mentions, chatId);
    await transaction.execute(
      'UPDATE weacon_chat_message_queue SET payload_json = ? WHERE id = ?',
      [JSON.stringify({ ...item, mentions }), row.id],
    );
  }
  if (original.agentTaskDispatchId && row.status === 'failed' && original.inputNotDelivered) {
    const actionId = `agent-mention-${randomUUID()}`;
    await transaction.execute('UPDATE weacon_chat_message_queue SET action_id = ? WHERE id = ?', [actionId, row.id]);
    await transaction.execute('UPDATE weacon_chat_message_attributions SET action_id = ? WHERE chat_id = ? AND message_id = ?', [actionId, chatId, messageId]);
  }
  const result = await transaction.execute(
    `UPDATE weacon_chat_message_queue SET status = 'queued', last_error = NULL, completed_at = NULL
      WHERE id = ? AND status IN ('dispatch_unknown','failed')
        AND (status <> 'failed' OR completed_at IS NULL)`,
    [row.id],
  );
  return result.affectedRows > 0;
}
