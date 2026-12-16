import 'server-only';

import { randomUUID } from 'node:crypto';
import type { QuotedReply } from './quoted-reply';
import { executeWeacon, queryWeaconRows, queryOneWeaconRow, withWeaconTransaction } from '../rds';

export type CardAnswers = Record<string, string | string[]>;
export type LarkCardInteractionStatus =
  | 'quote_queued' | 'quote_sending' | 'quote_inflight'
  | 'pending' | 'queued' | 'dispatching' | 'dispatch_unknown' | 'checking_unknown'
  | 'dispatched' | 'card_updating' | 'submitted' | 'failed';

export interface NativeCardInput {
  __quote: QuotedReply;
  __seen: string[];
  __localRunId?: string;
}

export interface LarkCardInteraction {
  message_id: string;
  push_id: string;
  action_id: string;
  interaction_type: 'answer' | 'prompt';
  request_id: string | null;
  task_id: string;
  chat_id: string;
  actor_sso_id: string;
  provider: string;
  question_count: number;
  operator_open_id: string;
  submission_action_id: string | null;
  answers_json: CardAnswers | NativeCardInput | string | null;
  update_expired?: number;
  card_json: Record<string, unknown> | string;
  status: LarkCardInteractionStatus;
  last_error: string | null;
  attempt_count: number;
}

interface CreateInput {
  messageId: string;
  pushId: string;
  actionId: string;
  taskId: string;
  chatId: string;
  actorSsoId: string;
  provider: string;
  openId: string;
  card: Record<string, unknown>;
}

export async function createLarkCardInteraction(input: CreateInput & {
  requestId: string;
  questionCount: number;
}): Promise<void> {
  await insertInteraction(input, 'answer', input.requestId, input.questionCount);
}

export async function createLarkPromptInteraction(input: CreateInput): Promise<void> {
  await insertInteraction(input, 'prompt', null, 1);
}

async function insertInteraction(
  input: CreateInput,
  interactionType: 'answer' | 'prompt',
  requestId: string | null,
  questionCount: number,
): Promise<void> {
  await executeWeacon(
    `INSERT INTO weacon_lark_card_interactions
       (message_id, push_id, action_id, interaction_type, request_id, task_id, chat_id,
        actor_sso_id, provider, question_count, operator_open_id, card_json, status)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending')
     ON DUPLICATE KEY UPDATE message_id = VALUES(message_id)`,
    [input.messageId, input.pushId, input.actionId, interactionType, requestId, input.taskId,
      input.chatId, input.actorSsoId, input.provider, questionCount, input.openId, JSON.stringify(input.card)],
  );
}

export const interactionColumns = `message_id, push_id, action_id, interaction_type, request_id, task_id, chat_id,
  actor_sso_id, provider, question_count, operator_open_id, submission_action_id,
  answers_json, card_json, status, last_error, attempt_count,
  (created_at < DATE_SUB(CURRENT_TIMESTAMP(3), INTERVAL 14 DAY)) AS update_expired`;

export async function getLarkCardInteraction(messageId: string): Promise<LarkCardInteraction | null> {
  return queryOneWeaconRow<LarkCardInteraction>(
    `SELECT ${interactionColumns} FROM weacon_lark_card_interactions WHERE message_id = ?`,
    [messageId],
  );
}

type LarkCardEnqueueResult =
  | { status: 'queued'; enqueued: true }
  | { status: Exclude<LarkCardInteractionStatus, 'pending'>; lastError: string | null; enqueued: false }
  | null;

/** Persist the callback payload and stable idempotency id; no Agent I/O happens in the callback request. */
export async function enqueueLarkCardInteraction(messageId: string, answers: CardAnswers): Promise<LarkCardEnqueueResult> {
  return withWeaconTransaction(async (transaction) => {
    const row = await transaction.queryOne<LarkCardInteraction>(
      `SELECT ${interactionColumns} FROM weacon_lark_card_interactions WHERE message_id = ? FOR UPDATE`,
      [messageId],
    );
    if (!row) return null;
    if (row.status !== 'pending') return { status: row.status, lastError: row.last_error, enqueued: false };
    const submissionActionId = randomUUID();
    const seen = nativeMessageReceipts(row);
    if (seen.length) answers = { ...answers, __seen: seen };
    await transaction.execute(
      `UPDATE weacon_lark_card_interactions
          SET status = 'queued', submission_action_id = ?, answers_json = ?,
              attempt_count = 0, next_attempt_at = CURRENT_TIMESTAMP(3), last_error = NULL
        WHERE message_id = ?`,
      [submissionActionId, JSON.stringify(answers), messageId],
    );
    return { status: 'queued', enqueued: true };
  });
}

