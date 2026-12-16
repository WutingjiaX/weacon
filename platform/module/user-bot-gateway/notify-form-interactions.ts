import { authorizedOperator } from './worktree-welcome-actions';
import type { DigitalEmployeeGrant } from '../auth/digital-employees';
import 'server-only';

import { randomUUID } from 'node:crypto';
import { dispatchAction, getOwnedActionResult } from '../agents/registry';
import { userTurnContext, firstTurnContextPrompt } from '../tasks/turn-context';
import { chatSettings } from '../tasks/app-server';
import { captureSubagentInjectionPause, dispatchUserTurn } from '../tasks/subagent-injection-control';
import { buildWeaconChatContextSystemPrompt } from '../tasks/chat-context-prompt';
import { getInteractiveChatContext } from '../tasks/claude';
import { isAppServerProvider, isChatProvider, providerAction } from '../tasks/providers';
import { clearMissingChatSession, createChat, deleteChatById, getChatById, getTaskRequirementPrompt, reserveChatSession, setInitialChatTitle, touchChatUserMessage, updateChatSession } from '../tasks/registry';
import { decryptBotSecret, encryptBotSecret } from '../user-bots/credentials';
import { executeWeacon, queryOneWeaconRow, withWeaconTransaction } from '../rds';
import { classifyCardDispatch } from '../lark/card-interaction-policy';
import { analyticsEventId, deleteAnalyticsEventBestEffort, markAnalyticsEventSucceededBestEffort, recordAnalyticsBestEffort } from '../analytics/events';
import { parseNotifyFormAnswers, parseNotifyFormSchema, renderNotifyFormPrompt, resolveNotifyFormCardAction, type NotifyFormAction, type NotifyFormAnswer, type NotifyFormCardAction } from '../bot/notify-form';
import { recordIncomingBotMessage } from './store';
import { encodeBotMessage } from './attachments';
import type { UserBotRuntimeConfig } from '../user-bots/registry';

interface Row {
  interaction_id: string; message_id: string; bot_id: number; target_group_id: string;
  owner_sso_id: string; operator_open_id: string; agent_id: string; task_id: string; chat_id: string;
  provider: string; schema_encrypted: string; answers_encrypted: string | null; status: string;
  submission_action_id: string | null; attempt_count: number;
  submission_action_key: string | null; dispatched_chat_id: string | null;
  card_update_status: string; card_update_attempt_count: number;
}
const columns = `interaction_id, message_id, bot_id, target_group_id, owner_sso_id, operator_open_id,
  agent_id, task_id, chat_id, provider, schema_encrypted, answers_encrypted, status,
  submission_action_id, submission_action_key, dispatched_chat_id, attempt_count,
  card_update_status, card_update_attempt_count`;

function rawFormValue(raw: unknown): Record<string, unknown> | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const root = raw as Record<string, unknown>;
  const event = root.event && typeof root.event === 'object' ? root.event as Record<string, unknown> : root;
  const action = event.action && typeof event.action === 'object' ? event.action as Record<string, unknown> : event;
  const value = action.form_value ?? action.formValue;
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

export async function createNotifyFormInteraction(input: {
  interactionId: string; eventId: string; messageId: string; botId: number; groupId: string;
  ownerSsoId: string; operatorOpenId: string; agentId: string; taskId: string; chatId: string;
  provider: string; schema: unknown;
}): Promise<void> {
  const schema = parseNotifyFormSchema(input.schema);
  await executeWeacon(`INSERT INTO weacon_notify_form_interactions
    (interaction_id, source_event_id, message_id, bot_id, target_group_id, owner_sso_id,
     operator_open_id, agent_id, task_id, chat_id, provider, schema_encrypted, expires_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, DATE_ADD(CURRENT_TIMESTAMP(3), INTERVAL 30 DAY))
    ON DUPLICATE KEY UPDATE source_event_id = VALUES(source_event_id)`,
  [input.interactionId, input.eventId, input.messageId, input.botId, input.groupId, input.ownerSsoId,
    input.operatorOpenId, input.agentId, input.taskId, input.chatId, input.provider,
    encryptBotSecret(JSON.stringify(schema))]);
}

