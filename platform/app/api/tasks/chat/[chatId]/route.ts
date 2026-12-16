import { randomUUID } from 'node:crypto';
import { cookies } from 'next/headers';
import { NextResponse } from 'next/server';
import { SESSION_COOKIE_NAME, parseSession } from '@/module/auth';
import { dispatchAction } from '@/module/agents/registry';
import {
  ChatChangedDuringDeletionError,
  deleteChatById,
  getChatForOperator,
  getChatForViewer,
  getChatRuntimeSnapshot,
  getTaskForChatOwner,
  getTaskForViewer,
  listChatResourceIds,
  setChatPinned,
  updateChatTitle,
} from '@/module/tasks/registry';

import { forkIdentity } from '@/module/tasks/chat-fork';
import { commitForkedChat, reserveForkUserReferences, type ForkUserReferenceMapping } from '@/module/tasks/chat-fork-store';

import { userSessionReferenceSchemaAvailable } from '@/module/rds/schema';

import { ChatStatusError, updateChatStatusForOperator } from '@/module/tasks/chat-status-service';
import { getLocalChatTreePath } from '@/module/local-chats/tree-path';
import type { ChatDeletionTarget } from '@/module/tasks/chat-tree-deletion';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

async function identityOr401() {
  const token = (await cookies()).get(SESSION_COOKIE_NAME)?.value;
  return token ? parseSession(token) : null;
}

async function context(ssoId: string, chatId: string) {
  const chat = await getChatForOperator(ssoId, chatId);
  if (!chat) return null;
  const task = await getTaskForChatOwner(chat.owner_sso_id, chat.task_id);
  return task ? { chat, task } : null;
}

// GET is deliberately read-only and link-scoped: any authenticated user who
// knows a chat id can resolve enough metadata to render its deep link. All
// mutations below continue to use the owner-scoped context().
export async function GET(_req: Request, { params: routeParams }: { params: Promise<{ chatId: string }> }) {
  const params = await routeParams;
  const identity = await identityOr401();
  if (!identity) return NextResponse.json({ ok: false, error: '未登录' }, { status: 401 });
  try {
    const chat = await getChatForViewer(identity.ssoId, params.chatId);
    if (!chat) return NextResponse.json({ ok: false, error: 'chat not found' }, { status: 404 });
    const task = await getTaskForViewer(identity.ssoId, chat.task_id);
    if (!task) return NextResponse.json({ ok: false, error: 'task not found' }, { status: 404 });
    const runtime = await getChatRuntimeSnapshot(chat.chat_id);
    const localTreePath = chat.chat_kind === 'local-chat' && chat.owner_sso_id === identity.ssoId
      ? await getLocalChatTreePath(identity.ssoId, chat.chat_id) : null;
    return NextResponse.json({
      ok: true,
      ...(localTreePath ? { localTreePath } : {}),
      chat: {
        chat_id: chat.chat_id,
        session_id: chat.session_id,
        task_id: chat.task_id,
        owner_sso_id: chat.owner_sso_id,
        provider: chat.provider,
        chat_kind: chat.chat_kind,
        allow_shared_continue: Boolean(chat.allow_shared_continue),
        running: runtime.running,
        run_state: runtime.run_state,
        title: chat.title,
        status: chat.status ?? null,
        created_at: chat.created_at,
      },
      task: {
        task_id: task.task_id,
        name: task.name,
        agent_id: task.agent_id,
        workspace_kind: task.workspace_kind,
        repos: task.repos,
        requirement_id: task.requirement_id,
        archived_at: task.archived_at,
      },
      readOnly: Boolean(task.archived_at) || chat.chat_kind === 'local-chat' || chat.viewer_access === 'observer' && !chat.allow_shared_continue,
    });
  } catch (err) {
    return NextResponse.json({ ok: false, error: err instanceof Error ? err.message : String(err) }, { status: 500 });
  }
}

