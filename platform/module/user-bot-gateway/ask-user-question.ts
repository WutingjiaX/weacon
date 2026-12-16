import { validateDigitalEmployeeMessage, type DigitalEmployeeOwnerTakeover } from './digital-employees';
import { parseDigitalEmployeeGrant } from '../auth/digital-employees';
import 'server-only';

import { randomUUID } from 'node:crypto';
import { dispatchAction, getAgentActionResult, getOwnedActionResult } from '../agents/registry';
import { parseAnswerInteractionInput, type CardInteractionAnswers } from '../lark/card-interaction-input';
import { classifyCardDispatch } from '../lark/card-interaction-policy';
import { executeWeacon, queryOneWeaconRow, withWeaconTransaction } from '../rds';
import { getInteractiveChatContext } from '../tasks/claude';
import { isChatProvider, providerAction } from '../tasks/providers';
import { encryptBotSecret } from '../user-bots/credentials';
import type { GroupTaskResumeGuard } from './group-tasks';

interface PendingUserBotInteraction {
  outbox_id: number;
  source_message_id: number;
  interaction_submitter_json?: string | DigitalEmployeeOwnerTakeover | null;
  owner_open_id: string;
  request_id: string;
  task_id: string;
  chat_id: string;
  provider: string;
  owner_sso_id: string;
  operator_open_id: string;
  questions_json: string;
  status: string;
  submission_action_id: string | null;
  answers_json: string | CardInteractionAnswers | null;
  attempt_count: number;
  queued_payload_json?: string | { groupTaskResume?: GroupTaskResumeGuard } | null;
}

const interactionColumns = `o.*, o.id AS outbox_id, message.id AS source_message_id, bot.owner_open_id, o.interaction_request_id AS request_id,
  message.target_task_id AS task_id, message.target_chat_id AS chat_id,
  message.target_provider AS provider, bot.owner_sso_id, queued.payload_json AS queued_payload_json,
  o.interaction_operator_open_id AS operator_open_id,
  o.interaction_questions_json AS questions_json, o.interaction_status AS status,
  o.interaction_submission_action_id AS submission_action_id,
  o.interaction_answers_json AS answers_json,
  o.interaction_attempt_count AS attempt_count`;

function rawFormValue(raw: unknown): Record<string, unknown> | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const root = raw as Record<string, unknown>;
  const event = root.event && typeof root.event === 'object' ? root.event as Record<string, unknown> : root;
  const action = event.action && typeof event.action === 'object' ? event.action as Record<string, unknown> : event;
  const value = action.form_value ?? action.formValue;
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

