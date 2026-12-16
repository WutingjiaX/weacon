import { NextResponse } from 'next/server';
import { createHash } from 'node:crypto';
import { isAgentNotificationExpired, recordCallback } from '@/module/agents/registry';
import { notifyAgentOwnerByBot } from '@/module/bot/agent-notifier';
import { parseNotifyUiForChannel } from '@/module/bot/notify-ui';
import { notifyAskUserQuestion } from '@/module/bot/chat-attention-notifier';
import { createChatAttentionNotification } from '@/module/notifications/registry';
import {
  notifyChatTurnFailed,
  notifyClaudeTurnComplete,
  notifyCodexTurnComplete,
  notifyPiTurnComplete,
  notifyDshTurnComplete, notifyAntigravityTurnComplete,
  notifyTraexTurnComplete,
} from '@/module/bot/chat-notifier';
import { enqueueSubagentResumeNotification } from '@/module/bot/subagent-notification-outbox';
import { notifyScheduledTaskTriggered } from '@/module/bot/scheduled-task-notifier';
import { publishChatEvent } from '@/module/tasks/bus';
import { updateChatStatusFromCallback } from '@/module/tasks/chat-status-lifecycle';
import { applyDshModeCallback } from '@/module/tasks/native-chat-mode';
import { acceptChatSteeringCallback } from '@/module/tasks/chat-steering';
import {
  chatCallbackPolicy,
  isDuplicateChatCallback,
  observeChatCallback,
  rememberChatCallback,
  waitForFinalChatAnswer,
} from '@/module/tasks/chat-callback-runtime';
import {
  appendTaskRepo,
  clearMissingChatSession,
  confirmChatSession,
  getChatById,
  updateTraexChatCollaborationMode,
  updateChatSession,
  taskCreateActionIsCurrent,
  deleteTaskByAgent,
  markTaskDeleteFailedByAgent,
} from '@/module/tasks/registry';
import { rememberSubagentPermission } from '@/module/tasks/subagent-policy';
import { settleSubagentCallback } from '@/module/tasks/subagent-callback';
import { drainMainChat } from '@/module/tasks/subagent-inject';
import { acknowledgeSubagentInjectionResume } from '@/module/tasks/subagent-injection-control';
import {
  drainChatMessageQueue,
  enqueueClaudeAutoContinue,
  settleChatMessage,
} from '@/module/tasks/chat-message-queue';
import type { ChatProvider } from '@/module/tasks/providers';
import { analyticsEventId, findPromptContext, recordAnalyticsBestEffort } from '@/module/analytics/events';
import { settleScheduledRunByActionId } from '@/module/scheduled-tasks/registry';
import { terminalNativeSessionMutation } from '@/module/tasks/session-consistency.mjs';
import { settleCodexApiAction } from '@/module/codex-api/dispatch';
import { beginBotTurnInteraction, isUserBotAction, settleBotTurn, updateBotTurnProgress } from '@/module/user-bot-gateway/store';
import { refreshStartedTurnControl } from '@/module/user-bot-gateway/turn-controls';
import { updateGroupWorktreeSetupCard } from '@/module/user-bot-gateway/worktree-setup-card';
import { applyGroupSetupLifecycle } from '@/module/user-bot-gateway/group-initialization-store';
import { shouldPersistChatCallback } from '@/app/lib/appServerHistory.mjs';
import { agentErrorText, normalizeAgentError } from '@/module/agent-errors.mjs';
import {
  isClaudeAutoContinueFailure,
  isInteractiveClaudeAutoContinueSource,
} from '@/app/lib/claudeAutoContinue.mjs';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

function supportsNativeChatHistory(version: string | undefined): boolean {
  const match = version?.match(/^(\d+)\.(\d+)\.(\d+)/);
  if (!match) return false;
  const current = match.slice(1).map(Number);
  const minimum = [0, 0, 31];
  for (let index = 0; index < minimum.length; index += 1) {
    if (current[index] !== minimum[index]) return current[index] > minimum[index];
  }
  return true;
}

