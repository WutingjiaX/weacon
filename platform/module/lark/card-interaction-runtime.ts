import 'server-only';

import fs from 'node:fs';
import { analyticsEventId, deleteAnalyticsEventBestEffort, markAnalyticsEventSucceededBestEffort, recordAnalyticsBestEffort } from '../analytics/events';
import { dispatchAction, getAgentActionResult, getOwnedActionResult, type DispatchResult } from '../agents/registry';
import { prepareSubagentTurn, subagentFullAccess } from '../tasks/subagent-policy';
import { chatSettings } from '../tasks/app-server';
import { captureSubagentInjectionPause, dispatchUserTurn } from '../tasks/subagent-injection-control';
import { getInteractiveChatContext } from '../tasks/claude';
import { isAppServerProvider, isChatProvider, providerAction, questionInteractionAction } from '../tasks/providers';
import { getChatById, getTaskForChatOwner, touchChatUserMessage, type TaskChatRow } from '../tasks/registry';
import { dispatchLocalCardPrompt, reconcileLocalCardPrompt, localPromptRejectedCard } from './local-card-prompts';
import { hasChatTurnReceipt } from '../tasks/chat-status-lifecycle';
import { markResourcesUsed } from '../tasks/resources';
import { quotedText, type QuotedReply } from './quoted-reply';
import { checkReplyAccess, discardQuotedResources, InvalidReply, prepareQuotedResources } from './quoted-reply-resources';
import { buildSubmittedCard } from './cards';
import {
  beginQuotedDispatch,
  claimLarkCardInteractionWork,
  quotedReply,
  deleteExpiredLarkCardInteractions,
  failLarkCardInteraction,
  markLarkCardDispatchUnknown,
  markLarkCardInteractionDispatched,
  parseAnswersJson,
  parseCardJson,
  resetRejectedLarkCardInteraction,
  resolveLarkCardDispatchUnknown,
  retryLarkCardDispatch,
  retryLarkCardDispatchUnknown,
  retryLarkCardUpdate,
  submitLarkCardInteraction,
  type LarkCardInteraction,
} from './card-interactions';
import { sendReplyNotice, updateCardMessage } from './messages';
import { classifyCardDispatch } from './card-interaction-policy';

const RUNTIME_KEY = Symbol.for('weacon.lark-card-interaction-runtime');
type RuntimeGlobal = typeof globalThis & { [RUNTIME_KEY]?: NodeJS.Timeout };
const MAX_CONCURRENT = 10;
let activeInteractions = 0;
let tickRunning = false;
let lastCleanupAt = 0;

function runtimeActive(): boolean {
  const override = process.env.WEACON_LARK_CARD_WORKER_ENABLED?.trim();
  if (override === '1') return true;
  if (override === '0') return false;
  const releaseId = process.env.WEACON_RELEASE_ID?.trim();
  const stateFile = process.env.WEACON_PLATFORM_RUNTIME_STATE?.trim();
  if (releaseId && stateFile) {
    try {
      const state = JSON.parse(fs.readFileSync(stateFile, 'utf8')) as { live?: { id?: string } | null };
      return state.live?.id === releaseId;
    } catch {
      return false;
    }
  }
  return process.env.NODE_ENV !== 'production';
}

function dispatchOutcome(dispatch: DispatchResult) {
  return classifyCardDispatch({
    ok: dispatch.ok,
    status: dispatch.status,
    error: (dispatch.body as { error?: unknown } | null)?.error,
  });
}

function answerResult(body: unknown, actionType: string): { ok?: boolean; code?: string } | null {
  if (typeof body === 'string') {
    try { body = JSON.parse(body) as unknown; }
    catch { return null; }
  }
  const result = body as { type?: string; ok?: boolean; code?: string; result?: { answered?: boolean } } | null;
  if (result?.type !== actionType) return null;
  if (actionType === 'task-chat-send-antigravity' && result.ok === true && result.result?.answered !== true) return null;
  return result;
}

function matchesCardChat(row: LarkCardInteraction, chat: TaskChatRow | null): chat is TaskChatRow {
  return chat !== null && chat.task_id === row.task_id && chat.owner_sso_id === row.actor_sso_id && chat.provider === row.provider;
}

