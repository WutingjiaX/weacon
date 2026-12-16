import { resolveMessageOrigins } from '@/module/tasks/chat-message-origin';
import { chatRequestCanAuthorizeOwnerTurn, chatRequestIdentity, chatRequestOrigin, chatRequestOrchestrator, chatRequestSource } from '@/module/tasks/chat-request-identity';
import { captureSubagentInjectionPause } from '@/module/tasks/subagent-injection-control';
import { chatSettings } from '@/module/tasks/app-server';
import { randomUUID } from 'node:crypto';
import { cookies } from 'next/headers';
import { NextResponse } from 'next/server';
import { SESSION_COOKIE_NAME, parseSession } from '@/module/auth';
import { ChatQueueSteeringError, cancelChatMessage, drainChatMessageQueue, enqueueChatMessage, listChatMessageQueue, listTrackedChatMessageStatuses, retryChatMessage, steerQueuedChatMessage, type QueuedChatPayload } from '@/module/tasks/chat-message-queue';
import { getChatForOperator, getTaskForChatOwner } from '@/module/tasks/registry';
import { resolveReadyResources } from '@/module/tasks/resources';
import { DevboxAccessError, requireDevboxUse } from '@/module/agents/access';
import { assertNoSelfChatMention, ChatMentionValidationError, pruneChatMentions } from '@/app/lib/chatMentions.mjs';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

async function identityOr401(req: Request) {
  return await chatRequestIdentity(req, async () => {
  const token = (await cookies()).get(SESSION_COOKIE_NAME)?.value;
  return token ? parseSession(token) : null;
  });
}

async function publicItem(row: Awaited<ReturnType<typeof listChatMessageQueue>>[number], viewerSsoId: string) {
  const payload = typeof row.payload_json === 'string' ? JSON.parse(row.payload_json) as QueuedChatPayload : row.payload_json;
  const resourceIds = payload.resourceIds ?? [];
  let resourceError: string | null = null;
  const resources = await resolveReadyResources(row.owner_sso_id, row.chat_id, resourceIds).catch(() => {
    resourceError = '排队消息的附件不可用，请取消后重新添加';
    return [];
  });
  const origin = payload.messageOrigin ? (await resolveMessageOrigins([payload.messageOrigin], viewerSsoId)).get(payload.messageOrigin.chatId) : undefined;
  const restoreOnFailure = row.status === 'failed' && row.completed_at === null
    && payload.inputNotDelivered === true && payload.submittedBySsoId === viewerSsoId
    && payload.messageSource !== 'cli' && (payload.origin === undefined || payload.origin === 'user') && resourceError === null;
  return { origin, restoreOnFailure, actionId: row.action_id, id: row.message_id, text: row.prompt_text, resources, attachmentCount: resourceIds.length, mentions: payload.mentions, collaborationTarget: payload.collaborationTarget, cwdRepo: payload.cwdRepo, cwdPath: payload.cwdPath, fullAccess: payload.fullAccess, blocked: row.status === 'dispatch_unknown' || row.status === 'failed' || resourceError !== null, status: row.status, error: resourceError ?? row.last_error, createdAt: row.created_at };
}

export async function GET(req: Request, { params: routeParams }: { params: Promise<{ chatId: string }> }) {
  const params = await routeParams;
  const identity = await identityOr401(req);
  if (!identity) return NextResponse.json({ ok: false, error: '未登录' }, { status: 401 });
  const chat = await getChatForOperator(identity.ssoId, params.chatId, { allowSharedContinue: true });
  if (!chat) return NextResponse.json({ ok: false, error: 'chat not found' }, { status: 404 });
  const trackingIds = [...new Set(new URL(req.url).searchParams.getAll('track'))]
    .filter((id) => /^[0-9a-f-]{36}$/i.test(id)).slice(0, 16);
  const [items, tracked] = await Promise.all([
    listChatMessageQueue(chat.owner_sso_id, params.chatId)
      .then((rows) => Promise.all(rows.map((row) => publicItem(row, identity.ssoId)))),
    trackingIds.length ? listTrackedChatMessageStatuses(chat.owner_sso_id, params.chatId, trackingIds) : undefined,
  ]);
  return NextResponse.json({ ok: true, items, ...(tracked ? { tracked } : {}) });
}