function scheduleAgentTaskDispatch(taskId: string) {
  // Task lifecycle writes stay authoritative. The worker can recover a missed wake from those rows.
  void import('@/module/tasks/agent-task-dispatch').then(({ wakeAgentTaskDispatchForTask }) => wakeAgentTaskDispatchForTask(taskId))
    .catch((error: unknown) => console.warn('[weacon-agent-task-dispatch] callback wake failed', taskId,
      error instanceof Error ? error.name : 'unknown'));
}

// POST /api/callback — receive an async callback from any weacon-agent instance.
// Body: { agentId?, version?, actionId?, actionType?, type, payload?, notify? }
// `type` is the stage (started|progress|done|failed). Ordinary action callbacks
// update one lifecycle row; their detailed timeline stays in DevBox JSONL.
// notify forces a bell notification even for a non-terminal stage.
export async function POST(req: Request) {
  try {
    const body = (await req.json()) as {
      eventId?: string;
      createdAt?: string;
      agentId?: string;
      version?: string;
      actionId?: string;
      actionType?: string;
      type?: string;
      payload?: unknown;
      notify?: boolean;
    };
    const auth = req.headers.get('authorization');
    if (!auth?.startsWith('Bearer ') || !body.agentId || typeof body.agentId !== 'string') {
      return NextResponse.json({ ok: false }, { status: 401 });
    }
    const gateway = process.env.WEACON_AGENT_WS_GATEWAY_SECRET?.trim();
    if (!gateway || auth !== 'Bearer ' + gateway) {
      const { getBoundAuthForAgent } = await import('@/module/devbox/keys');
      const expected = await getBoundAuthForAgent(body.agentId);
      if (!expected || auth !== 'Bearer ' + expected) return NextResponse.json({ ok: false }, { status: 401 });
    }
    if (!body.type) {
      return NextResponse.json({ ok: false, error: 'missing callback "type"' }, { status: 400 });
    }
    if (body.eventId && !/^[0-9a-f-]{36}$/i.test(body.eventId)) {
      return NextResponse.json({ ok: false, error: 'invalid callback "eventId"' }, { status: 400 });
    }
    if (await (await import('@/module/local-chats/callback-policy')).isLocalManagedCallback(body.actionType, body.payload)) {
      return NextResponse.json({ ok: false, code: 'LOCAL_CHAT_READ_ONLY',
        error: '本地对话仅接受已鉴权的原生会话同步，不能消费托管执行回调' }, { status: 409 });
    }
    if (body.actionType === 'agent-notify') {
      const payload = (body.payload ?? {}) as Record<string, unknown>;
      if (Object.hasOwn(payload, 'targetUsersEmail')) {
        return NextResponse.json({ ok: false, code: 'AUTHENTICATED_NOTIFY_REQUIRED', error: '指定收件人通知必须使用鉴权通知入口' }, { status: 400 });
      }
      try {
        const ui = parseNotifyUiForChannel(payload.ui, payload.channel);
        if (ui) body.payload = { ...payload, ui };
      } catch (error) {
        return NextResponse.json({ ok: false, error: error instanceof Error ? error.message : 'invalid notification UI' }, { status: 400 });
      }
    }
    const isChatAction = body.actionType === 'task-chat-send'
      || body.actionType === 'task-chat-send-codex'
      || body.actionType === 'task-chat-send-traex'
      || body.actionType === 'task-chat-send-pi'
      || body.actionType === 'task-chat-send-dsh' || body.actionType === 'task-chat-send-antigravity';
    let persistLegacyChat = isChatAction && !supportsNativeChatHistory(body.version);
    if (isChatAction) {
      const callbackPayload = (body.payload ?? {}) as Record<string, unknown>;
      const policy = await chatCallbackPolicy(typeof callbackPayload.chatId === 'string' ? callbackPayload.chatId : '');
      if (!policy.accept) return NextResponse.json({ ok: true, ignored: 'retired-chat' });
      const isTemporaryChat = policy.temporary;
      if (isTemporaryChat) persistLegacyChat = false;
      if (!persistLegacyChat && isDuplicateChatCallback(body.eventId)) {
        return NextResponse.json({ ok: true, duplicate: true });
      }
      const recorded = !isTemporaryChat && shouldPersistChatCallback(persistLegacyChat, body.type)
        ? await recordCallback({
            eventId: body.eventId,
            agentId: body.agentId,
            version: body.version,
            actionId: body.actionId,
            actionType: body.actionType,
            type: body.type,
            payload: body.payload,
            notify: body.notify,
          })
        : null;
      const provider: ChatProvider = body.actionType === 'task-chat-send-antigravity' ? 'antigravity' : body.actionType === 'task-chat-send-dsh' ? 'dsh' : body.actionType === 'task-chat-send-codex'
        ? 'codex'
        : body.actionType === 'task-chat-send-traex'
          ? 'traex'
          : body.actionType === 'task-chat-send-pi'
            ? 'pi'
          : 'claude-code';
      const p = (body.payload ?? {}) as Record<string, unknown>;
      if (['started', 'message-accepted', 'chat-done', 'chat-failed'].includes(body.type)) {
        await (await import('@/module/tasks/chat-operation-requests')).acceptChatOperationCallback({
          agentId: body.agentId, actionId: body.actionId, actionType: body.actionType, stage: body.type, payload: p,
        });
      }
      if (provider === 'codex' && ['chat-done', 'chat-failed'].includes(body.type)) await settleCodexApiAction(body.actionId, body.type);
      const normalizedFailure = body.type === 'chat-failed'
        ? normalizeAgentError(body.payload, {
            provider,
            providerLabel: provider === 'antigravity' ? 'Antigravity' : provider === 'dsh' ? 'DeepSeek Harness' : provider === 'codex' ? 'Codex' : provider === 'traex' ? 'TraeX' : provider === 'pi' ? 'Pi' : 'Claude Code',
            actionId: body.actionId,
            interrupted: p.interrupted === true,
          })
        : null;
      const failureText = normalizedFailure ? agentErrorText(normalizedFailure) : undefined;
      const chatId = typeof p.chatId === 'string' ? p.chatId : '';
      const progressEvent = p.event && typeof p.event === 'object'
        ? p.event as Record<string, unknown>
        : null;
      const progressParams = progressEvent?.params && typeof progressEvent.params === 'object'
        ? progressEvent.params as Record<string, unknown>
        : {};
      const progressSeq = typeof p.seq === 'number' && Number.isSafeInteger(p.seq) ? p.seq : -1;
      if (body.type === 'message-accepted') {
        await acceptChatSteeringCallback(body.agentId, p);
        publishChatEvent({ chatId, actionId: body.actionId, eventId: body.eventId,
          createdAt: body.createdAt, stage: 'message-accepted', payload: p });
        if (!persistLegacyChat) rememberChatCallback(body.eventId);
        return NextResponse.json({ ok: true, persistence: 'native-session' });
      }
      observeChatCallback(body.actionId, provider, body.type, body.payload);
      if (chatId) {
        // Persist before publishing completion or draining the next queued turn.
        // Failures return non-2xx so the Agent's durable outbox retries the update.
        if (!isTemporaryChat) await updateChatStatusFromCallback({
          agentId: body.agentId, actionId: body.actionId, createdAt: body.createdAt,
          provider, stage: body.type, payload: p,
        });
        if (!isTemporaryChat && (p.operation === undefined || p.operation === 'turn')
          && ['started', 'chat-done', 'chat-failed'].includes(body.type)) {
          await acknowledgeSubagentInjectionResume({
            chatId, taskId: p.taskId, agentId: body.agentId, provider, actionId: body.actionId,
          });
        }
        if (
          provider === 'traex'
          && body.type === 'collaboration-mode-changed'
          && (p.mode === 'default' || p.mode === 'plan')
        ) {
          await updateTraexChatCollaborationMode(chatId, p.mode);
        }
        if (provider === 'dsh' && (body.type === 'collaboration-mode-changed'
          || (['chat-done', 'chat-failed'].includes(body.type) && p.nativeMode !== undefined))) {
          const mode = body.type === 'collaboration-mode-changed' ? p.mode : p.nativeMode;
          const applied = await applyDshModeCallback({ agentId: body.agentId, actionId: body.actionId,
            chatId, taskId: p.taskId, sessionId: p.sessionId, mode, revision: p.modeRevision, seq: p.modeSeq });
          if (body.type === 'collaboration-mode-changed' && !applied) {
            if (!persistLegacyChat) rememberChatCallback(body.eventId);
            return NextResponse.json({ ok: true, ignored: true, reason: 'stale-native-mode' });
          }
          if (body.type !== 'collaboration-mode-changed' && applied) {
            publishChatEvent({ chatId, actionId: body.actionId, createdAt: body.createdAt,
              stage: 'collaboration-mode-changed', payload: { mode } });
          }
        }
        if (!isTemporaryChat && body.actionId) await notifyScheduledTaskTriggered(body.actionId);
        // A caller-minted Claude id is persisted when the asynchronous first
        // turn is accepted. If that turn is stopped before Claude creates its
        // JSONL, the id must not be used with --resume on the next send. The
        // agent reports the filesystem fact at the terminal boundary; compare
        // against the current id so a delayed callback cannot clear a newer one.
        if (!isTemporaryChat && body.type === 'started' && body.actionId) await refreshStartedTurnControl(body.actionId);
        if (!isTemporaryChat && body.type === 'started' && typeof p.subagentFullAccess === 'boolean') await rememberSubagentPermission(chatId, p.subagentFullAccess, body.createdAt);
        if (!isTemporaryChat && body.type === 'started' && body.actionId?.startsWith('subagent-resume-')) {
          await settleSubagentCallback(chatId, body.actionId, body.type, p);
          await enqueueSubagentResumeNotification(chatId, body.actionId);
        }
        if ((provider === 'claude-code' || provider === 'dsh') && typeof p.sessionId === 'string' && p.sessionId) {
          const sessionMutation = terminalNativeSessionMutation(body.type, p.sessionExists);
          if (sessionMutation === 'clear') await clearMissingChatSession(chatId, p.sessionId);
          else if (sessionMutation === 'confirm') await confirmChatSession(chatId, p.sessionId);
        }
        if (
          provider === 'claude-code'
          && body.type === 'chat-attention'
          && p.attentionType === 'ask-user-question'
        ) {
          // Older agents emitted this from the unvalidated assistant tool_use
          // and then emitted interaction-request after Claude accepted it.
          // Ignore it to avoid both malformed notifications and duplicate cards.
          if (!persistLegacyChat) rememberChatCallback(body.eventId);
          return NextResponse.json({
            ok: true,
            ignored: true,
            reason: 'unvalidated-ask-user-question',
            persistence: persistLegacyChat ? 'legacy-callback' : 'native-session',
          });
        }
        if (isTemporaryChat && body.type === 'interaction-request') {
          publishChatEvent({ chatId, actionId: body.actionId, eventId: body.eventId, createdAt: body.createdAt, stage: body.type, payload: p });
          rememberChatCallback(body.eventId);
          return NextResponse.json({ ok: true, persistence: 'native-session' });
        }
        if (body.type === 'interaction-request' && body.actionId) {
          if (provider === 'dsh') {
            publishChatEvent({ chatId, actionId: body.actionId, eventId: body.eventId, createdAt: body.createdAt, stage: body.type, payload: p });
            const pending = p.interaction as { kind?: string; questions?: Array<{detail?: string}> } | undefined;
            // Approval and plan detail remain web-only; never send a blind approval form.
            if (pending?.kind === 'approval' || pending?.questions?.some(question => question.detail)) {
              if (!persistLegacyChat) rememberChatCallback(body.eventId);
              return NextResponse.json({ ok: true, persistence: 'native-session' });
            }
          }
          const interaction = p.interaction && typeof p.interaction === 'object'
            ? p.interaction as Record<string, unknown>
            : {};
          const questions = (Array.isArray(interaction.questions) ? interaction.questions : []).map((raw) => {
            const question = raw && typeof raw === 'object' ? raw as Record<string, unknown> : {};
            return {
              answerKey: typeof question.answerKey === 'string'
                ? question.answerKey
                : typeof question.id === 'string'
                  ? question.id
                  : typeof question.question === 'string'
                    ? question.question
                    : '',
              header: typeof question.header === 'string' ? question.header : undefined,
              question: typeof question.question === 'string' ? question.question : undefined,
              options: (Array.isArray(question.options) ? question.options : []).map((rawOption) => {
                const option = rawOption && typeof rawOption === 'object' ? rawOption as Record<string, unknown> : {};
                return {
                  label: typeof option.label === 'string' ? option.label : undefined,
                  description: typeof option.description === 'string' ? option.description : undefined,
                };
              }),
              multiSelect: question.multiSelect === true,
              allowCustom: question.allowCustom !== false,
              ...(provider === 'antigravity' && typeof question.required === 'boolean' ? { required: question.required } : {}),
            };
          });
          const toolUseId = typeof interaction.toolUseId === 'string' ? interaction.toolUseId : '';
          const requestId = typeof interaction.requestId === 'string' ? interaction.requestId : '';
          const interactionKey = createHash('sha256')
            .update(JSON.stringify(provider === 'antigravity'
              ? { type: 'ask-user-question', requestId }
              : { type: 'ask-user-question', questions }))
            .digest('hex')
            .slice(0, 32);
          const userBotTurn = provider !== 'antigravity' && await beginBotTurnInteraction({
            actionId: body.actionId,
            requestId,
            interactionKey,
            questions: questions.filter((question) => question.answerKey),
          });
          if (!userBotTurn) {
            await createChatAttentionNotification({
              chatId,
              actionId: body.actionId,
              provider,
              toolUseId,
              interactionKey,
              questions: questions.flatMap((question) => question.question ? [question.question] : []),
            });
            const cardQuestions = questions.filter((question) => question.answerKey);
            if (provider !== 'antigravity' || requestId && questions.length > 0 && cardQuestions.length === questions.length
              && questions.every((question) => typeof question.required === 'boolean')) {
              await notifyAskUserQuestion({
                chatId,
                actionId: body.actionId,
                toolUseIds: toolUseId ? [toolUseId] : [],
                interactionKey,
                requestId,
                questions: cardQuestions.map((question) => ({ ...question, required: question.required !== false })),
              });
            }
          }
          if (provider !== 'claude-code') {
            if (!persistLegacyChat) rememberChatCallback(body.eventId);
            return NextResponse.json({ ok: true, persistence: persistLegacyChat ? 'legacy-callback' : 'native-session' });
          }
        }
        if (provider !== 'claude-code') {
          const event = (p.event ?? {}) as Record<string, unknown>;
          const sessionId =
            typeof p.sessionId === 'string'
              ? p.sessionId
              : event.type === 'thread.started' && typeof event.thread_id === 'string'
                ? event.thread_id
                : '';
          if (sessionId) {
            try {
              await updateChatSession(chatId, sessionId);
            } catch (err) {
              console.warn(`[weacon] ${provider} session update failed:`, err instanceof Error ? err.message : err);
            }
          }
        }
        if (!isTemporaryChat && provider === 'traex' && body.actionId && body.type === 'progress') {
          if (progressEvent?.method === 'queue/status') {
            const state = String(progressParams.state ?? '');
            if (state === 'queued' || state === 'waiting') {
              await updateBotTurnProgress({
                actionId: body.actionId,
                state: 'queued',
                seq: progressSeq,
                position: typeof progressParams.position === 'number' ? progressParams.position : null,
                message: typeof progressParams.message === 'string' ? progressParams.message : null,
                elapsedSeconds: typeof progressParams.elapsedSeconds === 'number' ? progressParams.elapsedSeconds : 0,
              });
            } else if (state === 'ready') {
              await updateBotTurnProgress({ actionId: body.actionId, state: 'processing', seq: progressSeq });
            }
          } else if (progressEvent?.method === 'turn/started') {
            await updateBotTurnProgress({ actionId: body.actionId, state: 'processing', seq: progressSeq });
          }
        }
        publishChatEvent({
          chatId,
          callbackId: recorded?.id,
          eventId: body.eventId,
          createdAt: new Date().toISOString(),
          actionId: body.actionId,
          stage: body.type,
          payload: body.payload,
        });
        const isChatTurn = p.operation === undefined || p.operation === 'turn';
        // Subagent lifecycle: first dispatch and explicitly requested resume rounds
        // auto-inject by their own action identity. Manual child turns never auto-inject.
        // Child completions use normal completion notifications. Separately,
        // when a MAIN chat's own turn finishes (no subagent run), that is a drain trigger.
        const subagentRun = !isTemporaryChat && chatId && isChatTurn && (body.type === 'chat-done' || body.type === 'chat-failed')
          ? await settleSubagentCallback(chatId, body.actionId, body.type, p)
          : null;
        const settledChatMessage = body.actionId && isChatTurn && (body.type === 'chat-done' || body.type === 'chat-failed')
          ? await settleChatMessage(
            body.actionId,
            body.type === 'chat-done',
            body.type === 'chat-failed' ? failureText : undefined,
            body.type === 'chat-failed' && p.interrupted === true,
            (provider === 'claude-code' || provider === 'antigravity') && body.type === 'chat-failed' && p.inputNotDelivered === true,
          ).catch((error: unknown) => {
            if ((provider === 'claude-code' || provider === 'antigravity') && p.inputNotDelivered === true) throw error;
            return null;
          })
          : null;
        const promptContext = body.actionId
          && isChatTurn
          && (body.type === 'chat-done' || body.type === 'chat-failed')
          ? await findPromptContext(body.actionId)
          : null;
        const autoContinue = !isTemporaryChat && !subagentRun
          && body.actionId
          && isChatTurn
          && isClaudeAutoContinueFailure(provider, body.type, p)
          && isInteractiveClaudeAutoContinueSource(p.turnOrigin, promptContext, settledChatMessage?.payload)
          ? await enqueueClaudeAutoContinue({
              chatId,
              failedActionId: body.actionId,
              settledPayload: settledChatMessage?.payload,
            }).catch((error: unknown) => {
              console.warn('[weacon] Claude auto-continue enqueue failed:', error instanceof Error ? error.message : error);
              return null;
            })
          : null;
        // Dequeue trigger: a main chat's own turn (including an injected turn) just ended.
        if (!subagentRun && chatId && isChatTurn && (body.type === 'chat-done' || body.type === 'chat-failed')) {
          if (!isTemporaryChat) void drainMainChat(chatId);
          // The durable user-prompt queue is server-driven. This trigger keeps
          // consuming FIFO even when no browser has this chat mounted. A failed
          // model turn has also consumed its input; only unsent failures block.
          void drainChatMessageQueue(chatId);
        }
        if (!isTemporaryChat && body.actionId && isChatTurn && (body.type === 'chat-done' || body.type === 'chat-failed')) {
          const error = body.type === 'chat-failed' ? failureText : undefined;
          await settleScheduledRunByActionId(body.actionId, body.type === 'chat-done' ? 'succeeded' : 'failed', error);
        }
        if ((body.type === 'chat-done' || (body.type === 'chat-failed' && p.interrupted !== true)) && body.actionId && isChatTurn) {
          const chat = promptContext ? null : await getChatById(chatId).catch(() => null);
          const durationMs = promptContext ? Math.max(0, Date.now() - new Date(promptContext.occurred_at).getTime()) : null;
          const completed = body.type === 'chat-done';
          await recordAnalyticsBestEffort({
            eventId: analyticsEventId(completed ? 'assistant_turn_completed' : 'assistant_turn_failed', body.actionId),
            eventName: completed ? 'assistant_turn_completed' : 'assistant_turn_failed', eventSource: 'server',
            actorSsoId: promptContext?.actor_sso_id ?? chat?.owner_sso_id, entityType: 'chat', entityId: chatId, correlationId: body.actionId,
            result: completed ? 'success' : 'failure', durationMs,
            errorCode: completed ? null : normalizedFailure?.code ?? 'provider_turn_failed',
            properties: {
              provider,
              is_first_turn: promptContext ? promptContext.is_first_turn === 'true' : !chat?.session_id,
              ...(normalizedFailure ? { error_category: normalizedFailure.category, retryable: normalizedFailure.retryable } : {}),
            },
          });
        }
        if (!isTemporaryChat && body.type === 'chat-done' && body.actionId && isChatTurn) {
          const notify = provider === 'antigravity' ? notifyAntigravityTurnComplete : provider === 'dsh' ? notifyDshTurnComplete : provider === 'claude-code'
            ? notifyClaudeTurnComplete
            : provider === 'traex'
              ? notifyTraexTurnComplete
              : provider === 'pi'
                ? notifyPiTurnComplete
                : notifyCodexTurnComplete;
          const answer = typeof p.answer === 'string' && p.answer.trim()
            ? p.answer
            : await waitForFinalChatAnswer(body.actionId) ?? undefined;
          const botTurn = await settleBotTurn(body.actionId, {
            answer,
            completedTurn: typeof body.agentId === 'string' && typeof p.taskId === 'string'
              && p.ok !== false && p.interrupted !== true && !subagentRun
              ? { agentId: body.agentId, taskId: p.taskId, chatId, provider }
              : undefined,
          });
          const deletedBotTurn = !botTurn && await isUserBotAction(body.actionId);
          await notify(chatId, body.actionId, answer, !botTurn && !deletedBotTurn);
        }
        if (!isTemporaryChat && !subagentRun && body.type === 'chat-failed' && body.actionId && isChatTurn) {
          const error = failureText ?? 'Agent 执行失败。';
          const botTurn = await settleBotTurn(body.actionId, { error, interrupted: p.interrupted === true });
          const deletedBotTurn = !botTurn && await isUserBotAction(body.actionId);
          if (p.interrupted !== true && !autoContinue?.scheduled) {
            await notifyChatTurnFailed(chatId, body.actionId, provider, error, !botTurn && !deletedBotTurn);
          }
        }
      }
      if (!persistLegacyChat) rememberChatCallback(body.eventId);
      return NextResponse.json({
        ok: true,
        id: recorded?.id,
        duplicate: recorded ? !recorded.inserted : false,
        persistence: persistLegacyChat ? 'legacy-callback' : 'native-session',
      });
    }

    const isHookAction = body.actionType === 'task-create' || body.actionType === 'task-automation-retry';
    if (isHookAction) {
      const payload = (body.payload ?? {}) as Record<string, unknown>;
      const taskId = typeof payload.taskId === 'string' ? payload.taskId : '';
      const localOnly = body.actionType === 'task-automation-retry'
        || body.type.startsWith('setup-')
        || body.type === 'cancelled';
      if (localOnly && taskId) {
        if (body.actionType === 'task-create' && !(await taskCreateActionIsCurrent(taskId, body.actionId))) {
          return NextResponse.json({ ok: true, ignored: 'stale-task-create-action' });
        }
        // Retry terminal state is task lifecycle source-of-truth. Let a write
        // failure return non-2xx so the Agent's durable outbox redelivers it.
        if (!await applyGroupSetupLifecycle(taskId, body.actionId, body.type, payload)) {
          return NextResponse.json({ ok: true, ignored: 'stale-group-setup-action' });
        }
        await updateGroupWorktreeSetupCard(taskId, body.type, payload, {
          actionId: body.actionId,
          actionType: body.actionType,
        });
        if (['setup-blocking-done', 'done', 'failed', 'cancelled'].includes(body.type)) {
          scheduleAgentTaskDispatch(taskId);
        }
      }
      if (localOnly) {
        return NextResponse.json({ ok: true, persistence: 'devbox-local-files' });
      }
    }

    if (body.actionType === 'task-delete' && body.type === 'done' && body.agentId) {
      const payload = (body.payload ?? {}) as Record<string, unknown>;
      const taskId = typeof payload.taskId === 'string' ? payload.taskId : '';
      if (taskId) await deleteTaskByAgent(body.agentId, taskId);
    }
    if (body.actionType === 'task-delete' && body.type === 'failed' && body.agentId) {
      const payload = (body.payload ?? {}) as Record<string, unknown>;
      const taskId = typeof payload.taskId === 'string' ? payload.taskId : '';
      if (taskId) await markTaskDeleteFailedByAgent(body.agentId, taskId);
    }

    const recorded = await recordCallback({
      eventId: body.eventId,
      agentId: body.agentId,
      version: body.version,
      actionId: body.actionId,
      actionType: body.actionType,
      type: body.type,
      payload: body.payload,
      notify: body.notify,
    });
    const expiredAgentNotification = body.actionType === 'agent-notify' && body.eventId
      ? await isAgentNotificationExpired(body.eventId, body.createdAt)
      : false;
    const bot = body.actionType === 'agent-notify'
      ? expiredAgentNotification
        ? 'expired'
        : await notifyAgentOwnerByBot({
            eventId: body.eventId,
            agentId: body.agentId,
            payload: body.payload,
          })
      : undefined;
    const id = recorded.id;
    // task-create's terminal callback drives the task's status: done → ready,
    // failed → failed (branch_name resolved from the started/done payload).
    // Lifecycle writes are retryable through the Agent callback outbox.
    if (body.actionType === 'task-create') {
      const p = (body.payload ?? {}) as Record<string, unknown>;
      const taskId = typeof p.taskId === 'string' ? p.taskId : '';
      if (taskId) {
        const currentAction = await taskCreateActionIsCurrent(taskId, body.actionId);
        if (!currentAction) {
          return NextResponse.json({ ok: true, id, ignored: 'stale-task-create-action' });
        }
        if (!await applyGroupSetupLifecycle(taskId, body.actionId, body.type, p)) {
          return NextResponse.json({ ok: true, id, ignored: 'stale-group-setup-action' });
        }
        // Bot setup cards are durable user-visible state. Let a write failure
        // return 500 so the Agent callback outbox retries the same event.
        await updateGroupWorktreeSetupCard(taskId, body.type, p, {
          actionId: body.actionId,
          actionType: body.actionType,
        });
        if (['worktree-done', 'done', 'failed'].includes(body.type)) {
          scheduleAgentTaskDispatch(taskId);
        }
      }
    }
    if (body.actionType === 'task-add-repo' && body.type === 'done') {
      const payload = (body.payload ?? {}) as Record<string, unknown>;
      const taskId = typeof payload.taskId === 'string' ? payload.taskId : '';
      const rawRepo = payload.repo && typeof payload.repo === 'object'
        ? payload.repo as Record<string, unknown>
        : {};
      const name = typeof rawRepo.name === 'string' ? rawRepo.name : '';
      const branch = typeof rawRepo.branch === 'string' ? rawRepo.branch : '';
      if (taskId && name && branch) {
        // Unlike presentation-only callback side effects, this write is the
        // source of truth for worktree routing. Let failures return 500 so the
        // agent's durable callback outbox retries the same idempotent event.
        await appendTaskRepo(taskId, { name, branch });
      }
    }
    return NextResponse.json({ ok: true, id, duplicate: !recorded.inserted, bot });
  } catch (err) {
    console.error('[weacon] callback failed:', err instanceof Error ? err.message : err);
    return NextResponse.json(
      { ok: false, error: err instanceof Error ? err.message : String(err) },
      { status: 500 },
    );
  }
}