async function recordFailure(row: LarkCardInteraction, code: string): Promise<void> {
  if (row.interaction_type === 'prompt' && row.submission_action_id) {
    await deleteAnalyticsEventBestEffort(analyticsEventId('prompt_submitted', row.submission_action_id));
  }
  await recordAnalyticsBestEffort({
    eventId: analyticsEventId('bot_answer_failed', `${row.submission_action_id || row.message_id}:${code}`),
    eventName: 'bot_answer_failed', eventSource: 'server', actorSsoId: row.actor_sso_id,
    entityType: 'chat', entityId: row.chat_id, correlationId: row.push_id, result: 'failure', errorCode: code,
    properties: { channel: 'lark', provider: row.provider, question_count: row.question_count,
      interaction_type: row.interaction_type },
  });
}

async function failInteraction(row: LarkCardInteraction, code: string): Promise<void> {
  if (!await failLarkCardInteraction(row, code)) return;
  if (quotedReply(row)) await notifyReply(row, '无法继续此会话，请打开 Weacon 检查当前状态。', 'failed');
  await recordFailure(row, code);
}

async function recordSuccess(row: LarkCardInteraction): Promise<void> {
  const answers = parseAnswersJson(row.answers_json);
  await recordAnalyticsBestEffort({
    eventId: analyticsEventId('bot_answer_submitted', row.submission_action_id || row.message_id),
    eventName: 'bot_answer_submitted', eventSource: 'server', actorSsoId: row.actor_sso_id,
    entityType: 'chat', entityId: row.chat_id, correlationId: row.push_id, result: 'success',
    properties: { channel: 'lark', provider: row.provider, question_count: row.question_count,
      has_multi_select: row.interaction_type === 'answer' && Object.values(answers).some(Array.isArray), interaction_type: row.interaction_type },
  });
}

async function dispatchPrompt(
  row: LarkCardInteraction,
  prompt: string,
  context: Awaited<ReturnType<typeof getInteractiveChatContext>>,
  quote?: QuotedReply | null,
): Promise<DispatchResult> {
  const { task } = context;
  let { chat } = context;
  if (chat.chat_kind === 'local-chat') {
    if (quote?.parts.some(part => part.attachments.length)) {
      throw new InvalidReply('本轮未发送。本地终端对话仅支持普通文字，请移除附件后重新回复。');
    }
    return dispatchLocalCardPrompt(row, prompt, quote ? () => beginQuotedDispatch(row) : undefined);
  }
  if (!chat.session_id || !row.submission_action_id) {
    return { ok: false, status: 409, body: { error: 'chat_session_unavailable' }, actionId: row.submission_action_id ?? '' };
  }
  const actionId = row.submission_action_id;
  const eventId = analyticsEventId('prompt_submitted', actionId);
  let settings = chatSettings(chat.settings_json);
  const observedPauseId = captureSubagentInjectionPause(chat.chat_id, settings.subagentInjectionPauseId ?? null);
  let resources: Awaited<ReturnType<typeof prepareQuotedResources>> = [];
  if (quote) {
    await checkReplyAccess(row, chat, task);
    resources = await prepareQuotedResources(row, quote);
    if (resources.length) {
      const current = await getInteractiveChatContext(row.actor_sso_id, row.chat_id);
      if (!matchesCardChat(row, current.chat) || current.chat.session_id !== chat.session_id
        || current.task.agent_id !== task.agent_id || current.chat.chat_kind !== chat.chat_kind) {
        throw new InvalidReply('本轮未发送。会话已发生变化，请打开 Weacon 检查。');
      }
      await checkReplyAccess(row, current.chat, current.task);
      chat = current.chat;
      settings = chatSettings(chat.settings_json);
    }
  }
  if (quote && chat.chat_kind === 'feature-chat' && settings.featureInitialization?.status !== 'ready') {
    throw new InvalidReply('本轮未发送。请等需求对话初始化完成后再回复。');
  }
  const subagentEnabled = await prepareSubagentTurn(chat);
  await recordAnalyticsBestEffort({
    eventId, eventName: 'prompt_submitted', eventSource: 'server', actorSsoId: row.actor_sso_id,
    entityType: 'chat', entityId: row.chat_id, correlationId: actionId,
    properties: { chat_id: row.chat_id, provider: row.provider, is_first_turn: false,
      attachment_count: resources.length, trigger: 'user', origin: 'lark_card' },
  });
  const dispatch = await dispatchUserTurn(chat.chat_id, async () => {
    if (quote) await beginQuotedDispatch(row);
    const target = { taskId: task.task_id, chatId: chat.chat_id, sessionId: chat.session_id };
    return dispatchAction(task.agent_id, {
      type: providerAction(chat.provider),
      payload: { operation: isAppServerProvider(chat.provider) ? 'turn' : undefined, ...target,
        text: prompt, resume: true, cwdRepo: settings.cwdRepo, cwdPath: settings.cwdPath ?? '.',
        ...(quote ? { resources, messageId: actionId, clientUserMessageId: actionId } : {}),
        settings, fullAccess: subagentFullAccess(chat), subagentEnabled },
    }, { timeoutMs: 120_000, actionId, persist: true,
      ...(quote ? { persistedRequestPayload: { ...target, resources } } : {}) });
  }, observedPauseId, actionId);
  // A gateway response without a matching Agent result cannot prove acceptance or rejection.
  if (quote && !dispatch.notDispatched && answerResult(dispatch.body, providerAction(chat.provider))?.ok !== dispatch.ok) {
    return { ...dispatch, ok: false, status: 504 };
  }
  if (dispatch.ok) {
    await Promise.all([markAnalyticsEventSucceededBestEffort(eventId), touchChatUserMessage(chat.chat_id)]);
  } else if (dispatchOutcome(dispatch) !== 'unknown') {
    await deleteAnalyticsEventBestEffort(eventId);
  }
  return dispatch;
}