export async function PATCH(req: Request, { params: routeParams }: { params: Promise<{ chatId: string }> }) {
  const params = await routeParams;
  const identity = await identityOr401();
  if (!identity) return NextResponse.json({ ok: false, error: '未登录' }, { status: 401 });
  const input: unknown = await req.json().catch(() => null);
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return NextResponse.json({ ok: false, error: 'invalid JSON body' }, { status: 400 });
  }
  const body = input as { pinned?: unknown; title?: unknown; status?: unknown };
  if (body && Object.hasOwn(body, 'status')) {
    if (Object.hasOwn(body, 'title') || Object.hasOwn(body, 'pinned')) {
      return NextResponse.json({ ok: false, error: 'update status separately from title or pinned' }, { status: 400 });
    }
    try {
      return NextResponse.json({ ok: true, ...await updateChatStatusForOperator(identity.ssoId, params.chatId, body.status) });
    } catch (error) {
      return NextResponse.json({ ok: false, error: error instanceof Error ? error.message : String(error) }, { status: error instanceof ChatStatusError ? error.status : 500 });
    }
  }
  const chat = await getChatForOperator(identity.ssoId, params.chatId);
  if (!chat) return NextResponse.json({ ok: false, error: 'chat not found' }, { status: 404 });
  if (chat.chat_kind === 'temporary-chat') return NextResponse.json({ ok: false, error: '临时对话不支持改名、置顶或业务状态操作' }, { status: 409 });
  if (typeof body.title === 'string') {
    const title = body.title.trim();
    if (!title || title.length > 255) {
      return NextResponse.json({ ok: false, error: '对话名称应为 1-255 个字符' }, { status: 400 });
    }
    const changed = await updateChatTitle(chat.owner_sso_id, params.chatId, title);
    return changed
      ? NextResponse.json({ ok: true, title })
      : NextResponse.json({ ok: false, error: 'chat not found' }, { status: 404 });
  }
  if (typeof body.pinned !== 'boolean') return NextResponse.json({ ok: false, error: 'invalid pinned' }, { status: 400 });
  const changed = await setChatPinned(chat.owner_sso_id, params.chatId, body.pinned);
  return changed
    ? NextResponse.json({ ok: true, pinned: body.pinned })
    : NextResponse.json({ ok: false, error: 'chat not found' }, { status: 404 });
}