const claimStates: Partial<Record<LarkCardInteractionStatus, LarkCardInteractionStatus>> = {
  queued: 'dispatching', quote_queued: 'quote_sending',
  dispatch_unknown: 'checking_unknown', dispatched: 'card_updating',
};

/** Claim either an Agent dispatch or a card-only update. Expired leases resume their own stage. */
export async function claimLarkCardInteractionWork(limit = 10): Promise<LarkCardInteraction[]> {
  await executeWeacon(
    `UPDATE weacon_lark_card_interactions
        SET status = CASE
              WHEN status = 'dispatching' THEN 'queued'
              WHEN status = 'quote_sending' THEN 'quote_queued'
              WHEN status IN ('quote_inflight', 'checking_unknown') THEN 'dispatch_unknown'
              ELSE 'dispatched' END,
            submitting_at = NULL, next_attempt_at = CURRENT_TIMESTAMP(3)
      WHERE status IN ('dispatching', 'quote_sending', 'quote_inflight', 'checking_unknown', 'card_updating')
        AND submitting_at < DATE_SUB(CURRENT_TIMESTAMP(3), INTERVAL 5 MINUTE)`,
  );
  const candidates = await queryWeaconRows<{ message_id: string }>(
    `SELECT message_id FROM weacon_lark_card_interactions
      WHERE status IN ('queued', 'quote_queued', 'dispatch_unknown', 'dispatched')
        AND (next_attempt_at IS NULL OR next_attempt_at <= CURRENT_TIMESTAMP(3))
      ORDER BY created_at ASC LIMIT ?`,
    [limit],
  );
  const claimed = await Promise.all(candidates.map(({ message_id }) => withWeaconTransaction(async (transaction) => {
    const row = await transaction.queryOne<LarkCardInteraction>(
      `SELECT ${interactionColumns} FROM weacon_lark_card_interactions WHERE message_id = ?
         AND (next_attempt_at IS NULL OR next_attempt_at <= CURRENT_TIMESTAMP(3)) FOR UPDATE`,
      [message_id],
    );
    if (!row) return null;
    const claimedStatus = claimStates[row.status];
    if (!claimedStatus) return null;
    await transaction.execute(
      `UPDATE weacon_lark_card_interactions
          SET status = ?, submitting_at = CURRENT_TIMESTAMP(3), attempt_count = attempt_count + 1
        WHERE message_id = ?`,
      [claimedStatus, message_id],
    );
    return { ...row, status: claimedStatus, attempt_count: Number(row.attempt_count) + 1 };
  })));
  return claimed.filter((row) => row !== null) as LarkCardInteraction[];
}

export async function deleteExpiredLarkCardInteractions(): Promise<void> {
  await executeWeacon(
    `DELETE FROM weacon_lark_card_interactions
      WHERE created_at < DATE_SUB(CURRENT_TIMESTAMP(3), INTERVAL 30 DAY)
        AND status IN ('pending', 'submitted', 'failed')`,
  );
}

// Fence a slow uploader from a newer worker before crossing the Agent send boundary.
// Once sent, a lost lease can only reconcile the original receipt.
export async function beginQuotedDispatch(row: LarkCardInteraction): Promise<void> {
  const result = await executeWeacon(
    `UPDATE weacon_lark_card_interactions SET status = 'quote_inflight', submitting_at = CURRENT_TIMESTAMP(3)
      WHERE message_id = ? AND submission_action_id = ? AND status = 'quote_sending' AND attempt_count = ?`,
    [row.message_id, row.submission_action_id, row.attempt_count],
  );
  if (!result.affectedRows) throw new Error('reply_reservation_changed');
  row.status = 'quote_inflight';
}

