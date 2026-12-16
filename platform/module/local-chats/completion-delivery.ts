import 'server-only';
import { randomUUID } from 'node:crypto';
import type { TrackedBotLink } from '../analytics/bot-links';
import { findBotPush } from '../analytics/events';
import { executeWeacon, withWeaconTransaction } from '../rds';
import { ensureLocalChatDeliverySchema } from '../rds/schema';

interface DeliveryRow {
  settled_at: string | null;
  busy: number;
  message_id: string | null;
  operator_open_id: string | null;
  fallback: number;
}

interface SentCard {
  messageId: string;
  // Only a reply form needs the original operator while registration is pending.
  operatorOpenId: string | null;
  fallback: boolean;
}

export interface LocalCompletionClaim {
  sent: SentCard | null;
  beforeSend(): Promise<void>;
  recordSent(card: SentCard): Promise<void>;
}

/** The /upsert event receipt precedes Bot delivery and cannot prove that a card was sent. */
export async function withLocalCompletionDelivery(
  link: TrackedBotLink,
  ownerSsoId: string,
  deliver: (claim: LocalCompletionClaim) => Promise<void>,
): Promise<void> {
  await ensureLocalChatDeliverySchema();
  const key = [link.pushId, ownerSsoId];
  const token = randomUUID();
  const started = Date.now();
  // Never hold a transaction across image preparation, user lookup or Lark I/O.
  const row = await withWeaconTransaction(async (tx) => {
    await tx.execute(
      `INSERT INTO weacon_local_chat_deliveries (push_id, owner_sso_id) VALUES (?, ?)
       ON DUPLICATE KEY UPDATE push_id = VALUES(push_id)`, key);
    const current = await tx.queryOne<DeliveryRow>(
      `SELECT settled_at, lease_until > CURRENT_TIMESTAMP(3) AS busy, message_id, operator_open_id, fallback
         FROM weacon_local_chat_deliveries WHERE push_id = ? AND owner_sso_id = ? FOR UPDATE`, key);
    if (!current) throw new Error('Local completion receipt missing');
    if (current.settled_at) return null;
    // Acknowledge the Agent only after the other sender has actually finished.
    if (current.busy) throw new Error('Local completion delivery in progress');
    await tx.execute(
      `UPDATE weacon_local_chat_deliveries
          SET lease_token = ?, lease_until = CURRENT_TIMESTAMP(3) + INTERVAL 2 MINUTE
        WHERE push_id = ? AND owner_sso_id = ?`, [token, ...key]);
    return current;
  });
  if (!row) return;

  const update = async (assignment: string, params: unknown[] = []) => {
    const result = await executeWeacon(
      `UPDATE weacon_local_chat_deliveries SET ${assignment}
        WHERE push_id = ? AND owner_sso_id = ? AND lease_token = ?`, [...params, ...key, token]);
    if (result.affectedRows !== 1) throw new Error('Local completion delivery lease lost');
  };
  try {
    // Before this table existed, a successful push was recorded only after any
    // required prompt interaction. Import that positive evidence on old retries.
    const prior = row.message_id ? null : await findBotPush(link.pushId);
    const alreadySent = prior?.actor_sso_id === ownerSsoId && prior.entity_type === 'chat'
      && prior.entity_id === link.chatId && prior.task_id === link.taskId && prior.card_type === 'chat_completed';
    if (!alreadySent) {
      await deliver({
        sent: row.message_id ? { messageId: row.message_id, operatorOpenId: row.operator_open_id, fallback: !!row.fallback } : null,
        async beforeSend() {
          // A slow image import may have outlived the original lease.
          if (Date.now() - started >= 60_000) await update('lease_until = CURRENT_TIMESTAMP(3) + INTERVAL 2 MINUTE');
        },
        async recordSent(card) {
          await update('message_id = ?, operator_open_id = ?, fallback = ?', [card.messageId, card.operatorOpenId, card.fallback]);
        },
      });
    }
    await update('settled_at = CURRENT_TIMESTAMP(3), operator_open_id = NULL, lease_token = NULL, lease_until = NULL');
  } catch (error) {
    // A crashed worker is recoverable by expiry. Never release a successor's lease.
    await update('lease_token = NULL, lease_until = NULL').catch(() => {});
    throw error;
  }
}
