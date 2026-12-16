import 'server-only';
import { randomUUID } from 'node:crypto';
import { prepareGroupCompletionReply } from '../lark/group-completion-card';
import { executeWeacon, withWeaconTransaction, type WeaconTransaction } from '../rds';
import { groupCompletionSchemaAvailable } from '../rds/schema';
import type { ChatProvider } from '../tasks/providers';
import { encryptBotSecret } from '../user-bots/credentials';

export { groupCompletionSchemaAvailable } from '../rds/schema';

const MAX_ATTEMPTS = 7;
export const GROUP_COMPLETION_ATTEMPT_TIMEOUT_SECONDS = 30;

const SKIP_REASONS = ['invalid_source', 'recipient_unavailable', 'source_bot_unavailable', 'delivery_rejected'] as const;
export type GroupCompletionSkipReason = typeof SKIP_REASONS[number];
export type GroupCompletionDeliveryResult = { status: 'sent'; messageId: string }
  | { status: 'skipped'; reason: GroupCompletionSkipReason };

export interface GroupCompletionJob {
  action_id: string;
  source_message_id: number;
  recipient_sso_id: string;
  task_id: string;
  chat_id: string;
  provider: ChatProvider;
  answer_encrypted: string | null;
  content_fallback: boolean;
  attempts: number;
  lease_token: string;
}

export async function enqueueGroupCompletion(tx: WeaconTransaction, input: {
  actionId: string;
  sourceMessageId: number;
  recipientSsoId: string;
  taskId: string;
  chatId: string;
  provider: ChatProvider;
  answer?: string;
}): Promise<void> {
  if (!await groupCompletionSchemaAvailable(tx)) return;
  const answer = prepareGroupCompletionReply(input.answer);
  // Limit retry to the sender's idempotency window even after a long outage.
  await tx.execute(
    `INSERT INTO weacon_group_bot_completion_outbox
       (action_id, source_message_id, recipient_sso_id, task_id, chat_id, provider, answer_encrypted, expires_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, DATE_ADD(UTC_TIMESTAMP(3), INTERVAL 30 MINUTE))
     ON DUPLICATE KEY UPDATE action_id = action_id`,
    [input.actionId, input.sourceMessageId, input.recipientSsoId, input.taskId, input.chatId, input.provider,
      answer ? encryptBotSecret(answer) : null],
  );
}

export async function claimGroupCompletionJobs(): Promise<GroupCompletionJob[]> {
  if (!await groupCompletionSchemaAvailable()) return [];
  return withWeaconTransaction(async (tx) => {
    const expired = await tx.query<{ action_id: string }>(
      `SELECT action_id FROM weacon_group_bot_completion_outbox
        WHERE status = 'pending' AND (expires_at <= UTC_TIMESTAMP(3) OR attempts >= ?)
          AND (lease_expires_at IS NULL OR lease_expires_at <= UTC_TIMESTAMP(3))
        ORDER BY expires_at, action_id LIMIT 20 FOR UPDATE SKIP LOCKED`,
      [MAX_ATTEMPTS],
    );
    if (expired.length) {
      const placeholders = expired.map(() => '?').join(', ');
      await tx.execute(
        `UPDATE weacon_group_bot_completion_outbox
            SET status = 'failed', result_code = 'retry_exhausted', answer_encrypted = NULL,
                lease_token = NULL, lease_expires_at = NULL, finished_at = UTC_TIMESTAMP(3)
          WHERE action_id IN (${placeholders})`,
        expired.map(({ action_id }) => action_id),
      );
    }

    const rows = await tx.query<Omit<GroupCompletionJob, 'content_fallback' | 'lease_token'> & { content_fallback: number }>(
      `SELECT action_id, source_message_id, recipient_sso_id, task_id, chat_id, provider,
              answer_encrypted, content_fallback, attempts
         FROM weacon_group_bot_completion_outbox
        WHERE status = 'pending' AND next_attempt_at <= UTC_TIMESTAMP(3) AND attempts < ?
          AND expires_at > DATE_ADD(UTC_TIMESTAMP(3), INTERVAL ? SECOND)
          AND (lease_expires_at IS NULL OR lease_expires_at <= UTC_TIMESTAMP(3))
        ORDER BY next_attempt_at, action_id LIMIT 5 FOR UPDATE SKIP LOCKED`,
      [MAX_ATTEMPTS, GROUP_COMPLETION_ATTEMPT_TIMEOUT_SECONDS],
    );
    if (!rows.length) return [];

    const leaseToken = randomUUID();
    const placeholders = rows.map(() => '?').join(', ');
    await tx.execute(
      `UPDATE weacon_group_bot_completion_outbox
          SET lease_token = ?, lease_expires_at = DATE_ADD(UTC_TIMESTAMP(3), INTERVAL 2 MINUTE), attempts = attempts + 1
        WHERE action_id IN (${placeholders})`,
      [leaseToken, ...rows.map(({ action_id }) => action_id)],
    );
    return rows.map((row) => ({ ...row, content_fallback: Boolean(row.content_fallback), attempts: row.attempts + 1, lease_token: leaseToken }));
  });
}

/** After a definite rejection, every later attempt must reuse the fallback UUID. */
export async function markGroupCompletionFallback(job: GroupCompletionJob): Promise<boolean> {
  const result = await executeWeacon(
    `UPDATE weacon_group_bot_completion_outbox
        SET content_fallback = 1, answer_encrypted = NULL
      WHERE action_id = ? AND lease_token = ? AND lease_expires_at > UTC_TIMESTAMP(3)
        AND status = 'pending' AND content_fallback = 0`,
    [job.action_id, job.lease_token],
  );
  return result.affectedRows === 1;
}

export async function finishGroupCompletion(job: GroupCompletionJob, result: GroupCompletionDeliveryResult | 'retry'): Promise<void> {
  if (result === 'retry' && job.attempts < MAX_ATTEMPTS) {
    const retrySeconds = Math.min(300, 5 * (2 ** (job.attempts - 1)));
    await executeWeacon(
      `UPDATE weacon_group_bot_completion_outbox
          SET result_code = 'delivery_retry', lease_token = NULL, lease_expires_at = NULL,
              next_attempt_at = DATE_ADD(UTC_TIMESTAMP(3), INTERVAL ? SECOND)
        WHERE action_id = ? AND lease_token = ?`,
      [retrySeconds, job.action_id, job.lease_token],
    );
    return;
  }

  const status = result === 'retry' ? 'failed' : result.status;
  const reason = result === 'retry' ? 'retry_exhausted' : result.status === 'skipped'
    ? SKIP_REASONS.find((code) => code === result.reason) ?? 'delivery_skipped' : null;
  const messageId = result !== 'retry' && result.status === 'sent' ? result.messageId : null;
  await executeWeacon(
    `UPDATE weacon_group_bot_completion_outbox
        SET status = ?, message_id = ?, result_code = ?, answer_encrypted = NULL,
            lease_token = NULL, lease_expires_at = NULL, finished_at = UTC_TIMESTAMP(3)
      WHERE action_id = ? AND lease_token = ?`,
    [status, messageId, reason, job.action_id, job.lease_token],
  );
}