async function patchSubmittedCard(row: LarkCardInteraction): Promise<void> {
  const saved = parseAnswersJson(row.answers_json);
  const answers = row.interaction_type === 'prompt' ? { prompt: String(saved.prompt ?? '') } : saved;
  const quote = quotedReply(row);
  const refs = quote?.parts.flatMap(part => part.attachments) ?? [];
  const counts = quote ? { images: refs.filter(ref => ref.type === 'image').length,
    files: refs.filter(ref => ref.type === 'file').length } : undefined;
  try {
    if (quote) await markResourcesUsed(quote.resourceIds);
    if (quote && (Number(row.update_expired) || row.attempt_count >= 5)) {
      const reason = Number(row.update_expired) ? '原卡片超过飞书的更新期限' : '暂时无法更新原卡片';
      // The next completion card uses the unprefixed submission ID as its Feishu send UUID.
      await sendReplyNotice(row.operator_open_id, `已回复。${reason}，请在 Weacon 查看会话。`, `replied-${row.submission_action_id}`);
    } else {
      await updateCardMessage(row.message_id, buildSubmittedCard(parseCardJson(row.card_json), answers, counts));
    }
    await submitLarkCardInteraction(row.message_id);
  } catch (error) {
    await retryLarkCardUpdate(row.message_id, quote ? 'quote_card_update_failed' : error instanceof Error ? error.message : String(error));
  }
}

async function notifyReply(row: LarkCardInteraction, text: string, prefix: string): Promise<void> {
  await sendReplyNotice(row.operator_open_id, text, `${prefix}-${row.submission_action_id}`)
    .catch(() => console.warn('[weacon-lark] reply notice failed'));
}

async function deferDispatch(row: LarkCardInteraction, quote: QuotedReply | null): Promise<void> {
  const changed = await markLarkCardDispatchUnknown(row, 'agent_dispatch_outcome_unknown');
  if (changed && quote) await notifyReply(row, '正在确认回复是否送达，请勿重复发送。', 'checking');
}

async function rejectQuote(row: LarkCardInteraction, quote: QuotedReply, message: string): Promise<void> {
  if (!await resetRejectedLarkCardInteraction(row, 'quote_rejected')) return;
  await Promise.all([
    notifyReply(row, message, 'rejected'),
    discardQuotedResources(row, quote),
    recordFailure(row, 'quote_rejected'),
  ]);
}

