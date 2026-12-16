import { NextResponse } from 'next/server';
import { dispatchAction, getAgent } from '@/module/agents/registry';
import { getBoundAuthForAgent } from '@/module/devbox/keys';
import { getChatById, getTaskForChatOwner } from '@/module/tasks/registry';
import { chatSettings } from '@/module/tasks/app-server';
import { providerAction } from '@/module/tasks/providers';
import { subagentFullAccess } from '@/module/tasks/subagent-policy';
import { getSubagentRunByChatId } from '@/module/tasks/subagent-runs';
import { reserveSubagentTurn, finishSubagentTurn, markSubagentTurnDispatched, getSubagentTurnByAction } from '@/module/tasks/subagent-turns';
import { ensureSubagentNotificationSchema } from '@/module/rds/schema';
import { getSubagentEnabled } from '@/module/auth/user-settings';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(req: Request) {
  try {
    const auth = req.headers.get('authorization') ?? '';
    const bearer = auth.toLowerCase().startsWith('bearer ') ? auth.slice(7).trim() : '';
    if (!bearer) return NextResponse.json({ ok: false, error: 'missing bearer' }, { status: 401 });
    const body = await req.json().catch(() => ({})) as Record<string, unknown>;
    const mainChatId = typeof body.mainChatId === 'string' ? body.mainChatId.trim() : '';
    const subagentId = typeof body.subagentId === 'string' ? body.subagentId.trim() : '';
    const prompt = typeof body.prompt === 'string' ? body.prompt.trim() : '';
    const requestId = typeof body.requestId === 'string' ? body.requestId.toLowerCase() : '';
    if (!mainChatId || !subagentId || !prompt || !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(requestId)) {
      return NextResponse.json({ ok: false, error: 'mainChatId, subagentId, prompt and UUID requestId are required' }, { status: 400 });
    }
    const main = await getChatById(mainChatId);
    if (!main) return NextResponse.json({ ok: false, error: 'main chat not found' }, { status: 404 });
    if (main.chat_kind === 'temporary-chat') return NextResponse.json({ ok: false, error: '临时对话不支持独立平台子会话' }, { status: 409 });
    if (main.parent_chat_id) return NextResponse.json({ ok: false, error: 'nested subagent resume is not allowed' }, { status: 409 });
    const task = await getTaskForChatOwner(main.owner_sso_id, main.task_id);
    if (!task) return NextResponse.json({ ok: false, error: 'task not found' }, { status: 404 });
    if (await getBoundAuthForAgent(task.agent_id) !== bearer) return NextResponse.json({ ok: false, error: 'unauthorized for this chat' }, { status: 403 });
    if (!await getSubagentEnabled(main.owner_sso_id)) return NextResponse.json({ ok: false, error: 'subagent is disabled for this user' }, { status: 403 });
    if (task.archived_at) return NextResponse.json({ ok: false, error: 'task is archived' }, { status: 409 });
    const child = await getChatById(subagentId);
    const original = await getSubagentRunByChatId(subagentId);
    if (!child || !original || child.parent_chat_id !== mainChatId || original.main_chat_id !== mainChatId
      || child.task_id !== main.task_id || original.main_task_id !== main.task_id
      || child.owner_sso_id !== main.owner_sso_id || original.owner_sso_id !== main.owner_sso_id) {
      return NextResponse.json({ ok: false, error: 'subagent_not_found' }, { status: 404 });
    }
    if (!child.session_id) return NextResponse.json({ ok: false, error: 'subagent_session_missing' }, { status: 409 });
    const agent = await getAgent(task.agent_id);
    if (!agent) return NextResponse.json({ ok: false, error: 'agent not found' }, { status: 404 });
    const capability = await dispatchAction(task.agent_id, { type: 'aiagent-capabilities' }, { timeoutMs: 8_000 });
    if (!capability.ok) return NextResponse.json({ ok: false, error: (capability.body as { error?: string } | null)?.error || 'Agent capability probe unavailable' }, { status: capability.status });
    if ((capability.body as { result?: { subchatResume?: number } } | null)?.result?.subchatResume !== 1) {
      return NextResponse.json({ ok: false, error: 'update weacon-agent to use resume_subagent' }, { status: 409 });
    }
    // Refuse before dispatch if a confirmed started callback cannot be durably queued.
    await ensureSubagentNotificationSchema();
    const actionId = `subagent-resume-${requestId}`;
    const reserved = await reserveSubagentTurn({ runId: requestId, actionId, subagentChatId: subagentId, mainChatId, taskId: main.task_id, ownerSsoId: main.owner_sso_id, prompt });
    if (!reserved.created) {
      return NextResponse.json({ ok: reserved.turn.status !== 'rejected', subagentId, runId: requestId, requestId,
        status: reserved.turn.status, ...(['failed', 'rejected'].includes(reserved.turn.status) ? { error: reserved.turn.answer } : {}) });
    }
    if (agent.active_chats?.includes(subagentId)) {
      await finishSubagentTurn(requestId, 'rejected', 'subagent_busy', true);
      return NextResponse.json({ ok: false, error: 'subagent_busy', subagentId, runId: requestId }, { status: 409 });
    }
    const settings = { ...chatSettings(child.settings_json) };
    const permission = body.permissions && typeof body.permissions === 'object' ? body.permissions as { fullAccess?: boolean; settings?: unknown } : null;
    const parentSettings = permission ? chatSettings(permission.settings) : chatSettings(main.settings_json);
    const restrictedClaude = main.provider === 'claude-code' && parentSettings.claudePermissionMode
      && parentSettings.claudePermissionMode !== 'fullAccess';
    const parentFullAccess = (permission ? permission.fullAccess !== false : subagentFullAccess(main))
      && !(child.provider !== main.provider && restrictedClaude);
    const plan = parentSettings.collaborationMode === 'plan' || parentSettings.claudePermissionMode === 'plan'
      || settings.collaborationMode === 'plan' || settings.claudePermissionMode === 'plan';
    const fullAccess = parentFullAccess && subagentFullAccess(child) && !plan;
    if (plan) settings.collaborationMode = 'plan';
    if (child.provider === 'claude-code') {
      if (plan) settings.claudePermissionMode = 'plan';
      else if (!fullAccess || (parentSettings.claudePermissionMode && parentSettings.claudePermissionMode !== 'fullAccess')) settings.claudePermissionMode = 'manual';
    }
    const dispatch = await dispatchAction(task.agent_id, {
      type: providerAction(child.provider),
      payload: { operation: 'turn', taskId: main.task_id, chatId: subagentId, sessionId: child.session_id,
        text: prompt, resume: true, cwdRepo: settings.cwdRepo, cwdPath: settings.cwdPath ?? '.', settings,
        fullAccess, subagentEnabled: false, subagentRequestId: requestId },
    }, { timeoutMs: 8_000, actionId });
    if (!dispatch.ok) {
      const error = (dispatch.body as { error?: string; ok?: boolean } | null)?.error || 'subagent resume dispatch failed';
      // Only a definite pre-transport refusal or an explicit Agent rejection proves non-acceptance.
      const reply = dispatch.body as { ok?: boolean; result?: { acceptance?: string } } | null;
      const rejected = dispatch.notDispatched || (reply?.ok === false && reply.result?.acceptance !== 'unknown');
      if (rejected) await finishSubagentTurn(requestId, 'rejected', error, true);
      const settled = await getSubagentTurnByAction(subagentId, actionId);
      if (settled && (settled.status === 'done' || settled.status === 'failed' || settled.status === 'dispatched')) {
        return NextResponse.json({ ok: true, subagentId, runId: requestId, requestId, status: settled.status });
      }
      return NextResponse.json({ ok: !rejected, subagentId, runId: requestId, requestId, status: rejected ? 'rejected' : 'unknown', error }, { status: rejected ? 409 : 202 });
    }
    await markSubagentTurnDispatched(requestId);
    return NextResponse.json({ ok: true, subagentId, runId: requestId, requestId, status: 'dispatched' });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const status = ['subagent_busy', 'request_id_conflict'].includes(message) ? 409 : message === 'subagent_not_found' ? 404 : 500;
    return NextResponse.json({ ok: false, error: message }, { status });
  }
}