export async function POST(req: Request, { params: routeParams }: { params: Promise<{ chatId: string }> }) {
  const params = await routeParams;
  const identity = await identityOr401(req);
  if (!identity) return NextResponse.json({ ok: false, error: '未登录' }, { status: 401 });
  try {
    const orchestrator = await chatRequestOrchestrator(req, params.chatId);
    const chat = orchestrator?.chat ?? await getChatForOperator(identity.ssoId, params.chatId, { allowSharedContinue: true });
    if (!chat) return NextResponse.json({ ok: false, error: 'chat not found' }, { status: 404 });
  if (chat.chat_kind === 'local-chat') return (await import('@/module/local-chats/access')).localReadOnlyResponse(chat)!;
    if (chat.chat_kind === 'agent-chat' && !chat.parent_chat_id
      && await (await import('@/module/tasks/agent-task-dispatch')).isAgentTaskFirstTurnPending(params.chatId)) {
      return NextResponse.json({ ok: false, error: 'Agent Chat 的首轮输入正在交付' }, { status: 409 });
    }
    const observedPauseId = captureSubagentInjectionPause(chat.chat_id, chatSettings(chat.settings_json).subagentInjectionPauseId ?? null);
    const body = await req.json() as { id?: string; text?: string; resources?: Array<{ resourceId?: string }>; mentions?: QueuedChatPayload['mentions']; collaborationTarget?: { userId?: string } | null; cwdRepo?: string; cwdPath?: string; fullAccess?: boolean };
    const text = String(body.text ?? '');
    const submittedMentions = Array.isArray(body.mentions) ? body.mentions : [];
    const mentions = pruneChatMentions(text, submittedMentions);
    assertNoSelfChatMention(text, mentions, params.chatId);
    if (body.collaborationTarget?.userId) return NextResponse.json({ ok: false, error: 'User 已改为会话资料引用，请刷新页面后重新选择' }, { status: 409 });
    const resourceIds = (body.resources ?? []).map((resource) => String(resource.resourceId ?? '')).filter(Boolean);
    const hasAgentMentions = mentions.some((mention) => mention.kind === 'agent');
    const messageSource = chatRequestSource(req);
    const messageId = typeof body.id === 'string' && /^[0-9a-f-]{36}$/i.test(body.id) ? body.id : randomUUID();
    let devboxTargets: QueuedChatPayload['mentions'] = [];
    if (submittedMentions.some(mention => mention?.kind === 'devbox')) {
      const { assertDevboxTargetSendMode, prepareDevboxTargetTurn } = await import('@/module/tasks/devbox-target-mentions');
      assertDevboxTargetSendMode(mentions, messageSource);
      const task = await getTaskForChatOwner(chat.owner_sso_id, chat.task_id);
      if (!task) return NextResponse.json({ ok: false, error: '任务不存在' }, { status: 404 });
      devboxTargets = (await prepareDevboxTargetTurn({ identity, chat, task, text, mentions: submittedMentions, messageId })).targets;
    }
    const agentMentionDispatch = messageSource === 'web' && hasAgentMentions;
    if (agentMentionDispatch) {
      const task = await getTaskForChatOwner(chat.owner_sso_id, chat.task_id);
      if (!task) return NextResponse.json({ ok: false, error: '任务不存在' }, { status: 404 });
      if (chat.viewer_access !== 'shared') await requireDevboxUse(task.agent_id, identity);
      await (await import('@/module/tasks/agent-workspace-mention')).prepareWebAgentWorkspace({
        actor: identity, chat, task, mentions, selectedTeam: true, fullAccess: body.fullAccess, resourceIds,
        sharedContinue: chat.viewer_access === 'shared',
      });
    } else if (hasAgentMentions) {
      await (await import('@/module/tasks/chat-agent-mentions')).resolveChatAgentMentions(identity, mentions, true, chat.task_id);
    }
    const userMentions = mentions.some((item) => item.kind === 'user')
      ? await (await import('@/module/tasks/user-session-references')).resolveUserSessionReferences({ actorSsoId: identity.ssoId, chatId: params.chatId, mentions, allowPreparing: true }) : [];
    if (!text.trim() && resourceIds.length === 0) return NextResponse.json({ ok: false, error: 'empty message' }, { status: 400 });
    const messageOrigin = chatRequestOrigin(req);
    const sharedContinue = messageSource === 'web' && chat.viewer_access === 'shared';
    await enqueueChatMessage({ ownerSsoId: chat.owner_sso_id, chat, messageId, payload: { text, resourceIds, subagentInjectionResumeId: observedPauseId,
      submittedBySsoId: identity.ssoId, ...(agentMentionDispatch ? { agentMentionDispatch: true, agentWorkspaceDispatch: true } : {}), messageOrigin, messageSource, sharedContinue,
      ...(orchestrator ? { orchestratorGrant: orchestrator.grant, subagentAllowed: false } : {}),
      ...(messageSource === 'cli' && chatRequestCanAuthorizeOwnerTurn(req) ? { cliOwnerTurn: true } : {}),
      mentions: [...mentions.filter((item) => item.kind !== 'user' && item.kind !== 'devbox'), ...userMentions, ...devboxTargets],
      ...(userMentions.length ? { userReferenceActorSsoId: identity.ssoId } : {}),
      cwdRepo: body.cwdRepo, cwdPath: body.cwdPath, fullAccess: body.fullAccess } });
    void drainChatMessageQueue(params.chatId);
    return NextResponse.json({ ok: true, messageId }, { status: 202 });
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ORCHESTRATOR_ACCESS' && 'status' in error && typeof error.status === 'number') {
      return NextResponse.json({ ok: false, code: error.code, error: error.message }, { status: error.status });
    }
    if (error instanceof Error && 'code' in error && error.code === 'DEVBOX_TARGET' && 'status' in error && typeof error.status === 'number') return NextResponse.json({ ok: false, code: error.code, error: error.message }, { status: error.status });
    if (error instanceof Error && 'code' in error && typeof error.code === 'string' && error.code.startsWith('USER_REFERENCES_') && 'status' in error && typeof error.status === 'number') return NextResponse.json({ ok: false, code: error.code, error: error.message }, { status: error.status });
    if (error instanceof Error && 'code' in error && error.code && ['INVALID_AGENT_CONFIG', 'AGENT_NOT_FOUND', 'TEAM_NOT_FOUND', 'TEAM_ARCHIVED', 'TEAM_AGENT_READ_ONLY', 'SCHEMA_REQUIRED', 'AGENT_TASK_DISPATCH'].includes(String(error.code)) && 'status' in error && typeof error.status === 'number') return NextResponse.json({ ok: false, error: error.message }, { status: error.status });
    if (error instanceof ChatMentionValidationError) return NextResponse.json({ ok: false, code: error.code, error: error.message }, { status: error.status });
    const message = error instanceof Error ? error.message : String(error);
    return NextResponse.json({ ok: false, error: message }, { status: message.includes('最多支持') ? 409 : /需要 Weacon schema \d+/.test(message) ? 503 : 500 });
  }
}