async function dispatchInteraction(row: LarkCardInteraction): Promise<void> {
  const quote = quotedReply(row);
  try {
    if (row.status === 'quote_sending' && (!quote || !row.submission_action_id)) {
      await failInteraction(row, 'interaction_payload_invalid');
      return;
    }
    if (quote?.error) throw new InvalidReply(quote.error);
    const context = await getInteractiveChatContext(row.actor_sso_id, row.chat_id);
    if (!matchesCardChat(row, context.chat) || !isChatProvider(row.provider)) {
      await failInteraction(row, 'interaction_context_invalid');
      return;
    }
    const answers = parseAnswersJson(row.answers_json);
    let dispatch: DispatchResult;
    if (row.interaction_type === 'prompt') {
      if (row.provider === 'antigravity' && context.chat.chat_kind !== 'local-chat') {
        await failInteraction(row, 'interaction_context_invalid');
        return;
      }
      dispatch = await dispatchPrompt(row, quote ? quotedText(quote) : String(answers.prompt ?? ''), context, quote);
    } else {
      const type = questionInteractionAction(row.provider);
      if (!type || !row.request_id || !row.submission_action_id) {
        await failInteraction(row, 'interaction_payload_invalid');
        return;
      }
      const payload = { operation: 'answer-interaction', taskId: row.task_id, chatId: row.chat_id,
        sessionId: context.chat.session_id, requestId: row.request_id };
      dispatch = await dispatchAction(context.task.agent_id, {
        type, payload: { ...payload, answers },
      }, { actionId: row.submission_action_id, persist: true, persistedRequestPayload: payload });
      const result = answerResult(dispatch.body, type);
      if (!dispatch.ok && dispatch.status === 400 && result?.ok === false && result.code === 'INTERACTION_EXPIRED') {
        await failInteraction(row, 'interaction_expired');
        return;
      }
      if (!dispatch.notDispatched && result?.ok !== dispatch.ok) {
        await markLarkCardDispatchUnknown(row, 'agent_answer_result_unconfirmed');
        return;
      }
    }
    const outcome = dispatchOutcome(dispatch);
    if (outcome === 'accepted') {
      if (!await markLarkCardInteractionDispatched(row)) return;
      await recordSuccess(row);
      const cardRow = { ...row, status: 'card_updating' as const, attempt_count: 0 };
      await patchSubmittedCard(cardRow);
      return;
    }
    if (outcome === 'unknown') {
      await deferDispatch(row, quote);
      return;
    }
    if (quote) {
      await rejectQuote(row, quote, context.chat.chat_kind === 'local-chat'
        ? '本轮未发送。请确认原终端仍在运行，使用普通文字重新回复。'
        : 'Agent 未接收本轮回复，请检查会话和开发机状态后重新回复。');
      return;
    }
    if (context.chat.chat_kind === 'local-chat') {
      await updateCardMessage(row.message_id, localPromptRejectedCard(parseCardJson(row.card_json)));
    }
    await resetRejectedLarkCardInteraction(row, 'agent_rejected_input');
    await recordFailure(row, 'agent_rejected_input');
  } catch (error) {
    if (quote) {
      if (row.status === 'quote_inflight') {
        await deferDispatch(row, quote);
      } else if (error instanceof InvalidReply || row.attempt_count >= 3) {
        await rejectQuote(row, quote, error instanceof InvalidReply ? error.message
          : '本轮未发送。请检查会话和附件能否读取（单个附件不超过 10 MB），然后重新回复。');
      } else {
        await retryLarkCardDispatch(row, 'quote_preparation_failed');
      }
      return;
    }
    const code = error instanceof Error ? error.message.slice(0, 128) : 'dispatch_setup_failed';
    if (row.attempt_count >= 5) {
      await failInteraction(row, code);
    } else {
      await retryLarkCardDispatch(row, code);
    }
  }
}

