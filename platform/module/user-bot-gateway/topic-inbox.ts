import 'server-only';

import { randomUUID } from 'node:crypto';
import type { NormalizedMessage } from '@larksuiteoapi/node-sdk';
import { executeWeacon, queryOneWeaconRow, withWeaconTransaction } from '../rds';
import { encryptBotSecret, decryptBotSecret } from '../user-bots/credentials';

interface TopicInboxRow {
  id: number;
  bot_id: number;
  payload_encrypted: string;
  claim_token: string;
}

/** Persist before external metadata lookups; SDK delivery is already deduplicated. */
export async function enqueueTopicMessage(botId: number, message: NormalizedMessage): Promise<void> {
  await executeWeacon(
    `INSERT INTO weacon_user_bot_topic_inbox (bot_id, feishu_message_id, payload_encrypted)
     SELECT ?, ?, ? FROM weacon_user_bots WHERE id = ? AND conversation_enabled = 1
     ON DUPLICATE KEY UPDATE feishu_message_id = feishu_message_id`,
    [botId, message.messageId, encryptBotSecret(JSON.stringify(message)), botId],
  );
}

async function claimTopicMessages(botIds: number[], holderId: string): Promise<TopicInboxRow[]> {
  if (!botIds.length) return [];
  return withWeaconTransaction(async (transaction) => {
    const rows = await transaction.query<TopicInboxRow>(
      `SELECT inbox.id, inbox.bot_id, inbox.payload_encrypted
         FROM weacon_user_bot_topic_inbox inbox
         JOIN weacon_user_bots bot ON bot.id = inbox.bot_id AND bot.conversation_enabled = 1
         JOIN weacon_user_bot_connections connection ON connection.bot_id = inbox.bot_id
           AND connection.holder_id = ? AND connection.status = 'connected'
           AND connection.lease_expires_at > CURRENT_TIMESTAMP(3)
        WHERE inbox.bot_id IN (${botIds.map(() => '?').join(',')})
          AND inbox.status IN ('pending','processing') AND inbox.next_attempt_at <= CURRENT_TIMESTAMP(3)
        ORDER BY inbox.id LIMIT 10 FOR UPDATE SKIP LOCKED`,
      [holderId, ...botIds],
    );
    for (const row of rows) {
      row.claim_token = randomUUID();
      await transaction.execute(
        `UPDATE weacon_user_bot_topic_inbox SET status = 'processing', claim_token = ?,
           attempt = attempt + 1, next_attempt_at = DATE_ADD(CURRENT_TIMESTAMP(3), INTERVAL 5 MINUTE)
         WHERE id = ?`, [row.claim_token, row.id],
      );
    }
    return rows;
  });
}

export async function processTopicInbox(
  botIds: number[], holderId: string,
  processMessage: (botId: number, message: NormalizedMessage) => Promise<void>,
): Promise<void> {
  const rows = await claimTopicMessages(botIds, holderId);
  await Promise.all(rows.map(async (row) => {
    try {
      await processMessage(row.bot_id, JSON.parse(decryptBotSecret(row.payload_encrypted)) as NormalizedMessage);
      await executeWeacon(
        `UPDATE weacon_user_bot_topic_inbox SET status = 'done', payload_encrypted = NULL,
           claim_token = NULL, last_error = NULL, completed_at = CURRENT_TIMESTAMP(3)
         WHERE id = ? AND claim_token = ?`, [row.id, row.claim_token],
      );
    } catch (error) {
      await executeWeacon(
        `UPDATE weacon_user_bot_topic_inbox SET status = 'pending', claim_token = NULL,
           next_attempt_at = DATE_ADD(CURRENT_TIMESTAMP(3), INTERVAL LEAST(300, POW(2, LEAST(attempt, 8))) SECOND),
           last_error = ? WHERE id = ? AND claim_token = ?`,
        [(error instanceof Error ? error.message : String(error)).slice(0, 1024), row.id, row.claim_token],
      );
    }
  }));
  // Retain only the dedup key after completion, then prune beyond SDK's replay window.
  await executeWeacon(`DELETE FROM weacon_user_bot_topic_inbox
    WHERE status = 'done' AND completed_at < DATE_SUB(CURRENT_TIMESTAMP(3), INTERVAL 7 DAY) LIMIT 100`);
}

/** Replies to private copies of group workflows must not fall into the default DM Task. */
export async function isPrivateGroupCardReply(botId: number, message: NormalizedMessage): Promise<boolean> {
  if (message.chatType !== 'p2p' || !message.replyToMessageId) return false;
  const row = await queryOneWeaconRow<{ id: number }>(
    `SELECT outbox.id FROM weacon_user_bot_outbox outbox
      WHERE outbox.bot_id = ? AND outbox.delivered_chat_id = ? AND outbox.feishu_chat_id <> ?
        AND (outbox.sent_message_id = ? OR outbox.terminal_message_id = ?)
      LIMIT 1`,
    [botId, message.chatId, message.chatId, message.replyToMessageId, message.replyToMessageId],
  );
  return Boolean(row);
}
