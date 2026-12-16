import { chatRequestIdentity } from '@/module/tasks/chat-request-identity';
import { randomUUID } from 'node:crypto';
import { NextResponse } from 'next/server';
import { cookies } from 'next/headers';
import { SESSION_COOKIE_NAME, parseSession } from '@/module/auth';
import { dispatchAction } from '@/module/agents/registry';
import { stopWithSubagentInjectionsPaused } from '@/module/tasks/subagent-injection-control';
import { getInteractiveChatContext, invalidateClaudeOptions } from '@/module/tasks/claude';
import { chatSettings, getInteractiveAppServerContext, queryAppServerOptions } from '@/module/tasks/app-server';
import { providerAction } from '@/module/tasks/providers';
import { resolveCodexModelSelection } from '@/module/tasks/codex-model-settings';
import { resolveTraeXModelSelection } from '@/module/tasks/traex-model-settings';
import { resolveAntigravityModelSelection } from '@/module/tasks/antigravity-model-settings';
import { withChatPreferenceLock } from '@/module/tasks/chat-preference-lock';
import { saveDshPlanPreference } from '@/module/tasks/native-chat-mode';
import { createChat, updateChatSettings, type ChatSettings } from '@/module/tasks/registry';
import { cancelInactiveRunningChatMessage } from '@/module/tasks/chat-message-queue';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const AGENT_COMMANDS = new Set(['goal', 'compact', 'review', 'stop']);
const CLAUDE_PERMISSION_MODES = new Set(['fullAccess', 'acceptEdits', 'auto', 'manual', 'plan']);