export async function markLarkCardInteractionDispatched(row: LarkCardInteraction): Promise<boolean> {
  const result = await executeWeacon(
    `UPDATE weacon_lark_card_interactions
        SET status = 'card_updating', submitting_at = CURRENT_TIMESTAMP(3), attempt_count = 0,
            next_attempt_at = NULL, last_error = NULL
      WHERE message_id = ? AND submission_action_id <=> ? AND status = ? AND attempt_count = ?`,
    [row.message_id, row.submission_action_id, row.status, row.attempt_count],
  );
  return result.affectedRows > 0;
}

export async function retryLarkCardDispatch(row: LarkCardInteraction, error: string): Promise<void> {
  await executeWeacon(
    `UPDATE weacon_lark_card_interactions
        SET status = IF(status = 'quote_sending', 'quote_queued', 'queued'), submitting_at = NULL,
            next_attempt_at = TIMESTAMPADD(SECOND, LEAST(60, POW(2, LEAST(attempt_count, 6))), CURRENT_TIMESTAMP(3)),
            last_error = ?
      WHERE message_id = ? AND status IN ('dispatching', 'quote_sending')
          AND submission_action_id = ? AND attempt_count = ?`,
    [error.slice(0, 128), row.message_id, row.submission_action_id, row.attempt_count],
  );
}

export async function markLarkCardDispatchUnknown(row: LarkCardInteraction, error: string): Promise<boolean> {
  const result = await executeWeacon(
    `UPDATE weacon_lark_card_interactions
        SET status = 'dispatch_unknown', submitting_at = NULL,
            next_attempt_at = DATE_ADD(CURRENT_TIMESTAMP(3), INTERVAL 5 SECOND), last_error = ?
      WHERE message_id = ? AND submission_action_id <=> ? AND status = ? AND attempt_count = ?`,
    [error.slice(0, 128), row.message_id, row.submission_action_id, row.status, row.attempt_count],
  );
  return result.affectedRows > 0;
}

export async function retryLarkCardDispatchUnknown(messageId: string): Promise<void> {
  await executeWeacon(
    `UPDATE weacon_lark_card_interactions
        SET status = 'dispatch_unknown', submitting_at = NULL,
            next_attempt_at = DATE_ADD(CURRENT_TIMESTAMP(3), INTERVAL 15 SECOND)
      WHERE message_id = ? AND status = 'checking_unknown'`,
    [messageId],
  );
}

export const resolveLarkCardDispatchUnknown = markLarkCardInteractionDispatched;

export async function retryLarkCardUpdate(messageId: string, error: string): Promise<void> {
  await executeWeacon(
    `UPDATE weacon_lark_card_interactions
        SET status = 'dispatched', submitting_at = NULL,
            next_attempt_at = TIMESTAMPADD(SECOND, LEAST(60, POW(2, LEAST(attempt_count, 6))), CURRENT_TIMESTAMP(3)),
            last_error = ?
      WHERE message_id = ? AND status = 'card_updating'`,
    [error.slice(0, 128), messageId],
  );
}

// Keep only delivery fingerprints, including across a definite rejection and a new submission.
const keepReceipts = `CASE
  WHEN interaction_type = 'prompt' AND JSON_CONTAINS_PATH(answers_json, 'one', '$.__seen')
  THEN JSON_OBJECT('__seen', JSON_EXTRACT(answers_json, '$.__seen')) ELSE NULL END`;

/** A definite Agent rejection permits a fresh user submission with a fresh idempotency id. */
export async function resetRejectedLarkCardInteraction(row: LarkCardInteraction, error: string): Promise<boolean> {
  const result = await executeWeacon(
    `UPDATE weacon_lark_card_interactions
        SET status = 'pending', submission_action_id = NULL, answers_json = ${keepReceipts},
            submitting_at = NULL, next_attempt_at = NULL, attempt_count = 0, last_error = ?
      WHERE message_id = ? AND submission_action_id = ? AND status = ? AND attempt_count = ?`,
    [error.slice(0, 128), row.message_id, row.submission_action_id, row.status, row.attempt_count],
  );
  return result.affectedRows > 0;
}