export async function answerUserBotInteraction(input: {
  botId: number;
  messageId: string;
  operatorOpenId: string;
  operatorUserId?: string;
  rawEvent: unknown;
}): Promise<'queued' | 'forbidden' | 'invalid' | 'missing' | 'duplicate'> {
  const row = await queryOneWeaconRow<PendingUserBotInteraction>(
    `SELECT ${interactionColumns}
       FROM weacon_user_bot_outbox o
       JOIN weacon_user_bot_messages message ON message.id = o.source_message_id
       JOIN weacon_user_bots bot ON bot.id = o.bot_id
       LEFT JOIN weacon_chat_message_queue queued ON queued.action_id = message.action_id
      WHERE o.bot_id = ? AND o.sent_message_id = ? AND o.card_kind = 'turn'`,
    [input.botId, input.messageId],
  );
  if (!row?.request_id || !row.task_id || !row.chat_id) return 'missing';
  // SELECT * remains compatible with schemas predating the optional delegation column.
  const source = await queryOneWeaconRow<{ digital_employee_json?: unknown }>(
    'SELECT * FROM weacon_user_bot_messages WHERE id = ?', [row.source_message_id]);
  const grant = parseDigitalEmployeeGrant(source?.digital_employee_json);
  let ownerTakeover: DigitalEmployeeOwnerTakeover | undefined;
  if (grant?.version === 2 && grant.ownerSsoId !== row.owner_sso_id) {
    if (input.operatorUserId && input.operatorUserId !== grant.userId) {
      // A candidate only: validateDigitalEmployeeMessage proves its email before accepting.
      ownerTakeover = { ssoId: grant.ownerSsoId, openId: input.operatorOpenId, userId: input.operatorUserId };
    }
  } else if (input.operatorOpenId === row.owner_open_id) {
    ownerTakeover = { ssoId: row.owner_sso_id, openId: input.operatorOpenId };
  }
  const employee = await validateDigitalEmployeeMessage(row.source_message_id, undefined, ownerTakeover).catch(() => false as const);
  if (employee === false) return 'forbidden';
  if (row.operator_open_id !== input.operatorOpenId && !(employee && ownerTakeover)) return 'forbidden';
  if (row.status !== 'pending') return 'duplicate';
  const questions = JSON.parse(row.questions_json) as Array<{ answerKey: string }>;
  const answers = parseAnswerInteractionInput(rawFormValue(input.rawEvent), questions.map((question) => question.answerKey));
  if (!answers || Object.keys(answers).length !== questions.length) return 'invalid';
  const submissionActionId = randomUUID();
  const queued = await withWeaconTransaction(async (transaction) => {
    const result = await transaction.execute(
      `UPDATE weacon_user_bot_outbox SET interaction_status = 'queued',
         interaction_answers_json = ?, interaction_submission_action_id = ?,
         interaction_next_attempt_at = CURRENT_TIMESTAMP(3), card_state = 'processing',
         interaction_attempt_count = 0,
         content_encrypted = ?, status = 'pending', lease_expires_at = NULL, error = NULL${employee ? ', interaction_submitter_json = ?' : ''}
       WHERE id = ? AND interaction_status = 'pending'`,
      [JSON.stringify(answers), submissionActionId, encryptBotSecret('已收到回答，正在发送给 Agent'),
        ...(employee ? [ownerTakeover ? JSON.stringify(ownerTakeover) : null] : []), row.outbox_id],
    );
    return result.affectedRows === 1;
  });
  return queued ? 'queued' : 'duplicate';
}

function parsedAnswers(row: PendingUserBotInteraction): CardInteractionAnswers {
  if (!row.answers_json) return {};
  return typeof row.answers_json === 'string' ? JSON.parse(row.answers_json) as CardInteractionAnswers : row.answers_json;
}

function ownerSubmission(row: PendingUserBotInteraction): DigitalEmployeeOwnerTakeover | undefined {
  const snapshot: unknown = typeof row.interaction_submitter_json === 'string'
    ? JSON.parse(row.interaction_submitter_json) : row.interaction_submitter_json;
  if (snapshot == null) return undefined;
  if (typeof snapshot !== 'object' || !('ssoId' in snapshot) || !('openId' in snapshot)
    || typeof snapshot.ssoId !== 'string' || typeof snapshot.openId !== 'string') throw new Error('回答操作者记录无效');
  if ('userId' in snapshot && typeof snapshot.userId !== 'string') throw new Error('回答操作者身份无效');
  return { ssoId: snapshot.ssoId, openId: snapshot.openId, ...('userId' in snapshot ? { userId: snapshot.userId as string } : {}) };
}

function groupResumeGuard(row: PendingUserBotInteraction): GroupTaskResumeGuard | undefined {
  const payload = typeof row.queued_payload_json === 'string' ? JSON.parse(row.queued_payload_json) : row.queued_payload_json;
  const guard = payload?.groupTaskResume;
  const takeover = ownerSubmission(row);
  if (!guard || !takeover) return guard;
  // The answering owner becomes the requester; retain target, session, and binding checks.
  return { ...guard, requester: { sender_kind: 'user', sender_open_id: takeover.openId,
    sender_sso_id: takeover.ssoId, sender_external_id: `user:${takeover.openId}` } };
}