export async function PATCH(req: Request, { params: routeParams }: { params: Promise<{ chatId: string }> }) {
  const params = await routeParams;
  const identity = await identityOr401(req);
  if (!identity) return NextResponse.json({ ok: false, error: '未登录' }, { status: 401 });
  const chat = await getChatForOperator(identity.ssoId, params.chatId, { allowSharedContinue: true });
  if (!chat) return NextResponse.json({ ok: false, error: 'chat not found' }, { status: 404 });
  if (chat.chat_kind === 'local-chat') return (await import('@/module/local-chats/access')).localReadOnlyResponse(chat)!;
  const body = await req.json() as { id?: string; operation?: string; expectedRunId?: string; requestId?: string };
  if (body.operation === 'steer') {
    try {
      const task = await getTaskForChatOwner(chat.owner_sso_id, chat.task_id);
      if (!task) throw new ChatQueueSteeringError('任务不存在');
      if (chat.viewer_access !== 'shared') await requireDevboxUse(task.agent_id, identity);
      const result = await steerQueuedChatMessage(chat.owner_sso_id, params.chatId, String(body.id ?? ''), body.expectedRunId, identity.ssoId, body.requestId);
      // The queue payload includes server-only source IDs. Do not disclose a
      // source link capability to another operator of the target Chat.
      const { payload, ...delivery } = result;
      const { messageOrigin, ...publicPayload } = payload ?? {};
      const origin = messageOrigin ? (await resolveMessageOrigins([messageOrigin], identity.ssoId)).get(messageOrigin.chatId) : undefined;
      return NextResponse.json({ ...delivery, ...(payload ? { payload: publicPayload } : {}), ...(origin ? { origin } : {}) }, { status: result.status });
    } catch (error) {
      const rejected = error instanceof ChatQueueSteeringError || error instanceof DevboxAccessError;
      return NextResponse.json({ ok: false, delivery: rejected ? 'rejected' : 'unknown',
        messageId: body.requestId, error: error instanceof Error ? error.message : String(error) },
      { status: rejected ? 409 : 503 });
    }
  }
  try {
    const ok = await retryChatMessage(chat.owner_sso_id, params.chatId, String(body.id ?? ''));
    return NextResponse.json({ ok }, { status: ok ? 200 : 409 });
  } catch (error) {
    if (error instanceof ChatMentionValidationError) return NextResponse.json({ ok: false, code: error.code, error: error.message }, { status: error.status });
    if (error instanceof Error && 'code' in error && error.code === 'CLI_QUEUE_DELIVERY_REJECTED') {
      return NextResponse.json({ ok: false, code: error.code, error: error.message }, { status: 409 });
    }
    throw error;
  }
}

export async function DELETE(req: Request, { params: routeParams }: { params: Promise<{ chatId: string }> }) {
  const params = await routeParams;
  const identity = await identityOr401(req);
  if (!identity) return NextResponse.json({ ok: false, error: '未登录' }, { status: 401 });
  const chat = await getChatForOperator(identity.ssoId, params.chatId, { allowSharedContinue: true });
  if (!chat) return NextResponse.json({ ok: false, error: 'chat not found' }, { status: 404 });
  if (chat.chat_kind === 'local-chat') return (await import('@/module/local-chats/access')).localReadOnlyResponse(chat)!;
  const query = new URL(req.url).searchParams;
  const restoreDraft = query.get('restoreDraft') === '1';
  const ok = await cancelChatMessage(chat.owner_sso_id, params.chatId, query.get('id') ?? '', restoreDraft);
  return NextResponse.json({ ok, restoreDraft: ok && restoreDraft,
    ...(!ok ? { error: '消息状态已变化，请刷新队列并核对对话历史' } : {}),
  }, { status: ok ? 200 : 409 });
}
