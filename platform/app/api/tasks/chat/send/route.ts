import { chatRequestCanAuthorizeOwnerTurn, chatRequestIdentity, chatRequestOrigin, chatRequestOrchestrator, chatRequestSource } from '@/module/tasks/chat-request-identity';
import { recordMessageAttribution } from '@/module/tasks/chat-message-attributions';
import { NextResponse } from 'next/server';
import { cookies } from 'next/headers';
import { randomUUID } from 'node:crypto';
import { SESSION_COOKIE_NAME, parseSession } from '@/module/auth';
import { dispatchAction } from '@/module/agents/registry';
import { captureSubagentInjectionPause, dispatchUserTurn } from '@/module/tasks/subagent-injection-control';
import {
  clearMissingChatSession,
  getChatForOperator,
  getChatById,
  getTaskForChatOwner,
  getTaskRequirementPrompt,
  reserveChatSession,
  setInitialChatTitle,
  beginChatTitleGeneration,
  failChatTitleGeneration,
  updateChatSession,
  updateChatSettings,
  touchChatUserMessage,
} from '@/module/tasks/registry';
import { generateChatTitle } from '@/module/tasks/chat-title';
import { chatSettings } from '@/module/tasks/app-server';
import { featureSessionsPrompt } from '@/module/tasks/feature-chat-initialization';
import { buildWeaconChatContextSystemPrompt } from '@/module/tasks/chat-context-prompt';
import { prepareSubagentTurn } from '@/module/tasks/subagent-policy';
import { isAppServerProvider, providerAction } from '@/module/tasks/providers';
import { markResourcesUsed, resolveReadyResources } from '@/module/tasks/resources';
import { inspectNativeChatSession } from '@/module/tasks/chat-session-transfer';
import { blockingSetupFailure } from '@/module/tasks/setup-readiness';
import { analyticsEventId, deleteAnalyticsEventBestEffort, markAnalyticsEventSucceededBestEffort, recordAnalyticsBestEffort } from '@/module/analytics/events';
import { saveChatWorkingDirectory } from '@/module/tasks/chat-working-directory-settings';
import { shouldRollbackReservedSession } from '@/module/tasks/session-consistency.mjs';
import { DevboxAccessError, requireDevboxUse } from '@/module/agents/access';
import { prepareLinkedChatMentions } from '@/module/tasks/linked-chat-sessions';
import { steerChatMessage } from '@/module/tasks/chat-steering';
import { assertNoSelfChatMention, ChatMentionValidationError, pruneChatMentions } from '@/app/lib/chatMentions.mjs';
import type { QueuedChatPayload } from '@/module/tasks/chat-message-queue';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

async function identityOr401(req: Request) {
  return await chatRequestIdentity(req, async () => {
  const token = (await cookies()).get(SESSION_COOKIE_NAME)?.value;
  return token ? parseSession(token) : null;
  });
}

function blockingSetupResponse(task: {
  setup_blocking?: number | boolean;
  setup_status?: string;
  setup_error?: string | null;
}) {
  const failure = blockingSetupFailure(task);
  if (!failure) return null;
  return NextResponse.json(
    {
      ok: false,
      ...failure,
    },
    { status: 409 },
  );
}