export async function answerNotifyFormInteraction(input: { botId: number; messageId: string; chatId: string; operatorOpenId: string; actionIdentity: NotifyFormCardAction | null; rawEvent: unknown }): Promise<'queued' | 'invalid' | 'missing' | 'duplicate'> {
  const row = await queryOneWeaconRow<Row>(`SELECT ${columns} FROM weacon_notify_form_interactions
    WHERE bot_id = ? AND message_id = ? AND expires_at > CURRENT_TIMESTAMP(3)`, [input.botId, input.messageId]);
  if (!row || row.target_group_id !== input.chatId) return 'missing';
  if (row.status !== 'pending') return 'duplicate';
  const schema = parseNotifyFormSchema(JSON.parse(decryptBotSecret(row.schema_encrypted)));
  if (!input.actionIdentity) return 'invalid';
  const submitAction = resolveNotifyFormCardAction(schema, input.actionIdentity, 'submit_prompt') as Extract<NotifyFormAction, { type: 'submit_prompt' }> | null;
  if (!submitAction) return 'invalid';
  const answers = parseNotifyFormAnswers(rawFormValue(input.rawEvent), schema, { skipRequired: true });
  if (!answers) return 'invalid';
  try {
    renderNotifyFormPrompt(schema, answers, submitAction.key);
  } catch { return 'invalid' }
  const actionId = randomUUID();
  const updated = await executeWeacon(`UPDATE weacon_notify_form_interactions
    SET status = 'queued', answers_encrypted = ?, submission_action_id = ?, submission_action_key = ?,
        operator_open_id = ?, dispatched_chat_id = NULL, attempt_count = 0,
        next_attempt_at = CURRENT_TIMESTAMP(3), last_error = NULL
    WHERE interaction_id = ? AND status = 'pending'`,
  [encryptBotSecret(JSON.stringify(answers)), actionId, submitAction.key, input.operatorOpenId, row.interaction_id]);
  return updated.affectedRows === 1 ? 'queued' : 'duplicate';
}

export async function enqueueNotifyFormChat(input: {
  config: UserBotRuntimeConfig;
  messageId: string;
  chatId: string;
  operatorOpenId: string;
  operatorSsoId: string | null;
  digitalEmployee?: DigitalEmployeeGrant | null;
  actionIdentity: NotifyFormCardAction | null;
  eventId: string;
  rawEvent: unknown;
}): Promise<'queued' | 'invalid' | 'missing' | 'duplicate'> {
  const row = await queryOneWeaconRow<Row>(`SELECT ${columns} FROM weacon_notify_form_interactions
    WHERE bot_id = ? AND message_id = ? AND expires_at > CURRENT_TIMESTAMP(3)`, [input.config.id, input.messageId]);
  if (!row || row.target_group_id !== input.chatId) return 'missing';
  const owner = input.operatorOpenId === input.config.ownerOpenId;
  if (!owner && !await authorizedOperator({ ...input, feishuChatId: input.chatId })) return 'invalid';
  const schema = parseNotifyFormSchema(JSON.parse(decryptBotSecret(row.schema_encrypted)));
  if (!input.actionIdentity) return 'invalid';
  const submitAction = resolveNotifyFormCardAction(schema, input.actionIdentity, 'submit_prompt') as Extract<NotifyFormAction, { type: 'submit_prompt' }> | null;
  if (!submitAction) return 'invalid';
  const answers = parseNotifyFormAnswers(rawFormValue(input.rawEvent), schema, { skipRequired: true });
  if (!answers) return 'invalid';
  let prompt = '';
  try { prompt = renderNotifyFormPrompt(schema, answers, submitAction.key); } catch { return 'invalid' }
  if (!prompt) return 'invalid';
  const actionId = await recordIncomingBotMessage({
    botId: input.config.id, ownerSsoId: row.owner_sso_id, ownerOpenId: input.config.ownerOpenId,
    feishuMessageId: `notify-card-action:${input.eventId}`, replyToMessageId: input.messageId,
    feishuParentMessageId: null, feishuChatId: input.chatId, feishuCreateTime: Date.now(),
    senderOpenId: input.operatorOpenId, senderKind: 'user', senderExternalId: `user:${input.operatorOpenId}`,
    digitalEmployee: input.digitalEmployee,
    senderAppId: null, senderOpenBotId: null, senderSsoId: owner ? row.owner_sso_id : input.operatorSsoId,
    allowGroupMentionsFromOthers: input.config.allowGroupMentionsFromOthers,
    allowCrossTeamGroupMentions: input.config.allowCrossTeamGroupMentions,
    privateTargetConfigured: true, groupTargetReady: true, chatType: 'group', messageType: 'text',
    content: encodeBotMessage(prompt, []), mentionedBot: true,
    routingIntent: submitAction.conversationKind === 'new_chat' ? 'new_chat' : undefined,
    cardActionConversationKind: submitAction.conversationKind,
    targetTaskId: row.task_id,
    targetChatId: submitAction.conversationKind === 'resume_chat' ? row.chat_id : null,
    targetProvider: row.provider,
    allowCommands: false,
  });
  return actionId ? 'queued' : 'duplicate';
}