export async function POST(req: Request, { params: routeParams }: { params: Promise<{ chatId: string }> }) {
  const params = await routeParams;
  const identity = await identityOr401();
  if (!identity) return NextResponse.json({ ok: false, error: '未登录' }, { status: 401 });
  const found = await context(identity.ssoId, params.chatId);
  if (!found) return NextResponse.json({ ok: false, error: 'chat not found' }, { status: 404 });
  if (found.chat.chat_kind === 'temporary-chat') return NextResponse.json({ ok: false, error: '临时对话不支持 Fork，请在侧栏新建对话' }, { status: 409 });
  if (found.chat.chat_kind === 'local-chat') return (await import('@/module/local-chats/access')).localReadOnlyResponse(found.chat)!;
  if (found.chat.provider === 'antigravity') return NextResponse.json({ ok: false, error: 'Antigravity Fork 尚未开放' }, { status: 409 });
  if (found.chat.provider === 'dsh') return NextResponse.json({ ok: false, error: 'dsh Fork 尚未开放' }, { status: 409 });
  if (!found.chat.session_id) return NextResponse.json({ ok: false, error: '空对话不能 fork' }, { status: 409 });
  if (found.chat.chat_kind === 'agent-chat') {
    try {
      await (await import('@/module/tasks/agent-chats')).resolveAgentChatBinding(found.chat.chat_id, identity);
    } catch (error) {
      return NextResponse.json({ ok: false, error: error instanceof Error ? error.message : 'Agent 对话绑定不可用' }, { status: 403 });
    }
  }
  const input = await req.json().catch(() => ({}));
  const requestId = input?.requestId ?? randomUUID();
  if (typeof requestId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(requestId)) {
    return NextResponse.json({ ok: false, error: 'invalid fork requestId' }, { status: 400 });
  }
  const newChatId = forkIdentity(requestId, 'chat', found.chat.chat_id);
  const newSessionId = forkIdentity(requestId, 'session', found.chat.chat_id);
  let reservation: Awaited<ReturnType<typeof reserveForkUserReferences>> | null = null;
  let frozenFork = false;
  try {
    if (await userSessionReferenceSchemaAvailable()) {
      reservation = await reserveForkUserReferences({ source: found.chat, chatId: newChatId, sessionId: newSessionId, agentId: found.task.agent_id });
      if (reservation.committed) return NextResponse.json({ ok: true, chatId: newChatId });
      const capability = await dispatchAction(found.task.agent_id, { type: 'aiagent-capabilities' }, { timeoutMs: 20_000 });
      const body = capability.body as { ok?: boolean; result?: { userSessionReferenceFork?: number; userSessionReferences?: number }; error?: string } | null;
      frozenFork = body?.result?.userSessionReferenceFork === 1;
      const legacyWithoutUser = reservation.mappings.length === 0 && body?.result?.userSessionReferences !== 1;
      if (!capability.ok || body?.ok !== true || (body.result?.userSessionReferenceFork !== 1 && !legacyWithoutUser)) {
        return NextResponse.json({ ok: false, error: body?.error || '安全 Fork 用户会话资料需要升级 weacon-agent', retryable: false }, { status: 409 });
      }
    }
  } catch (error) {
    const invalid = error instanceof Error && 'code' in error && error.code === 'FORK_USER_REFERENCE_INVALID';
    return NextResponse.json({ ok: false, error: error instanceof Error ? error.message : 'Fork 资料预登记失败', retryable: !invalid }, { status: 409 });
  }
  const resourceMappings = (await listChatResourceIds(found.chat.owner_sso_id, found.chat.chat_id)).map((sourceResourceId) => ({
    sourceResourceId,
    targetResourceId: forkIdentity(requestId, newChatId, sourceResourceId),
  }));
  const dispatched = await dispatchAction(found.task.agent_id, {
    type: 'chat-session-transfer',
    payload: {
      operation: 'fork-native',
      chatId: found.chat.chat_id,
      newChatId,
      taskId: found.task.task_id,
      sessionId: found.chat.session_id,
      newSessionId,
      provider: found.chat.provider,
      resourceMappings,
      ...(reservation ? { userReferenceMappings: reservation.mappings } : {}),
    },
  }, { timeoutMs: 120_000 });
  const agentBody = dispatched.body as { ok?: boolean; type?: string; error?: string; result?: { snapshotVersion?: number; resourceMappings?: typeof resourceMappings; userReferenceMappings?: ForkUserReferenceMapping[] } } | null;
  if (!dispatched.ok || agentBody?.ok !== true) {
    const error = agentBody?.error === 'chat-session-transfer: active chat cannot be forked'
      ? '当前开发机 Agent 尚不支持运行中 Fork，请升级 weacon-agent'
      : agentBody?.error || 'DevBox fork 结果暂未确认，请重试以恢复同一次 Fork';
    return NextResponse.json({ ok: false, error, retryable: agentBody?.type !== 'chat-session-transfer' }, { status: 502 });
  }
  if (frozenFork && (agentBody.result?.snapshotVersion !== 1 || !Array.isArray(agentBody.result.userReferenceMappings))) {
    return NextResponse.json({ ok: false, error: 'Fork 快照尚未确认完成，请重试恢复同一次 Fork', retryable: true }, { status: 503 });
  }
  try {
    await commitForkedChat({
      chatId: newChatId, sessionId: newSessionId, source: found.chat,
      agentChatActor: found.chat.chat_kind === 'agent-chat' ? identity : undefined,
      // A recovered snapshot keeps the attachment mapping captured on its first
      // request, even if the source conversation has since uploaded more files.
      mappings: agentBody.result?.snapshotVersion === 1 ? agentBody.result.resourceMappings ?? [] : resourceMappings,
      userReferenceMappings: agentBody.result?.userReferenceMappings ?? [],
      userReferencesReserved: reservation !== null,
    });
  } catch (error) {
    const invalid = error instanceof Error && 'code' in error && error.code === 'FORK_USER_REFERENCE_INVALID';
    return NextResponse.json({ ok: false, error: invalid ? error.message : '会话快照已准备好，平台记录保存失败，请重试恢复', retryable: !invalid }, { status: invalid ? 409 : 503 });
  }
  return NextResponse.json({ ok: true, chatId: newChatId });
}