async function markPending(row: PendingUserBotInteraction, error: string): Promise<void> {
  await executeWeacon(
    `UPDATE weacon_user_bot_outbox SET interaction_status = 'pending', card_state = 'awaiting_user',
       content_encrypted = ?, status = 'pending', lease_expires_at = NULL,
       interaction_next_attempt_at = NULL, error = ?
     WHERE id = ? AND interaction_submission_action_id = ?`,
    [encryptBotSecret(`回答未能发送：${error}。请检查后重试。`), error.slice(0, 1024),
      row.outbox_id, row.submission_action_id],
  );
}

async function markSubmitted(row: PendingUserBotInteraction, content = '已收到回答，Agent 正在继续处理'): Promise<void> {
  await executeWeacon(
    `UPDATE weacon_user_bot_outbox SET interaction_status = 'submitted', card_state = 'processing',
       content_encrypted = ?, status = 'pending', lease_expires_at = NULL,
       interaction_next_attempt_at = NULL, error = NULL
     WHERE id = ? AND interaction_submission_action_id = ?`,
    [encryptBotSecret(content), row.outbox_id, row.submission_action_id],
  );
}

async function dispatchQueued(row: PendingUserBotInteraction): Promise<void> {
  let acceptedByAgent = false;
  try {
    if (!row.submission_action_id) throw new Error('interaction_submission_missing');
    await validateDigitalEmployeeMessage(row.source_message_id, undefined, ownerSubmission(row));
    const context = await getInteractiveChatContext(row.owner_sso_id, row.chat_id);
    if (context.chat.task_id !== row.task_id || !isChatProvider(row.provider)) {
      await markPending(row, '回答对应的会话已经失效');
      return;
    }
    const guard = groupResumeGuard(row);
    if (guard) await (await import('./group-tasks')).validateGroupTaskResume(context.chat, context.task, guard);
    const answers = parsedAnswers(row);
    const dispatch = await dispatchAction(context.task.agent_id, {
      type: providerAction(row.provider),
      payload: { operation: 'answer-interaction', taskId: row.task_id, chatId: row.chat_id,
        sessionId: context.chat.session_id, requestId: row.request_id, answers },
    }, { actionId: row.submission_action_id, persist: true });
    const body = (dispatch.body ?? {}) as { ok?: boolean; error?: unknown };
    const outcome = classifyCardDispatch({ ok: dispatch.ok, status: dispatch.status, error: body.error });
    if (outcome === 'unknown') {
      await executeWeacon(`UPDATE weacon_user_bot_outbox SET interaction_status = 'dispatch_unknown',
        interaction_next_attempt_at = DATE_ADD(CURRENT_TIMESTAMP(3), INTERVAL 5 SECOND), error = ?
        WHERE id = ? AND interaction_submission_action_id = ?`,
      ['agent_dispatch_outcome_unknown', row.outbox_id, row.submission_action_id]);
      return;
    }
    if (outcome !== 'accepted' || (!dispatch.deduplicated && body.ok !== true)) {
      await markPending(row, 'Agent 已拒绝这次回答');
      return;
    }
    acceptedByAgent = true;
    await markSubmitted(row);
  } catch (error) {
    if (!acceptedByAgent && error instanceof Error && 'code' in error && error.code === 'DIGITAL_EMPLOYEE_AUTHORIZATION') {
      await markPending(row, error.message);
      return;
    }
    if (!acceptedByAgent && row.attempt_count >= 5) {
      await markPending(row, '连续多次无法连接 Agent');
      return;
    }
    await executeWeacon(
      `UPDATE weacon_user_bot_outbox SET interaction_status = ?,
         interaction_next_attempt_at = DATE_ADD(CURRENT_TIMESTAMP(3), INTERVAL 5 SECOND), error = ?
       WHERE id = ? AND interaction_submission_action_id = ?`,
      [acceptedByAgent ? 'dispatching' : 'queued',
        (error instanceof Error ? error.message : String(error)).slice(0, 1024), row.outbox_id, row.submission_action_id],
    );
  }
}