async function resetPending(row: Row, error: string): Promise<void> {
  if (row.submission_action_id) {
    await deleteAnalyticsEventBestEffort(analyticsEventId('prompt_submitted', row.submission_action_id));
  }
  await executeWeacon(`UPDATE weacon_notify_form_interactions SET status = 'pending', answers_encrypted = NULL,
    submission_action_id = NULL, submission_action_key = NULL, dispatched_chat_id = NULL,
    next_attempt_at = NULL, last_error = ? WHERE interaction_id = ?`,
  [error.slice(0, 1024), row.interaction_id]);
}

async function dispatchQueued(row: Row): Promise<void> {
  let acceptedByAgent = false;
  try {
    if (!row.submission_action_id || !row.submission_action_key || !row.answers_encrypted || !isChatProvider(row.provider)) return resetPending(row, 'interaction context is invalid');
    const context = await getInteractiveChatContext(row.owner_sso_id, row.chat_id);
    if (context.task.agent_id !== row.agent_id || context.chat.task_id !== row.task_id) return resetPending(row, 'chat is no longer available');
    const schema = parseNotifyFormSchema(JSON.parse(decryptBotSecret(row.schema_encrypted)));
    const submitAction = schema.actions.find((action): action is Extract<NotifyFormAction, { type: 'submit_prompt' }> =>
      action.type === 'submit_prompt' && action.key === row.submission_action_key);
    if (!submitAction) return resetPending(row, 'submit action is no longer available');
    const newChat = submitAction.conversationKind === 'new_chat';
    if (!newChat && !context.chat.session_id) return resetPending(row, 'chat is no longer resumable');
    const answers = JSON.parse(decryptBotSecret(row.answers_encrypted)) as Record<string, NotifyFormAnswer>;
    const prompt = renderNotifyFormPrompt(schema, answers, submitAction.key);
    if (!prompt) return resetPending(row, 'form produced an empty prompt');
    const settings = chatSettings(context.chat.settings_json);
    const observedPauseId = newChat ? null : captureSubagentInjectionPause(row.chat_id, settings.subagentInjectionPauseId ?? null);
    const dispatchedChatId = newChat ? row.submission_action_id : row.chat_id;
    let dispatchedChat = newChat ? await getChatById(dispatchedChatId) : context.chat;
    if (newChat && !dispatchedChat) {
      await createChat({ chatId: dispatchedChatId, taskId: row.task_id, ownerSsoId: row.owner_sso_id,
        provider: row.provider, chatKind: 'task-chat', settings: { ...settings,
          subagentInjectionPauseId: undefined, subagentInjectionResumeRequests: undefined } });
      await Promise.all([
        setInitialChatTitle(dispatchedChatId, Array.from(prompt).slice(0, 255).join('')),
        recordAnalyticsBestEffort({ eventId: analyticsEventId('chat_created', dispatchedChatId),
          eventName: 'chat_created', eventSource: 'server', actorSsoId: row.owner_sso_id,
          entityType: 'chat', entityId: dispatchedChatId, correlationId: dispatchedChatId, result: 'success',
          properties: { chat_id: dispatchedChatId, task_id: row.task_id, provider: row.provider, origin: 'lark_card' } }),
      ]);
      dispatchedChat = await getChatById(dispatchedChatId);
    }
    if (!dispatchedChat) return resetPending(row, 'target chat could not be created');
    let sessionId = newChat ? dispatchedChat.session_id ?? '' : context.chat.session_id ?? '';
    if (newChat && !sessionId && (row.provider === 'claude-code' || row.provider === 'pi')) {
      sessionId = randomUUID();
      if (!await reserveChatSession(dispatchedChatId, sessionId)) {
        dispatchedChat = await getChatById(dispatchedChatId);
        sessionId = dispatchedChat?.session_id ?? '';
      }
    }
    const operator = await queryOneWeaconRow<{ owner_sso_id: string }>(
      'SELECT owner_sso_id FROM weacon_user_bots WHERE id = ? AND owner_open_id = ?', [row.bot_id, row.operator_open_id],
    );
    const turnContext = await userTurnContext(operator?.owner_sso_id);
    const requirementSystemPrompt = newChat ? [
      buildWeaconChatContextSystemPrompt({ chatId: dispatchedChatId, taskId: row.task_id, provider: row.provider }),
      await getTaskRequirementPrompt(row.task_id),
      firstTurnContextPrompt(turnContext),
    ].filter(Boolean).join('\n\n') : undefined;
    await executeWeacon('UPDATE weacon_notify_form_interactions SET dispatched_chat_id = ? WHERE interaction_id = ?',
      [dispatchedChatId, row.interaction_id]);
    const promptEventId = analyticsEventId('prompt_submitted', row.submission_action_id);
    await recordAnalyticsBestEffort({ eventId: promptEventId, eventName: 'prompt_submitted', eventSource: 'server',
      actorSsoId: row.owner_sso_id, entityType: 'chat', entityId: dispatchedChatId,
      correlationId: row.submission_action_id, properties: { chat_id: dispatchedChatId, provider: row.provider,
        is_first_turn: newChat, attachment_count: 0, trigger: 'user', origin: 'lark_card' } });
    const actionId = row.submission_action_id;
    const provider = row.provider;
    const dispatch = await dispatchUserTurn(dispatchedChatId, () => dispatchAction(context.task.agent_id, { type: providerAction(provider), payload: {
      operation: isAppServerProvider(provider) ? 'turn' : undefined, taskId: row.task_id,
      chatId: dispatchedChatId, sessionId: sessionId || undefined, text: prompt, resume: !newChat,
      cwdRepo: settings.cwdRepo, cwdPath: settings.cwdPath ?? '.', settings,
      requirementSystemPrompt,
      turnContext,
    } }, { actionId, persist: true }), observedPauseId, actionId);
    const outcome = classifyCardDispatch({ ok: dispatch.ok, status: dispatch.status, error: (dispatch.body as { error?: unknown } | null)?.error });
    if (outcome === 'unknown') {
      await executeWeacon(`UPDATE weacon_notify_form_interactions SET status = 'dispatch_unknown', next_attempt_at = DATE_ADD(CURRENT_TIMESTAMP(3), INTERVAL 5 SECOND) WHERE interaction_id = ?`, [row.interaction_id]);
    } else if (outcome === 'accepted') {
      acceptedByAgent = true;
      await Promise.all([markAnalyticsEventSucceededBestEffort(promptEventId), executeWeacon(`UPDATE weacon_notify_form_interactions SET status = 'submitted',
        answers_encrypted = NULL, submitted_at = CURRENT_TIMESTAMP(3), next_attempt_at = NULL, last_error = NULL,
        card_update_status = 'pending', card_update_next_attempt_at = CURRENT_TIMESTAMP(3), card_update_error = NULL
        WHERE interaction_id = ?`, [row.interaction_id]), touchChatUserMessage(dispatchedChatId),
        ...(newChat && !sessionId && typeof (dispatch.body as { result?: { sessionId?: unknown } } | null)?.result?.sessionId === 'string'
          ? [updateChatSession(dispatchedChatId, String((dispatch.body as { result: { sessionId: string } }).result.sessionId))] : [])]);
    } else {
      if (newChat) {
        if (sessionId) await clearMissingChatSession(dispatchedChatId, sessionId).catch(() => undefined);
        await deleteChatById(dispatchedChatId).catch(() => undefined);
      }
      await resetPending(row, 'Agent rejected the form submission');
    }
  } catch (error) {
    if (acceptedByAgent) {
      await executeWeacon(`UPDATE weacon_notify_form_interactions SET status = 'dispatch_unknown',
        next_attempt_at = DATE_ADD(CURRENT_TIMESTAMP(3), INTERVAL 5 SECOND), last_error = ?
        WHERE interaction_id = ?`, [(error instanceof Error ? error.message : String(error)).slice(0, 1024), row.interaction_id]);
      return;
    }
    if (row.attempt_count >= 5) return resetPending(row, 'Agent could not be reached');
    await executeWeacon(`UPDATE weacon_notify_form_interactions SET status = 'queued', next_attempt_at = DATE_ADD(CURRENT_TIMESTAMP(3), INTERVAL 5 SECOND), last_error = ? WHERE interaction_id = ?`, [(error instanceof Error ? error.message : String(error)).slice(0, 1024), row.interaction_id]);
  }
}