export async function POST(req: Request, { params: routeParams }: { params: Promise<{ chatId: string }> }) {
  const params = await routeParams;
  const identity = await chatRequestIdentity(req, async () => {
    const token = (await cookies()).get(SESSION_COOKIE_NAME)?.value;
    return token ? parseSession(token) : null;
  });
  if (!identity) return NextResponse.json({ ok: false, error: '未登录' }, { status: 401 });
  try {
    const body = (await req.json().catch(() => ({}))) as { command?: string; args?: Record<string, unknown>; cwdRepo?: string; cwdPath?: string };
    const command = String(body.command ?? '').replace(/^\//, '').trim();
    const context = await getInteractiveChatContext(identity.ssoId, params.chatId);
    if (context.chat.chat_kind === 'temporary-chat' && command === 'new') {
      return NextResponse.json({ ok: false, error: '请使用侧栏的新建对话按钮替换临时会话' }, { status: 409 });
    }
    if (context.chat.chat_kind === 'local-chat') return (await import('@/module/local-chats/access')).localReadOnlyResponse(context.chat)!;
    if (context.chat.provider === 'claude-code') {
      if (!['stop', 'model', 'effort', 'plan', 'permission-mode', 'compact'].includes(command)) {
        return NextResponse.json({ ok: false, error: `unsupported Claude command: ${command}` }, { status: 400 });
      }
      if (command === 'compact' && !context.chat.session_id) {
        return NextResponse.json({ ok: false, error: '/compact requires an initialized Claude session' }, { status: 409 });
      }
      if (['model', 'effort'].includes(command) && context.chat.viewer_access === 'collaborator') {
        return NextResponse.json({ ok: false, error: '协同会话中不能切换模型或推理强度' }, { status: 403 });
      }
      if (command === 'effort' && (typeof body.args?.effort !== 'string' || !body.args.effort.trim())) {
        return NextResponse.json({ ok: false, error: '请选择有效的 Claude 推理强度' }, { status: 400 });
      }
      if (command === 'plan' || command === 'permission-mode') {
        const current = chatSettings(context.chat.settings_json);
        const currentMode = current.claudePermissionMode
          ?? (current.collaborationMode === 'plan' ? 'plan' : 'fullAccess');
        const requestedMode = command === 'permission-mode' ? String(body.args?.mode ?? '') : '';
        if (command === 'permission-mode' && !CLAUDE_PERMISSION_MODES.has(requestedMode)) {
          return NextResponse.json({ ok: false, error: `unsupported Claude permission mode: ${requestedMode}` }, { status: 400 });
        }
        const nextMode = command === 'plan'
          ? currentMode === 'plan'
            ? current.claudePreviousPermissionMode ?? 'fullAccess'
            : 'plan'
          : requestedMode as NonNullable<ChatSettings['claudePermissionMode']>;
        const next: ChatSettings = {
          ...current,
          claudePermissionMode: nextMode,
          ...(nextMode === 'plan'
            ? currentMode === 'plan' ? {} : { claudePreviousPermissionMode: currentMode }
            : { claudePreviousPermissionMode: nextMode }),
        };
        await updateChatSettings(context.chat.owner_sso_id, context.chat.chat_id, next);
        return NextResponse.json({ ok: true, command, settings: next });
      }
      if (command === 'stop' && !context.chat.session_id) {
        return NextResponse.json({ ok: false, error: '/stop requires an initialized Claude session' }, { status: 409 });
      }
      const settings = chatSettings(context.chat.settings_json);
      const featureChat = context.chat.chat_kind === 'feature-chat';
      const sendCommand = () => dispatchAction(context.task.agent_id, {
        type: 'task-chat-send',
        payload: {
          operation: 'command',
          taskId: context.task.task_id,
          chatId: context.chat.chat_id,
          sessionId: context.chat.session_id,
          cwdRepo: featureChat ? undefined : settings.cwdRepo ?? body.cwdRepo,
          cwdPath: featureChat ? '.' : settings.cwdPath ?? body.cwdPath,
          command,
          args: body.args,
        },
      });
      const dispatch = command === 'stop'
        ? await stopWithSubagentInjectionsPaused(context.chat.chat_id, sendCommand)
        : command === 'effort'
        ? await withChatPreferenceLock(context.chat.chat_id, sendCommand)
        : await sendCommand();
      const agentBody = (dispatch.body ?? {}) as { ok?: boolean; result?: unknown; error?: string };
      const legacyNoActive = command === 'stop' && agentBody.error?.includes('no active Claude turn') === true;
      const ok = dispatch.ok && agentBody.ok === true || legacyNoActive;
      const agentResult = agentBody.result as { interrupted?: unknown } | undefined;
      const confirmedInactive = command === 'stop' && (legacyNoActive || agentResult?.interrupted === false);
      const reconciled = confirmedInactive
        ? await cancelInactiveRunningChatMessage(context.chat.owner_sso_id, context.chat.chat_id)
        : false;
      if (ok && ['model', 'effort'].includes(command)) invalidateClaudeOptions(context.task.agent_id, context.chat.chat_id);
      return NextResponse.json({
        ok,
        command,
        actionId: dispatch.actionId,
        result: agentBody.result ?? (legacyNoActive ? { command, interrupted: false, reason: 'not-active' } : undefined),
        reconciled,
        error: ok ? undefined : agentBody.error,
      }, { status: legacyNoActive ? 200 : dispatch.status });
    }
    const { chat, task } = await getInteractiveAppServerContext(identity.ssoId, params.chatId);
    if (chat.chat_kind === 'local-chat') return (await import('@/module/local-chats/access')).localReadOnlyResponse(chat)!;
    const featureChat = chat.chat_kind === 'feature-chat';
    if (chat.provider === 'antigravity' && !['model', 'skills', 'new', 'stop'].includes(command)) return NextResponse.json({ ok: false, error: `unsupported Antigravity command: ${command}` }, { status: 400 });
    if (command === 'model' || command === 'plan') {
      return await withChatPreferenceLock(chat.chat_id, async () => {
        // Model and collaboration mode belong to this chat/thread. Any operator
        // who may continue the current collaborative chat may change them; the
        // update remains scoped to this chat_id and never touches provider-global
        // configuration or another chat.
        const latest = await getInteractiveAppServerContext(identity.ssoId, params.chatId);
        const current = chatSettings(latest.chat.settings_json);
        if (command === 'model' && current.codexApi) return NextResponse.json({ ok: false, code: 'SOURCE_SWITCH_REQUIRED', error: '个人 API 会话请通过模型面板切换；跨来源需要摘要新建对话' }, { status: 409 });
        let modelSelection: { model: string; effort: string; modelProviderId?: string } | undefined;
        if (command === 'model') {
          const options = await queryAppServerOptions(
            identity.ssoId,
            params.chatId,
            featureChat ? undefined : current.cwdRepo ?? body.cwdRepo,
            featureChat ? '.' : current.cwdPath ?? body.cwdPath,
          );
          try {
            if (chat.provider === 'codex') modelSelection = resolveCodexModelSelection(options.models, body.args);
            else if (chat.provider === 'traex') modelSelection = resolveTraeXModelSelection(options.models, body.args);
            else if (chat.provider === 'antigravity') modelSelection = resolveAntigravityModelSelection(options.models, body.args);
            else if (chat.provider === 'dsh') {
              const model = (options.models as Array<{id: string; supportedReasoningEfforts?: Array<{reasoningEffort: string}>}>).find(item => item.id === body.args?.model);
              if (!model) throw new Error(`${chat.provider} 模型已不可用`);
              const effort = String(body.args?.effort ?? '');
              if (effort && !model.supportedReasoningEfforts?.some(item => item.reasoningEffort === effort)) throw new Error(`${chat.provider} 推理强度不受支持`);
              modelSelection = { model: model.id, effort };
            }
            else throw new Error(`unsupported ${chat.provider} command: model`);
          } catch (error) {
            return NextResponse.json({ ok: false, error: error instanceof Error ? error.message : String(error) }, { status: 400 });
          }
        }
        const requestedCollaborationMode = body.args?.mode === 'default' || body.args?.mode === 'plan'
          ? body.args.mode
          : null;
        const next: ChatSettings = command === 'model'
          ? {
              ...current,
              ...modelSelection,
            }
          : {
              ...current,
              collaborationMode: requestedCollaborationMode
                ?? (current.collaborationMode === 'plan' ? 'default' : 'plan'),
            };
        if (chat.provider === 'dsh' && command === 'plan') {
          next.dshPlanRevision = await saveDshPlanPreference(chat.owner_sso_id, chat.chat_id, next.collaborationMode!);
        } else await updateChatSettings(chat.owner_sso_id, chat.chat_id, next);
        return NextResponse.json({ ok: true, command, settings: next });
      });
    }
    if (command === 'skills') return NextResponse.json({ ok: true, command, ui: 'skills' });
    if (command === 'new') {
      if (chat.chat_kind === 'temporary-chat') return NextResponse.json({ ok: false, error: '请使用侧栏的新建对话按钮' }, { status: 409 });
      if (chat.viewer_access !== 'owner') {
        return NextResponse.json({ ok: false, error: '协同会话中不能新建对话' }, { status: 403 });
      }
      const newChatId = randomUUID();
      await createChat({
        chatId: newChatId,
        taskId: task.task_id,
        ownerSsoId: chat.owner_sso_id,
        provider: chat.provider,
        chatKind: chat.chat_kind,
      });
      return NextResponse.json({ ok: true, command, chatId: newChatId });
    }
    if (!AGENT_COMMANDS.has(command) || (['traex', 'dsh'].includes(chat.provider) && !['stop', 'compact'].includes(command))) {
      return NextResponse.json({ ok: false, error: `unsupported ${chat.provider} command: ${command}` }, { status: 400 });
    }
    if (!chat.session_id && !(chat.provider === 'antigravity' && command === 'stop')) return NextResponse.json({ ok: false, error: `/${command} requires an initialized ${chat.provider} thread` }, { status: 409 });
    const sendCommand = () => dispatchAction(task.agent_id, {
      type: providerAction(chat.provider),
      payload: {
        operation: 'command',
        taskId: task.task_id,
        chatId: chat.chat_id,
        sessionId: chat.session_id,
        cwdRepo: featureChat ? undefined : chatSettings(chat.settings_json).cwdRepo ?? body.cwdRepo,
        cwdPath: featureChat ? '.' : chatSettings(chat.settings_json).cwdPath ?? body.cwdPath,
        command,
        args: body.args,
        ...(chat.provider === 'dsh' ? { settings: chatSettings(chat.settings_json), resume: true, fullAccess: false } : {}),
      },
    });
    const dispatch = command === 'stop'
      ? await stopWithSubagentInjectionsPaused(chat.chat_id, sendCommand)
      : await sendCommand();
    const agentBody = (dispatch.body ?? {}) as { ok?: boolean; result?: unknown; error?: string };
    const legacyNoActive = command === 'stop' && agentBody.error?.includes('no active Codex turn') === true;
    const ok = dispatch.ok && agentBody.ok === true || legacyNoActive;
    const agentResult = agentBody.result as { interrupted?: unknown } | undefined;
    const confirmedInactive = command === 'stop' && (legacyNoActive || agentResult?.interrupted === false);
    const reconciled = confirmedInactive
      ? await cancelInactiveRunningChatMessage(chat.owner_sso_id, chat.chat_id)
      : false;
    return NextResponse.json({
      ok,
      command,
      actionId: dispatch.actionId,
      result: agentBody.result ?? (legacyNoActive ? { command, interrupted: false, reason: 'not-active' } : undefined),
      reconciled,
      error: ok ? undefined : agentBody.error,
    }, { status: legacyNoActive ? 200 : dispatch.status });
  } catch (err) {
    return NextResponse.json({ ok: false, error: err instanceof Error ? err.message : String(err) }, { status: 500 });
  }
}