// POST /api/tasks/chat/send — send one user message into a chat's claude code
// session on its DevBox. Resolves chat → task → agent (all owner-scoped), mints
// the claude session id on the first send (reused via --resume after), then
// dispatches the async `task-chat-send` action. The reply streams back to the
// browser over SSE (/api/tasks/chat/[chatId]/stream) as the agent's per-event
// callbacks arrive — this endpoint just kicks the turn off.
// Body: { chatId, text, cwdRepo?, cwdPath?, mentions?, resourceIds? }
export async function POST(req: Request) {
  const identity = await identityOr401(req);
  if (!identity) return NextResponse.json({ ok: false, error: '未登录' }, { status: 401 });
  try {
    const body = (await req.json()) as {
      chatId?: string;
      text?: string;
      cwdRepo?: string;
      cwdPath?: string;
      mentions?: QueuedChatPayload['mentions'];
      resourceIds?: string[];
      requestId?: string;
      collaborationTarget?: { userId?: string };
      fullAccess?: boolean;
      steer?: boolean;
      clientUserMessageId?: string;
      expectedRunId?: string;
    };
    const chatId = String(body.chatId ?? '').trim();
    const text = String(body.text ?? '');
    if (!chatId) return NextResponse.json({ ok: false, error: 'missing chatId' }, { status: 400 });
    const resourceIds = Array.isArray(body.resourceIds) ? body.resourceIds.map(String) : [];
    if (!text.trim() && resourceIds.length === 0) return NextResponse.json({ ok: false, error: 'empty message' }, { status: 400 });

    const orchestrator = await chatRequestOrchestrator(req, chatId);
    const chat = orchestrator?.chat ?? await getChatForOperator(identity.ssoId, chatId, { allowSharedContinue: true });
    if (!chat) return NextResponse.json({ ok: false, error: 'chat not found' }, { status: 404 });
    if (chat.chat_kind === 'local-chat') return (await import('@/module/local-chats/access')).localReadOnlyResponse(chat)!;
    if (chat.chat_kind === 'agent-chat' && !chat.parent_chat_id
      && await (await import('@/module/tasks/agent-task-dispatch')).isAgentTaskFirstTurnPending(chatId)) {
      return NextResponse.json({ ok: false, error: '请通过 Weacon 插件提交 Agent Chat 的首轮输入' }, { status: 409 });
    }
    const messageOrigin = chatRequestOrigin(req);
    const messageSource = chatRequestSource(req);
    const sharedContinue = messageSource === 'web' && chat.viewer_access === 'shared';
    const task = orchestrator?.task ?? await getTaskForChatOwner(chat.owner_sso_id, chat.task_id);
    if (!task) return NextResponse.json({ ok: false, error: 'task not found' }, { status: 404 });
    if (!orchestrator && chat.viewer_access !== 'shared') await requireDevboxUse(task.agent_id, identity);
    const submittedMentions = Array.isArray(body.mentions) ? body.mentions : [];
    const rawMentions = pruneChatMentions(text, submittedMentions);
    assertNoSelfChatMention(text, rawMentions, chatId);
    const requestedActionId = typeof body.requestId === 'string' && /^[0-9a-f-]{36}$/i.test(body.requestId)
      ? body.requestId : randomUUID();
    const hasDevboxMention = submittedMentions.some(mention => mention?.kind === 'devbox');
    let devboxPrompt: { prompt: string; displayText: string } | undefined;
    if (hasDevboxMention && !body.steer) {
      const { assertDevboxTargetSendMode, prepareDevboxTargetTurn } = await import('@/module/tasks/devbox-target-mentions');
      assertDevboxTargetSendMode(rawMentions, messageSource);
      devboxPrompt = await prepareDevboxTargetTurn({ identity, chat, task, text, mentions: submittedMentions, messageId: requestedActionId });
    }
    const initialSettings = chatSettings(chat.settings_json);
    const observedPauseId = captureSubagentInjectionPause(chatId, initialSettings.subagentInjectionPauseId ?? null);
    if (chat.chat_kind === 'feature-chat' && initialSettings.featureInitialization?.status !== 'ready') {
      const failed = initialSettings.featureInitialization?.status === 'failed';
      return NextResponse.json({
        ok: false,
        error: failed ? `需求会话初始化失败：${initialSettings.featureInitialization?.error || '未知错误'}` : '需求会话仍在初始化历史 sessions',
      }, { status: 409 });
    }
    const targetUserId = String(body.collaborationTarget?.userId ?? '').trim();
    if (body.steer && targetUserId) {
      return NextResponse.json({ ok: false, error: '协同消息不能插入当前对话' }, { status: 400 });
    }
    if (body.steer) {
      const messageId = body.clientUserMessageId ?? body.requestId ?? randomUUID();
      const result = await steerChatMessage({
        ownerSsoId: chat.owner_sso_id, viewerSsoId: identity.ssoId, chatId, messageId,
        expectedRunId: body.expectedRunId,
        payload: { text, resourceIds, mentions: hasDevboxMention ? submittedMentions : rawMentions, collaborationTarget: body.collaborationTarget },
        actorSsoId: identity.ssoId, messageOrigin, messageSource, sharedContinue,
      });
      return NextResponse.json(result, { status: result.status });
    }
    if (targetUserId) {
      return NextResponse.json({ ok: false, code: 'LEGACY_COLLABORATION_REMOVED', error: 'User 已改为当前对话的会话资料引用，请刷新页面后重新选择用户' }, { status: 409 });
    }
    if (!chat.session_id) {
      const setupGate = blockingSetupResponse(task);
      if (setupGate) return setupGate;
    }
    if (messageSource === 'web' && rawMentions.some((mention) => mention.kind === 'agent')) {
      const { dispatchWebAgentWorkspace } = await import('@/module/tasks/agent-workspace-mention');
      const messageId = requestedActionId;
      const dispatches = await dispatchWebAgentWorkspace({
        actor: identity, chat, task, text, mentions: rawMentions, resourceIds, messageId, selectedTeam: true,
        cwdRepo: body.cwdRepo, cwdPath: body.cwdPath, fullAccess: body.fullAccess, sharedContinue: chat.viewer_access === 'shared',
      });
      return NextResponse.json({ ok: true, chatId, actionId: messageId, agentDelegated: true, dispatches }, { status: 202 });
    }
    if (chat.chat_kind === 'agent-chat' && chat.parent_chat_id) {
      if (await (await import('@/module/tasks/agent-chats')).isAgentMentionFirstTurnPending(chatId)) {
        return NextResponse.json({ ok: false, error: 'Agent 子对话的首次派发仍在运行' }, { status: 409 });
      }
    }
    const resources = await resolveReadyResources(chat.owner_sso_id, chatId, resourceIds);
    const chatMentionIds = [...new Set(rawMentions
      .filter((mention) => mention?.kind === 'chat')
      .map((mention) => String(mention.chatId ?? '').trim())
      .filter(Boolean))];
    const resolvedChatMentions = chatMentionIds.length ? await prepareLinkedChatMentions({
      viewerSsoId: identity.ssoId, sourceChatId: chatId, sourceTask: task, targetChatIds: chatMentionIds,
    }) : [];
    const userReferenceService = rawMentions.some((item) => item.kind === 'user')
      ? await import('@/module/tasks/user-session-references') : null;
    const userMentions = userReferenceService
      ? await userReferenceService.resolveUserSessionReferences({ actorSsoId: identity.ssoId, chatId, mentions: rawMentions }) : [];
    const mentions = [
      ...rawMentions.filter((mention) => mention?.kind === 'file' || mention?.kind === 'skill'),
      ...resolvedChatMentions,
      ...userMentions,
    ];

    const agentService = rawMentions.some((item) => item.kind === 'agent')
      ? await import('@/module/tasks/chat-agent-mentions') : null;
    const agents = agentService ? await agentService.resolveChatAgentMentions(identity, rawMentions, true, task.task_id) : null;
    if (agents) mentions.push(...agents.mentions);

    const displayText = devboxPrompt?.displayText ?? text;
    const initialTitle = chat.title
      ? chat.title
      : Array.from(displayText.trim() || resources[0]?.fileName || '附件对话').slice(0, 255).join('');
    const titleActionId = randomUUID();
    const shouldGenerateTitle = chat.chat_kind !== 'temporary-chat' && !chat.title && !chat.session_id && Boolean(displayText.trim())
      && await beginChatTitleGeneration(chatId, initialTitle, titleActionId);
    if (!chat.title && !shouldGenerateTitle) await setInitialChatTitle(chatId, initialTitle);

    // Claude accepts a caller-minted session UUID. Codex mints its own thread id,
    // which /api/callback persists from the first thread.started event.
    let persistedSessionId = chat.session_id;
    if (persistedSessionId && chat.provider === 'claude-code') {
      const inspection = await inspectNativeChatSession({
        agentId: task.agent_id,
        chatId,
        taskId: task.task_id,
        sessionId: persistedSessionId,
        provider: chat.provider,
      });
      if (inspection.supported && inspection.active) {
        return NextResponse.json({ ok: false, error: '当前对话仍在运行' }, { status: 409 });
      }
      if (inspection.supported && !inspection.exists) {
        await clearMissingChatSession(chatId, persistedSessionId);
        persistedSessionId = null;
      }
    }
    let sessionId = persistedSessionId ?? '';
    const resume = Boolean(sessionId);
    if (!sessionId && (chat.provider === 'claude-code' || chat.provider === 'pi' || chat.provider === 'dsh')) {
      sessionId = randomUUID();
    }
    const reservedClaudeSession = !persistedSessionId && (chat.provider === 'claude-code' || chat.provider === 'pi' || chat.provider === 'dsh');

    const currentSettings = chatSettings(chat.settings_json);
    const baseRequirementSystemPrompt = !resume ? await getTaskRequirementPrompt(task.task_id) : null;
    const sessionsSystemPrompt = !resume && chat.chat_kind === 'feature-chat' ? featureSessionsPrompt(currentSettings) : null;
    const requirementSystemPrompt = !resume ? [
      buildWeaconChatContextSystemPrompt({ chatId, taskId: task.task_id, provider: chat.provider }),
      baseRequirementSystemPrompt,
      sessionsSystemPrompt,
      agents?.systemPrompt,
    ].filter(Boolean).join('\n\n') : null;
    const featureChat = chat.chat_kind === 'feature-chat';
    const cwdLocked = featureChat || Boolean(persistedSessionId || currentSettings.cwdPath);
    const cwdRepo = featureChat ? undefined : cwdLocked ? currentSettings.cwdRepo : String(body.cwdRepo ?? '').trim() || undefined;
    const cwdPath = featureChat ? '.' : cwdLocked ? currentSettings.cwdPath : String(body.cwdPath ?? '').trim() || '.';
    const promptEventId = analyticsEventId('prompt_submitted', requestedActionId);
    // 顶层 Chat 按 owner 开关及 Agent capability 挂载 Subchat 工具；子会话禁止嵌套。
    const subagentEnabled = !orchestrator && chat.provider !== 'antigravity' && await prepareSubagentTurn(chat);
    const trustedTurn = messageSource === 'web' || chatRequestCanAuthorizeOwnerTurn(req);
    const ownerTurnProof = trustedTurn && chat.chat_kind !== 'temporary-chat';
    const orchestratorTurn = trustedTurn && !orchestrator && chat.owner_sso_id === identity.ssoId;
    await recordMessageAttribution({ chatId, messageId: requestedActionId, actionId: requestedActionId,
      actorSsoId: identity.ssoId, origin: messageOrigin, source: messageSource, required: sharedContinue,
      content: { text, resourceIds, mentions: rawMentions } });
    // Reserve immediately before dispatch, after every fallible local setup.
    // The async agent can emit a terminal callback before dispatchAction
    // returns, so that callback needs a row it can compare-and-clear.
    if (userReferenceService) await userReferenceService.holdUserSessionReferences(userMentions, chatId);
    if (reservedClaudeSession && !await reserveChatSession(chatId, sessionId)) {
      return NextResponse.json(
        { ok: false, error: '会话正在初始化，请稍后重试' },
        { status: 409 },
      );
    }
    await recordAnalyticsBestEffort({
      eventId: promptEventId, eventName: 'prompt_submitted', eventSource: 'server',
      actorSsoId: identity.ssoId, entityType: 'chat', entityId: chatId, correlationId: requestedActionId,
      properties: {
        chat_id: chatId, provider: chat.provider, is_first_turn: !resume,
        attachment_count: resources.length, trigger: 'user',
      },
    });
    let turnSettings = currentSettings;
    const dispatch = await dispatchUserTurn(chatId, async () => {
      if (orchestrator) {
        const { validateOrchestratorChatGrant } = await import('@/module/team-digital-employees/orchestrator-access');
        try { await validateOrchestratorChatGrant(orchestrator.grant, chatId); }
        catch (error) {
          return { ok: false, status: 403, notDispatched: true, actionId: requestedActionId,
            body: { error: error instanceof Error ? error.message : 'Orchestrator 授权失效' } };
        }
      }
      if (sharedContinue && !(await getChatById(chatId))?.allow_shared_continue) {
        return { ok: false, status: 403, notDispatched: true, actionId: requestedActionId,
          body: { ok: false, error: '分享续聊已关闭' } };
      }
      if (chat.provider === 'traex') turnSettings = chatSettings((await getChatById(chatId))?.settings_json);
      return dispatchAction(
      task.agent_id,
      {
        type: providerAction(chat.provider),
        payload: {
          operation: isAppServerProvider(chat.provider) ? 'turn' : undefined,
          taskId: task.task_id,
          chatId,
          messageId: requestedActionId,
          clientUserMessageId: requestedActionId,
          sessionId: sessionId || undefined,
          text: devboxPrompt?.prompt ?? (agentService ? agentService.agentMentionTurnText(text, agents?.systemPrompt ?? '', resume, agents?.mentions) : text),
          resume,
          turnOrigin: 'interactive',
          cwdRepo,
          cwdPath,
          mentions,
          resources: resources.map((resource) => ({ resourceId: resource.resourceId, kind: resource.kind })),
          settings: turnSettings,
          fullAccess: chat.provider === 'antigravity' ? true : isAppServerProvider(chat.provider) ? body.fullAccess !== false : undefined,
          subagentEnabled,
          requirementSystemPrompt: requirementSystemPrompt ?? undefined,
          ...(agents?.taskAgentRuntime ? { taskAgentRuntime: agents.taskAgentRuntime } : {}),
        },
      },
      // The turn runs async on the agent (returns started immediately), but give
      // the initial dispatch a generous window in case the agent is busy.
      {
        timeoutMs: 120_000,
        actionId: requestedActionId,
        ...(ownerTurnProof ? { chatCreationActorSsoId: identity.ssoId } : {}),
        ...(orchestratorTurn ? { orchestratorTurn: true } : {}),
      },
    ); }, observedPauseId, requestedActionId).catch(async (error) => {
      await deleteAnalyticsEventBestEffort(promptEventId);
      // No dispatch result means the remote outcome is unknown. Keep the
      // reservation until a durable terminal callback reconciles it.
      throw error;
    });
    const dispatchResult = dispatch.body && typeof dispatch.body === 'object'
      ? (dispatch.body as { result?: { sessionId?: unknown } }).result
      : undefined;
    const startedTraexSessionId = chat.provider === 'traex' && typeof dispatchResult?.sessionId === 'string'
      ? dispatchResult.sessionId.trim()
      : '';
    if (!sessionId && startedTraexSessionId) sessionId = startedTraexSessionId;
    if (dispatch.ok) await Promise.all([
      markResourcesUsed(resources.map((resource) => resource.resourceId)),
      chat.provider === 'codex' || chat.provider === 'traex' || chat.provider === 'dsh' || chat.provider === 'antigravity'
        ? saveChatWorkingDirectory(chat.owner_sso_id, chatId, { cwdRepo, cwdPath })
        : updateChatSettings(chat.owner_sso_id, chatId, { ...currentSettings, cwdRepo, cwdPath }),
      touchChatUserMessage(chatId),
      ...(!chat.session_id && startedTraexSessionId
        ? [updateChatSession(chatId, sessionId)]
        : []),
    ]);
    const rollbackReservedSession = reservedClaudeSession && shouldRollbackReservedSession(dispatch);
    if (!dispatch.ok) await Promise.all([
      deleteAnalyticsEventBestEffort(promptEventId),
      ...(shouldGenerateTitle ? [failChatTitleGeneration(chatId, titleActionId)] : []),
      ...(rollbackReservedSession ? [clearMissingChatSession(chatId, sessionId)] : []),
    ]);
    else {
      await markAnalyticsEventSucceededBestEffort(promptEventId);
      if (shouldGenerateTitle) void generateChatTitle({
        chatId,
        taskId: task.task_id,
        agentId: task.agent_id,
        provider: chat.provider,
        model: typeof turnSettings.model === 'string' ? turnSettings.model : undefined,
        modelProviderId: turnSettings.modelProviderId,
        text: displayText,
        actionId: titleActionId,
      });
    }

    return NextResponse.json({
      ok: dispatch.ok,
      chatId,
      sessionId: sessionId || null,
      provider: chat.provider,
      title: initialTitle,
      actionId: dispatch.actionId,
      status: dispatch.status,
      body: dispatch.body,
      notDispatched: dispatch.notDispatched === true,
      resources,
    });
  } catch (err) {
    if (err instanceof Error && 'code' in err && err.code === 'ORCHESTRATOR_ACCESS' && 'status' in err && typeof err.status === 'number') {
      return NextResponse.json({ ok: false, code: err.code, error: err.message }, { status: err.status });
    }
    if (err instanceof Error && 'code' in err && err.code === 'DEVBOX_TARGET' && 'status' in err && typeof err.status === 'number') return NextResponse.json({ ok: false, code: err.code, error: err.message }, { status: err.status });
    if (err instanceof Error && 'code' in err && typeof err.code === 'string' && err.code.startsWith('USER_REFERENCES_') && 'status' in err && typeof err.status === 'number') return NextResponse.json({ ok: false, code: err.code, error: err.message }, { status: err.status });
    if (err instanceof Error && 'code' in err && err.code && ['INVALID_AGENT_CONFIG', 'AGENT_NOT_FOUND', 'TEAM_NOT_FOUND', 'TEAM_ARCHIVED', 'TEAM_AGENT_READ_ONLY', 'SCHEMA_REQUIRED', 'AGENT_TASK_DISPATCH'].includes(String(err.code)) && 'status' in err && typeof err.status === 'number') return NextResponse.json({ ok: false, error: err.message }, { status: err.status });
    if (err instanceof ChatMentionValidationError) return NextResponse.json({ ok: false, code: err.code, error: err.message }, { status: err.status });
    if (err instanceof DevboxAccessError) return NextResponse.json({ ok: false, error: err.message }, { status: err.status });
    return NextResponse.json({ ok: false, error: err instanceof Error ? err.message : String(err) }, { status: 500 });
  }
}