async function reconcileUnknown(row: PendingUserBotInteraction): Promise<void> {
  if (!row.submission_action_id) return markPending(row, '回答请求缺少幂等标识');
  try {
    const guard = groupResumeGuard(row);
    let action;
    if (guard) {
      const context = await getInteractiveChatContext(row.owner_sso_id, row.chat_id);
      await (await import('./group-tasks')).validateGroupTaskResume(context.chat, context.task, guard);
      action = await getAgentActionResult(context.task.agent_id, row.submission_action_id);
    } else action = await getOwnedActionResult(row.owner_sso_id, row.submission_action_id);
    if (!action || action.status === 'dispatching' || action.status === 'unknown') {
      await executeWeacon(`UPDATE weacon_user_bot_outbox SET interaction_status = 'dispatch_unknown',
        interaction_next_attempt_at = DATE_ADD(CURRENT_TIMESTAMP(3), INTERVAL 5 SECOND)
        WHERE id = ? AND interaction_submission_action_id = ?`, [row.outbox_id, row.submission_action_id]);
      return;
    }
    if (action.status === 'failed' || action.status === 'error') return markPending(row, 'Agent 未能接收这次回答');
    await markSubmitted(row, '回答已经送达，Agent 正在继续处理');
  } catch (error) {
    await executeWeacon(`UPDATE weacon_user_bot_outbox SET interaction_status = 'dispatch_unknown',
      interaction_next_attempt_at = DATE_ADD(CURRENT_TIMESTAMP(3), INTERVAL 10 SECOND), error = ?
      WHERE id = ? AND interaction_submission_action_id = ?`,
    [(error instanceof Error ? error.message : String(error)).slice(0, 1024), row.outbox_id, row.submission_action_id]);
  }
}

export async function processUserBotInteractions(limit = 10): Promise<number> {
  const rows = await withWeaconTransaction(async (transaction) => {
    await transaction.execute(`UPDATE weacon_user_bot_outbox SET interaction_status = 'queued',
      interaction_next_attempt_at = CURRENT_TIMESTAMP(3)
      WHERE interaction_status = 'dispatching' AND updated_at < DATE_SUB(CURRENT_TIMESTAMP(3), INTERVAL 5 MINUTE)`);
    await transaction.execute(`UPDATE weacon_user_bot_outbox SET interaction_status = 'dispatch_unknown',
      interaction_next_attempt_at = CURRENT_TIMESTAMP(3)
      WHERE interaction_status = 'checking_unknown' AND updated_at < DATE_SUB(CURRENT_TIMESTAMP(3), INTERVAL 5 MINUTE)`);
    const claimed = await transaction.query<PendingUserBotInteraction>(
      `SELECT ${interactionColumns} FROM weacon_user_bot_outbox o
       JOIN weacon_user_bot_messages message ON message.id = o.source_message_id
       JOIN weacon_user_bots bot ON bot.id = o.bot_id AND bot.conversation_enabled = 1
       LEFT JOIN weacon_chat_message_queue queued ON queued.action_id = message.action_id
       WHERE o.interaction_status IN ('queued','dispatch_unknown')
         AND (o.interaction_next_attempt_at IS NULL OR o.interaction_next_attempt_at <= CURRENT_TIMESTAMP(3))
       ORDER BY o.updated_at LIMIT ${Math.max(1, Math.min(20, Math.trunc(limit)))} FOR UPDATE SKIP LOCKED`,
    );
    for (const item of claimed) await transaction.execute(
      `UPDATE weacon_user_bot_outbox SET
         interaction_attempt_count = IF(interaction_status = 'queued', interaction_attempt_count + 1, interaction_attempt_count),
         interaction_status = ?
       WHERE id = ?`,
      [item.status === 'dispatch_unknown' ? 'checking_unknown' : 'dispatching', item.outbox_id],
    );
    return claimed;
  });
  await Promise.all(rows.map((row) => row.status === 'dispatch_unknown' ? reconcileUnknown(row) : dispatchQueued(row)));
  return rows.length;
}

export type { CardInteractionAnswers };