async function reconcileUnknown(row: Row): Promise<void> {
  if (!row.submission_action_id) return resetPending(row, 'missing submission action');
  const action = await getOwnedActionResult(row.owner_sso_id, row.submission_action_id).catch(() => null);
  if (!action || action.status === 'dispatching' || action.status === 'unknown') {
    await executeWeacon(`UPDATE weacon_notify_form_interactions SET status = 'dispatch_unknown', next_attempt_at = DATE_ADD(CURRENT_TIMESTAMP(3), INTERVAL 10 SECOND) WHERE interaction_id = ?`, [row.interaction_id]);
  } else if (action.status === 'failed' || action.status === 'error') await resetPending(row, 'Agent did not accept the form submission');
  else await Promise.all([markAnalyticsEventSucceededBestEffort(analyticsEventId('prompt_submitted', row.submission_action_id)), executeWeacon(`UPDATE weacon_notify_form_interactions SET status = 'submitted',
    answers_encrypted = NULL, submitted_at = CURRENT_TIMESTAMP(3), next_attempt_at = NULL,
    card_update_status = 'pending', card_update_next_attempt_at = CURRENT_TIMESTAMP(3), card_update_error = NULL
    WHERE interaction_id = ?`, [row.interaction_id]), touchChatUserMessage(row.dispatched_chat_id || row.chat_id)]);
}