export async function DELETE(req: Request, { params: routeParams }: { params: Promise<{ chatId: string }> }) {
  const params = await routeParams;
  const identity = await identityOr401();
  if (!identity) return NextResponse.json({ ok: false, error: '未登录' }, { status: 401 });
  const found = await context(identity.ssoId, params.chatId);
  if (!found) return NextResponse.json({ ok: false, error: 'chat not found' }, { status: 404 });
  if (found.chat.chat_kind === 'temporary-chat') return NextResponse.json({ ok: false, error: '请使用侧栏新建操作替换临时对话' }, { status: 409 });
  const raw = await req.text();
  let confirmation: string | undefined;
  if (raw) {
    let input: { confirmation?: unknown } | null;
    try { input = JSON.parse(raw) as typeof input; }
    catch { input = null; }
    if (typeof input?.confirmation !== 'string' || !/^[a-f0-9]{64}$/.test(input.confirmation)) {
      return NextResponse.json({ ok: false, error: '删除确认无效，请重新确认' }, { status: 400 });
    }
    confirmation = input.confirmation;
  }
  if (found.chat.running && found.chat.chat_kind !== 'local-chat') {
    return NextResponse.json({ ok: false, error: '请先终止正在运行的对话' }, { status: 409 });
  }
  const service = await import('@/module/tasks/chat-tree-deletion');
  try {
    if (found.chat.chat_kind === 'local-chat') {
      if (confirmation) service.checkLocalChatDeletionConfirmation(identity.ssoId, found, confirmation);
      const hidden = await (await import('@/module/local-chats')).hideLocalChat(found.chat.owner_sso_id, found.chat.chat_id);
      const deleted = confirmation && hidden ? { deletedChatIds: [found.chat.chat_id] } : {};
      return NextResponse.json({ ok: hidden, hidden, ...deleted }, { status: hidden ? 200 : 404 });
    }
    const deletedChatIds = await service.deleteChatTree(identity.ssoId, found, confirmation,
      (target) => removeNativeChat(target, confirmation !== undefined));
    return NextResponse.json(confirmation ? { ok: true, deletedChatIds } : { ok: true });
  } catch (error) {
    if (error instanceof service.ChatTreeDeletionError) {
      const deleted = error.deletedChatIds.length ? { deletedChatIds: error.deletedChatIds } : {};
      return NextResponse.json({ ok: false, error: error.message, ...deleted }, { status: error.status });
    }
    return NextResponse.json({ ok: false, error: '删除未完成，请重新确认后重试' }, { status: 502 });
  }
}

async function removeNativeChat(found: ChatDeletionTarget, requireReceipt: boolean): Promise<void> {
  const deletion = await import('@/module/tasks/user-session-reference-lifecycle');
  const antigravity = found.chat.provider === 'antigravity';
  // Native preflight can reject an Antigravity delete without modifying the Chat.
  // Fence new references now and let deleteChatById schedule cleanup after confirmation.
  const deletionAttempt = await deletion.beginUserReferenceChatDeletion(found.chat.chat_id, { deferReferenceCleanup: antigravity });
  const dispatched = await dispatchAction(found.task.agent_id, {
    type: 'chat-session-transfer',
    payload: {
      operation: 'delete-native',
      chatId: found.chat.chat_id,
      taskId: found.task.task_id,
      sessionId: found.chat.session_id,
      provider: found.chat.provider,
    },
  }, antigravity ? { timeoutMs: 60_000 } : undefined);
  const agentBody = dispatched.body as { ok?: boolean; type?: string; error?: string; code?: string;
    result?: { chatId?: string; deleted?: boolean } } | null;
  const nativeDeletionConfirmed = agentBody?.result?.deleted === true && agentBody.result.chatId === found.chat.chat_id;
  if (!dispatched.ok || agentBody?.ok !== true || ((antigravity || requireReceipt) && !nativeDeletionConfirmed)) {
    const agentRejected = agentBody?.type === 'chat-session-transfer' && agentBody.ok === false;
    const active = agentRejected && agentBody.error === 'chat-session-transfer: active chat cannot be deleted';
    const oldAgent = antigravity && agentRejected && agentBody.error === 'chat-session-transfer: invalid provider';
    const antigravityRejectedBeforeCleanup = antigravity && agentRejected && (
      agentBody.code === 'ANTIGRAVITY_DELETE_UNSUPPORTED' || agentBody.code === 'ANTIGRAVITY_DELETE_SCOPE_MISMATCH'
      || agentBody.code === 'ANTIGRAVITY_DELETE_REJECTED'
    );
    if (dispatched.notDispatched || active || oldAgent || antigravityRejectedBeforeCleanup) {
      await deletion.restoreUserReferenceChatAfterRejectedDeletion(found.chat.chat_id, deletionAttempt);
    }
    const error = oldAgent ? '请升级开发机的 weacon-agent 后再删除 Antigravity 对话'
      : agentBody?.error || (antigravity || requireReceipt ? 'DevBox 删除结果未确认，可重试' : 'DevBox 删除失败');
    const status = ((antigravity || requireReceipt) && active) || oldAgent || antigravityRejectedBeforeCleanup ? 409 : 502;
    const { ChatTreeDeletionError } = await import('@/module/tasks/chat-tree-deletion');
    throw new ChatTreeDeletionError(error, status);
  }
  try {
    await deleteChatById(found.chat.chat_id, { expectedSessionId: found.chat.session_id });
  } catch (error) {
    if (error instanceof ChatChangedDuringDeletionError) {
      const { ChatTreeDeletionError } = await import('@/module/tasks/chat-tree-deletion');
      throw new ChatTreeDeletionError(error.message, 409);
    }
    throw error;
  }
}