/** Unknown/permanent outcomes are terminal to prevent a potentially duplicated Agent turn. */
export async function failLarkCardInteraction(row: LarkCardInteraction, error: string): Promise<boolean> {
  const result = await executeWeacon(
    `UPDATE weacon_lark_card_interactions
        SET status = 'failed', answers_json = ${keepReceipts}, card_json = JSON_OBJECT(),
            submitting_at = NULL, next_attempt_at = NULL, last_error = ?
      WHERE message_id = ? AND submission_action_id <=> ? AND status = ? AND attempt_count = ?`,
    [error.slice(0, 128), row.message_id, row.submission_action_id, row.status, row.attempt_count],
  );
  return result.affectedRows > 0;
}

export async function expirePendingLarkAnswerCard(input: {
  chatId: string;
  requestId: string;
  provider: string;
}): Promise<void> {
  await executeWeacon(
    `UPDATE weacon_lark_card_interactions
        SET status = 'failed', answers_json = NULL, card_json = JSON_OBJECT(),
            submitting_at = NULL, next_attempt_at = NULL, last_error = 'interaction_expired'
      WHERE chat_id = ? AND request_id = ? AND provider = ?
        AND interaction_type = 'answer' AND status = 'pending'`,
    [input.chatId, input.requestId, input.provider],
  );
}

export async function submitLarkCardInteraction(messageId: string): Promise<void> {
  await executeWeacon(
    `UPDATE weacon_lark_card_interactions
        SET status = 'submitted', answers_json = ${keepReceipts}, card_json = JSON_OBJECT(),
            submitting_at = NULL, next_attempt_at = NULL,
            submitted_at = CURRENT_TIMESTAMP(3), last_error = NULL
      WHERE message_id = ? AND status = 'card_updating'`,
    [messageId],
  );
}

export function parseCardJson(value: Record<string, unknown> | string): Record<string, unknown> {
  return typeof value === 'string' ? JSON.parse(value) as Record<string, unknown> : value;
}

function storedInput(value: LarkCardInteraction['answers_json']): CardAnswers | NativeCardInput {
  return typeof value === 'string' ? JSON.parse(value) : value ?? {};
}

export function nativeMessageReceipts(row: LarkCardInteraction): string[] {
  if (row.interaction_type !== 'prompt') return [];
  const seen = storedInput(row.answers_json).__seen;
  return Array.isArray(seen) ? seen : [];
}

export function quotedReply(row: LarkCardInteraction): QuotedReply | null {
  if (row.interaction_type !== 'prompt') return null;
  const quote = storedInput(row.answers_json).__quote;
  return quote && typeof quote === 'object' && !Array.isArray(quote) ? quote : null;
}

export function parseAnswersJson(value: LarkCardInteraction['answers_json']): CardAnswers {
  const input = storedInput(value);
  if (typeof input.__quote === 'object' && !Array.isArray(input.__quote)) {
    return input.__localRunId ? { __localRunId: input.__localRunId } : {};
  }
  return input as CardAnswers;
}

/** Freeze the local runtime identity before any send. Lease recovery reuses it. */
export async function reserveLocalPromptRun(row: LarkCardInteraction, runId: string): Promise<string> {
  return withWeaconTransaction(async (transaction) => {
    const current = await transaction.queryOne<LarkCardInteraction>(
      `SELECT ${interactionColumns} FROM weacon_lark_card_interactions WHERE message_id = ? FOR UPDATE`, [row.message_id],
    );
    if (!current || !['dispatching', 'quote_sending'].includes(current.status) || current.submission_action_id !== row.submission_action_id) {
      throw new Error('local_prompt_reservation_changed');
    }
    const answers = parseAnswersJson(current.answers_json);
    const saved = answers.__localRunId;
    if (typeof saved === 'string' && /^[a-f0-9]{64}$/.test(saved)) return saved;
    await transaction.execute(
      `UPDATE weacon_lark_card_interactions SET answers_json = JSON_SET(answers_json, '$.__localRunId', ?)
        WHERE message_id = ?`, [runId, row.message_id],
    );
    return runId;
  });
}
