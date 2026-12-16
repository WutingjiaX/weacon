import 'server-only';
import { createHash, randomUUID } from 'node:crypto';
import { stablePushId } from '../analytics/bot-links';
import { withWeaconTransaction } from '../rds';
import { CHAT_RESOURCE_MAX_COUNT } from '../tasks/resources';
import {
  interactionColumns, nativeMessageReceipts, quotedReply,
  type LarkCardInteraction, type NativeCardInput,
} from './card-interactions';
import { appendQuotedMessage, parseQuotedMessage } from './quoted-reply';
import { sendReplyNotice } from './messages';

/** The form and the first native message contend for the same pending card, even on different hosts. */
export async function receiveQuotedReply(event: unknown): Promise<void> {
  const message = parseQuotedMessage(event);
  if (!message) return;
  const receipt = createHash('sha256').update(message.messageId).digest('hex').slice(0, 40);
  const notice = await withWeaconTransaction(async tx => {
    const row = await tx.queryOne<LarkCardInteraction & { collecting: number }>(
      `SELECT ${interactionColumns}, (next_attempt_at > CURRENT_TIMESTAMP(3)) AS collecting
         FROM weacon_lark_card_interactions WHERE message_id = ? FOR UPDATE`, [message.parentId],
    );
    // Collaboration, failure and scheduled-start cards also use 'prompt'. Check the original
    // delivery identity, including for old cards whose JSON has already been cleared.
    if (!row || row.message_id !== message.parentId || row.interaction_type !== 'prompt'
      || row.operator_open_id !== message.sender
      || row.push_id !== stablePushId({ cardType: 'chat_completed', idempotencyKey: row.action_id })) return;
    const seen = nativeMessageReceipts(row);
    if (seen.includes(receipt)) return;
    const first = row.status === 'pending';
    const batch = first ? { chatId: message.chatId, parts: [], resourceIds: [] } : quotedReply(row);
    const collecting = row.status === 'quote_queued' && Number(row.collecting) === 1
      && Number(row.attempt_count) === 0 && batch?.chatId === message.chatId;
    if (!batch || (!first && !collecting)) {
      if (row.status === 'failed') return '卡片已失效，请打开 Weacon 继续对话。';
      if (['submitted', 'dispatched', 'card_updating'].includes(row.status)) {
        return '这张卡片已回复，请在最新的完成卡片上继续对话。';
      }
      // Even a declined message must not become a fresh submission after the active one fails.
      await tx.execute(
        `UPDATE weacon_lark_card_interactions
            SET answers_json = JSON_SET(answers_json, '$.__seen', JSON_EXTRACT(?, '$'))
          WHERE message_id = ?`, [JSON.stringify([...seen, receipt]), row.message_id],
      );
      return '上一条回复正在处理，本条未发送，请稍后在最新卡片上继续。';
    }
    appendQuotedMessage(batch, message, CHAT_RESOURCE_MAX_COUNT);
    const input: NativeCardInput = { __quote: batch, __seen: [...seen, receipt] };
    // The deadline is fixed by the first message. A recovered/retried dispatch is never reopened.
    await tx.execute(
      `UPDATE weacon_lark_card_interactions
          SET status = 'quote_queued', submission_action_id = ?, answers_json = ?,
              next_attempt_at = IF(?, DATE_ADD(CURRENT_TIMESTAMP(3), INTERVAL 2 SECOND), next_attempt_at),
              attempt_count = 0, last_error = NULL
        WHERE message_id = ?`,
      [first ? randomUUID() : row.submission_action_id, JSON.stringify(input), first ? 1 : 0, row.message_id],
    );
  });
  // Event callbacks cannot return card toasts. Notices are idempotent and never hold up the ACK.
  if (notice) void sendReplyNotice(message.sender, notice, receipt)
    .catch(() => console.warn('[weacon-lark] reply status notice failed'));
}
