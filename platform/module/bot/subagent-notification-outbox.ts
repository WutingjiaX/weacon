import 'server-only';
import { randomUUID } from 'node:crypto';
import { executeWeacon, withWeaconTransaction } from '../rds';
import { ensureSubagentNotificationSchema, subagentNotificationSchemaAvailable } from '../rds/schema';

export interface SubagentNotificationJob {
  action_id: string;
  chat_id: string;
  attempts: number;
  lease_token: string;
}

/** Acknowledging the callback depends only on durable enqueue, never on Lark. */
export async function enqueueSubagentResumeNotification(chatId: string, actionId: string): Promise<void> {
  await ensureSubagentNotificationSchema();
  await executeWeacon(
    `INSERT INTO weacon_subagent_notification_outbox (action_id, chat_id)
     VALUES (?, ?) ON DUPLICATE KEY UPDATE action_id = action_id`, [actionId, chatId]);
}

export async function claimSubagentNotification(): Promise<SubagentNotificationJob | null> {
  if (!await subagentNotificationSchemaAvailable()) return null;
  return withWeaconTransaction(async (tx) => {
    const rows = await tx.query<SubagentNotificationJob>(
      `SELECT action_id, chat_id, attempts FROM weacon_subagent_notification_outbox
        WHERE status = 'pending' AND next_attempt_at <= UTC_TIMESTAMP(3)
          AND (lease_expires_at IS NULL OR lease_expires_at <= UTC_TIMESTAMP(3))
        ORDER BY next_attempt_at, action_id LIMIT 1 FOR UPDATE`);
    if (!rows[0]) return null;
    const leaseToken = randomUUID();
    await tx.execute(
      `UPDATE weacon_subagent_notification_outbox
          SET lease_token = ?, lease_expires_at = DATE_ADD(UTC_TIMESTAMP(3), INTERVAL 2 MINUTE), attempts = attempts + 1
        WHERE action_id = ?`, [leaseToken, rows[0].action_id]);
    return { ...rows[0], attempts: rows[0].attempts + 1, lease_token: leaseToken };
  });
}

export async function finishSubagentNotification(job: SubagentNotificationJob, sent: boolean): Promise<void> {
  const retrySeconds = Math.min(300, 5 * 2 ** Math.min(job.attempts - 1, 6));
  await executeWeacon(
    `UPDATE weacon_subagent_notification_outbox
        SET status = ?, lease_token = NULL, lease_expires_at = NULL,
            next_attempt_at = DATE_ADD(UTC_TIMESTAMP(3), INTERVAL ? SECOND)
      WHERE action_id = ? AND lease_token = ?`,
    [sent ? 'sent' : 'pending', retrySeconds, job.action_id, job.lease_token]);
}