async function reconcileUnknownDispatch(row: LarkCardInteraction): Promise<void> {
  if (!row.submission_action_id) {
    await failInteraction(row, 'missing_submission_action_id');
    return;
  }
  try {
    const quote = quotedReply(row);
    const chat = await getChatById(row.chat_id);
    if (row.interaction_type === 'prompt' && (chat?.chat_kind === 'local-chat' || parseAnswersJson(row.answers_json).__localRunId)) {
      if (!matchesCardChat(row, chat) || chat.chat_kind !== 'local-chat') {
        await failInteraction(row, 'interaction_context_invalid');
        return;
      }
      const dispatch = await reconcileLocalCardPrompt(row);
      if (!dispatch.ok) {
        if (dispatchOutcome(dispatch) === 'unknown') await retryLarkCardDispatchUnknown(row.message_id);
        else if (quote) await rejectQuote(row, quote, '本轮未发送，请回到原终端检查后重新回复。');
        else await failInteraction(row, 'local_prompt_rejected');
        return;
      }
      if (!await resolveLarkCardDispatchUnknown(row)) return;
      await recordSuccess(row);
      await patchSubmittedCard({ ...row, status: 'card_updating', attempt_count: 0 });
      return;
    }
    if (row.interaction_type === 'answer') {
      const type = questionInteractionAction(row.provider);
      const task = matchesCardChat(row, chat) && chat.chat_kind !== 'local-chat'
        ? await getTaskForChatOwner(row.actor_sso_id, row.task_id)
        : null;
      if (!task || !type) {
        await failInteraction(row, 'interaction_context_invalid');
        return;
      }
      const action = await getAgentActionResult(task.agent_id, row.submission_action_id);
      // Reverse SSE currently records wait timeouts as failed before a late Agent result can arrive.
      if (!action || action.status === 'dispatching' || action.status === 'unknown' || action.responseStatus === 504) {
        await retryLarkCardDispatchUnknown(row.message_id);
        return;
      }
      if (action.actionType !== type) {
        await failInteraction(row, 'interaction_context_invalid');
        return;
      }
      const result = answerResult(action.result, type);
      if (action.status === 'failed' || action.status === 'error') {
        if (result?.ok !== false) {
          await retryLarkCardDispatchUnknown(row.message_id);
          return;
        }
        const expired = action.responseStatus === 400 && result.code === 'INTERACTION_EXPIRED';
        await failInteraction(row, expired ? 'interaction_expired' : 'agent_dispatch_failed_after_unknown');
        return;
      }
      if (result?.ok !== true) {
        await retryLarkCardDispatchUnknown(row.message_id);
        return;
      }
    } else if (quote) {
      const task = matchesCardChat(row, chat) && isChatProvider(row.provider)
        ? await getTaskForChatOwner(row.actor_sso_id, row.task_id) : null;
      if (!task || !chat) {
        await failInteraction(row, 'interaction_context_invalid');
        return;
      }
      if (!hasChatTurnReceipt(chat.settings_json, chat.chat_id, row.submission_action_id)) {
        const action = await getAgentActionResult(task.agent_id, row.submission_action_id);
        const type = providerAction(chat.provider);
        const result = action?.actionType === type ? answerResult(action.result, type) : null;
        if (action?.status === 'failed' && action.responseStatus !== 504 && result?.ok === false) {
          await rejectQuote(row, quote, 'Agent 未接收本轮回复，请检查会话后重新回复。');
          return;
        }
        if (result?.ok !== true || action?.status !== 'accepted') {
          await retryLarkCardDispatchUnknown(row.message_id);
          return;
        }
      }
    } else {
      const action = await getOwnedActionResult(row.actor_sso_id, row.submission_action_id);
      if (!action || action.status === 'dispatching' || action.status === 'unknown') {
        await retryLarkCardDispatchUnknown(row.message_id);
        return;
      }
      if (action.status === 'failed' || action.status === 'error') {
        await failInteraction(row, 'agent_dispatch_failed_after_unknown');
        return;
      }
    }
    if (!await resolveLarkCardDispatchUnknown(row)) return;
    if (row.interaction_type === 'prompt' && row.submission_action_id) {
      await Promise.all([
        markAnalyticsEventSucceededBestEffort(analyticsEventId('prompt_submitted', row.submission_action_id)),
        touchChatUserMessage(row.chat_id),
      ]);
    }
    await recordSuccess(row);
    await patchSubmittedCard({ ...row, status: 'card_updating', attempt_count: 0 });
  } catch {
    await retryLarkCardDispatchUnknown(row.message_id);
  }
}

async function processInteraction(row: LarkCardInteraction): Promise<void> {
  if (row.status === 'card_updating') await patchSubmittedCard(row);
  else if (row.status === 'checking_unknown') await reconcileUnknownDispatch(row);
  else await dispatchInteraction(row);
}

async function tick(): Promise<void> {
  if (tickRunning || !runtimeActive()) return;
  tickRunning = true;
  try {
    if (Date.now() - lastCleanupAt >= 60 * 60_000) {
      await deleteExpiredLarkCardInteractions();
      lastCleanupAt = Date.now();
    }
    // One slow attachment should not block all subsequent answer cards.
    if (activeInteractions >= MAX_CONCURRENT) return;
    const rows = await claimLarkCardInteractionWork(MAX_CONCURRENT - activeInteractions);
    for (const row of rows) {
      activeInteractions++;
      void processInteraction(row)
        .catch(() => console.warn('[weacon-lark-card-worker] interaction deferred to lease recovery'))
        .finally(() => { activeInteractions--; });
    }
  } finally {
    tickRunning = false;
  }
}

export function startLarkCardInteractionRuntime(): void {
  const state = globalThis as RuntimeGlobal;
  if (state[RUNTIME_KEY]) return;
  void tick().catch((error: unknown) => console.error('[weacon-lark-card-worker] tick failed:', error));
  const timer = setInterval(() => {
    void tick().catch((error: unknown) => console.error('[weacon-lark-card-worker] tick failed:', error));
  }, 1_000);
  timer.unref();
  state[RUNTIME_KEY] = timer;
  console.info('[weacon-lark-card-worker] runtime started');
}