export async function processNotifyFormInteractions(limit = 10): Promise<number> {
  const rows = await withWeaconTransaction(async (transaction) => {
    await transaction.execute(`UPDATE weacon_notify_form_interactions SET status = 'queued',
      next_attempt_at = CURRENT_TIMESTAMP(3), last_error = 'recovered expired dispatch lease'
      WHERE status = 'dispatching' AND updated_at < DATE_SUB(CURRENT_TIMESTAMP(3), INTERVAL 5 MINUTE)`);
    await transaction.execute(`UPDATE weacon_notify_form_interactions SET status = 'dispatch_unknown',
      next_attempt_at = CURRENT_TIMESTAMP(3), last_error = 'recovered expired reconciliation lease'
      WHERE status = 'checking_unknown' AND updated_at < DATE_SUB(CURRENT_TIMESTAMP(3), INTERVAL 5 MINUTE)`);
    await transaction.execute(`DELETE FROM weacon_notify_form_interactions
      WHERE expires_at <= CURRENT_TIMESTAMP(3) AND status IN ('pending','queued','dispatch_unknown','submitted')`);
    const claimed = await transaction.query<Row>(`SELECT ${columns} FROM weacon_notify_form_interactions
      WHERE status IN ('queued','dispatch_unknown') AND expires_at > CURRENT_TIMESTAMP(3)
        AND (next_attempt_at IS NULL OR next_attempt_at <= CURRENT_TIMESTAMP(3))
      ORDER BY updated_at LIMIT ${Math.max(1, Math.min(20, Math.trunc(limit)))} FOR UPDATE SKIP LOCKED`);
    for (const row of claimed) await transaction.execute(`UPDATE weacon_notify_form_interactions SET status = ?, attempt_count = attempt_count + 1 WHERE interaction_id = ?`, [row.status === 'dispatch_unknown' ? 'checking_unknown' : 'dispatching', row.interaction_id]);
    return claimed;
  });
  await Promise.all(rows.map((row) => row.status === 'dispatch_unknown' ? reconcileUnknown(row) : dispatchQueued(row)));
  return rows.length;
}

export async function processNotifyFormCardUpdates(
  botIds: number[],
  holderId: string,
  updateCard: (input: { botId: number; messageId: string }) => Promise<void>,
  announceDispatch: (input: { botId: number; groupId: string; operatorOpenId: string;
    conversationKind: 'new_chat' | 'resume_chat'; dispatchedChatId: string; idempotencyKey: string }) => Promise<void>,
  limit = 10,
): Promise<number> {
  const activeBotIds = [...new Set(botIds.filter((id) => Number.isSafeInteger(id) && id > 0))];
  if (activeBotIds.length === 0 || !holderId) return 0;
  const placeholders = activeBotIds.map(() => '?').join(',');
  const rows = await withWeaconTransaction(async (transaction) => {
    await transaction.execute(`UPDATE weacon_notify_form_interactions
      SET card_update_status = 'pending', card_update_next_attempt_at = CURRENT_TIMESTAMP(3),
          card_update_error = 'recovered expired card update lease'
      WHERE status = 'submitted' AND card_update_status = 'updating'
        AND updated_at < DATE_SUB(CURRENT_TIMESTAMP(3), INTERVAL 5 MINUTE)`);
    const claimed = await transaction.query<Row>(`SELECT interaction.* FROM weacon_notify_form_interactions interaction
      JOIN weacon_user_bot_connections connection ON connection.bot_id = interaction.bot_id
        AND connection.holder_id = ? AND connection.status = 'connected'
        AND connection.lease_expires_at > CURRENT_TIMESTAMP(3)
      WHERE interaction.bot_id IN (${placeholders})
        AND interaction.status = 'submitted' AND interaction.card_update_status = 'pending'
        AND (card_update_next_attempt_at IS NULL OR card_update_next_attempt_at <= CURRENT_TIMESTAMP(3))
      ORDER BY interaction.updated_at LIMIT ${Math.max(1, Math.min(20, Math.trunc(limit)))} FOR UPDATE SKIP LOCKED`,
    [holderId, ...activeBotIds]);
    for (const row of claimed) await transaction.execute(`UPDATE weacon_notify_form_interactions
      SET card_update_status = 'updating', card_update_attempt_count = card_update_attempt_count + 1
      WHERE interaction_id = ?`, [row.interaction_id]);
    return claimed;
  });
  await Promise.all(rows.map(async (row) => {
    try {
      await updateCard({ botId: row.bot_id, messageId: row.message_id });
      const dispatchedChatId = row.dispatched_chat_id || row.chat_id;
      const conversationKind: 'new_chat' | 'resume_chat' = dispatchedChatId !== row.chat_id ? 'new_chat' : 'resume_chat';
      await announceDispatch({ botId: row.bot_id, groupId: row.target_group_id,
        operatorOpenId: row.operator_open_id, conversationKind, dispatchedChatId,
        idempotencyKey: `notify-form-${row.interaction_id}` });
      const marked = await executeWeacon(`UPDATE weacon_notify_form_interactions
        SET card_update_status = 'done', card_update_next_attempt_at = NULL,
            card_update_error = NULL, card_updated_at = CURRENT_TIMESTAMP(3)
        WHERE interaction_id = ? AND card_update_status = 'updating'`, [row.interaction_id]);
      if (marked.affectedRows !== 1) throw new Error('notify form card update lease was lost');
    } catch (error) {
      await executeWeacon(`UPDATE weacon_notify_form_interactions
        SET card_update_status = 'pending',
            card_update_next_attempt_at = TIMESTAMPADD(SECOND, LEAST(60, POW(2, LEAST(card_update_attempt_count, 6))), CURRENT_TIMESTAMP(3)),
            card_update_error = ?
        WHERE interaction_id = ? AND card_update_status = 'updating'`,
      [(error instanceof Error ? error.message : String(error)).slice(0, 1024), row.interaction_id]);
    }
  }));
  return rows.length;
}
