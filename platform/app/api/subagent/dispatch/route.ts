import { NextResponse } from 'next/server';
import { randomUUID } from 'node:crypto';
import { dispatchAction, getAgent } from '@/module/agents/registry';
import { getBoundAuthForAgent } from '@/module/devbox/keys';
import { withWeaconTransaction } from '@/module/rds';
import { createChat, getChatById, getTaskForChatOwner, getTaskRequirementPrompt, updateChatSession,
  type TaskChatRow, type TaskRow } from '@/module/tasks/registry';
import { chatSettings } from '@/module/tasks/app-server';
import { buildWeaconChatContextSystemPrompt } from '@/module/tasks/chat-context-prompt';
import { insertChatCreationLink, isChatTreeDeletionActive } from '@/module/tasks/chat-creation-links';
import { verifiedSourceMessageId } from '@/module/tasks/chat-message-attributions';
import { isChatProvider, providerAction } from '@/module/tasks/providers';
import { subagentFullAccess } from '@/module/tasks/subagent-policy';
import { createSubagentRun, markSubagentRunFailed, updateSubagentSession } from '@/module/tasks/subagent-runs';
import { getSubagentEnabled } from '@/module/auth/user-settings';
import { apiModelAlias } from '@/module/codex-api/types';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const TURN_ID = /^[A-Za-z0-9_-]{1,64}$/;

function matchingSourceTurn(value: unknown, chat: TaskChatRow) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return;
  const { taskId, chatId, provider, actionId, messageId } = value as Record<string, unknown>;
  if (taskId !== chat.task_id || chatId !== chat.chat_id || provider !== chat.provider
    || typeof actionId !== 'string' || !TURN_ID.test(actionId)
    || typeof messageId !== 'string' || !TURN_ID.test(messageId)) return;
  return { chatId: chat.chat_id, actionId, messageId };
}

// POST /api/subagent/dispatch — 由开发机上的 weacon-subagent MCP server 调用。
//
// main agent 调用 dispatch_subagent，resident weacon-agent 将请求转发到这里。
// Platform 在同一事务内创建子对话、运行记录和创建关系，再派发首轮并返回 subagentId。
// 子对话结果由 /api/callback 的 chat-done 分支作为新 user turn 注入主对话。
//
// 鉴权：不是浏览器 session。Provider MCP 只持有 Task/Chat scoped 的本机 opaque token；
// resident weacon-agent 校验 token 后，才用不暴露给 Provider 的 bound key Bearer 到这里。
// 这里继续校验该 key 确属 mainChat 所在 task 的 agent，杜绝伪造归属；mainChatId 也由
// resident agent 从 token 解出，不由 main agent 决定。
export async function POST(req: Request) {
  try {
    const auth = req.headers.get('authorization') ?? '';
    const bearer = auth.toLowerCase().startsWith('bearer ') ? auth.slice(7).trim() : '';
    if (!bearer) return NextResponse.json({ ok: false, error: 'missing bearer' }, { status: 401 });

    const body = (await req.json().catch(() => ({}))) as { mainChatId?: string; prompt?: string; label?: string; provider?: unknown;
      permissions?: { fullAccess?: boolean; settings?: Record<string, unknown> }; sourceTurn?: unknown };
    const mainChatId = String(body.mainChatId ?? '').trim();
    const prompt = String(body.prompt ?? '').trim();
    const label = typeof body.label === 'string' ? body.label.trim().slice(0, 255) : '';
    if (!mainChatId) return NextResponse.json({ ok: false, error: 'missing mainChatId' }, { status: 400 });
    if (!prompt) return NextResponse.json({ ok: false, error: 'missing prompt' }, { status: 400 });
    if (body.provider !== undefined && (!isChatProvider(body.provider) || body.provider === 'antigravity')) {
      return NextResponse.json({ ok: false, error: 'invalid subagent provider' }, { status: 400 });
    }

    const mainChat = await getChatById(mainChatId);
    if (!mainChat) return NextResponse.json({ ok: false, error: 'main chat not found' }, { status: 404 });
    // subagent 不得再派发 subagent：一个 subagent chat（parent_chat_id 非空）不能作为 main。
    if (mainChat.parent_chat_id) {
      return NextResponse.json({ ok: false, error: 'nested subagent dispatch is not allowed' }, { status: 409 });
    }

    const task = await getTaskForChatOwner(mainChat.owner_sso_id, mainChat.task_id);
    if (!task) return NextResponse.json({ ok: false, error: 'task not found' }, { status: 404 });

    // 校验 Bearer 属于 mainChat 所在 task 的 agent（防伪造归属）。
    const agentAuth = await getBoundAuthForAgent(task.agent_id);
    if (!agentAuth || agentAuth !== bearer) {
      return NextResponse.json({ ok: false, error: 'unauthorized for this chat' }, { status: 403 });
    }
    if (mainChat.provider === 'antigravity') return NextResponse.json({ ok: false, error: 'Antigravity 平台 Subchat 尚未开放' }, { status: 409 });
    if (mainChat.chat_kind === 'local-chat') return (await import('@/module/local-chats/access')).localReadOnlyResponse(mainChat)!;
    if (mainChat.chat_kind === 'temporary-chat') return NextResponse.json({ ok: false, error: '临时对话不支持创建独立平台子会话' }, { status: 409 });
    const agent = await getAgent(task.agent_id);
    if (!agent) return NextResponse.json({ ok: false, error: 'agent not found' }, { status: 404 });

    // 双保险：owner 未开启 subagent 能力则拒绝（理论上没开关就挂不到这个 tool）。
    if (!(await getSubagentEnabled(mainChat.owner_sso_id))) {
      return NextResponse.json({ ok: false, error: 'subagent is disabled for this user' }, { status: 403 });
    }

    const provider = body.provider ?? mainChat.provider;
    const parentSettings = body.permissions?.settings ? chatSettings(body.permissions.settings) : chatSettings(mainChat.settings_json);
    const plan = parentSettings.collaborationMode === 'plan' || parentSettings.claudePermissionMode === 'plan';
    const restrictedClaude = mainChat.provider === 'claude-code' && parentSettings.claudePermissionMode
      && parentSettings.claudePermissionMode !== 'fullAccess';
    const fullAccess = (body.permissions ? body.permissions.fullAccess !== false : subagentFullAccess(mainChat))
      && !plan && !(provider !== mainChat.provider && restrictedClaude);
    // Model names, reasoning effort and runtime metadata belong to their source provider.
    const settings = provider === mainChat.provider ? { ...parentSettings } : {
      cwdRepo: parentSettings.cwdRepo,
      cwdPath: parentSettings.cwdPath,
      collaborationMode: parentSettings.collaborationMode,
    };
    // The source and billing owner remain server-owned even when the broker
    // sends the native upstream model ID in its permission snapshot.
    if (provider === 'codex' && provider === mainChat.provider) {
      const binding = parentSettings.codexApi;
      settings.codexApi = binding;
      if (binding) settings.model = apiModelAlias(binding);
      delete settings.codexApiSummary;
    }
    if (plan) settings.collaborationMode = 'plan';
    if (provider === 'claude-code' && provider !== mainChat.provider) {
      settings.claudePermissionMode = plan ? 'plan' : fullAccess ? 'fullAccess' : 'manual';
    }
    const subagentChatId = randomUUID();
    const subagentSessionId = provider === 'claude-code' || provider === 'pi' || provider === 'dsh' ? randomUUID() : null;
    const title = label || Array.from(prompt).slice(0, 60).join('') || 'Subagent';
    const child = {
      chatId: subagentChatId,
      taskId: mainChat.task_id,
      ownerSsoId: mainChat.owner_sso_id,
      provider,
      title,
      parentChatId: mainChatId,
      chatKind: mainChat.chat_kind === 'agent-chat' ? 'task-chat' : mainChat.chat_kind,
      settings: { ...settings, subagentFullAccess: fullAccess, subagentDispatchActionId: `subagent-dispatch-${subagentChatId}` },
    } satisfies Parameters<typeof createChat>[0];
    const sourceTurn = matchingSourceTurn(body.sourceTurn, mainChat);

    const created = await withWeaconTransaction(async tx => {
      // Serialize with Task and Chat deletion before publishing a new child.
      const liveTask = await tx.queryOne<Pick<TaskRow, 'agent_id' | 'status'>>(
        'SELECT agent_id, status FROM weacon_tasks WHERE task_id = ? FOR UPDATE', [mainChat.task_id]);
      if (!liveTask || liveTask.agent_id !== task.agent_id || liveTask.status === 'deleting') return false;
      const liveMain = await tx.queryOne<TaskChatRow>(
        'SELECT * FROM weacon_task_chats WHERE chat_id = ? FOR UPDATE', [mainChatId]);
      if (!liveMain || liveMain.task_id !== mainChat.task_id || liveMain.owner_sso_id !== mainChat.owner_sso_id
        || liveMain.provider !== mainChat.provider || liveMain.chat_kind !== mainChat.chat_kind || liveMain.parent_chat_id
        || isChatTreeDeletionActive(liveMain.settings_json)) return false;

      const sourceMessageId = sourceTurn ? await verifiedSourceMessageId(sourceTurn, tx) : null;
      await createChat(child, tx);
      await createSubagentRun({
        subagentChatId,
        subagentSessionId,
        mainChatId,
        mainSessionId: liveMain.session_id,
        mainTaskId: mainChat.task_id,
        ownerSsoId: mainChat.owner_sso_id,
        label: label || null,
        prompt,
      }, tx);
      await insertChatCreationLink(tx, { sourceChatId: mainChatId, targetChatId: subagentChatId,
        creationKind: 'subagent_dispatch', sourceMessageId });
      return true;
    });
    if (!created) return NextResponse.json({ ok: false, error: 'source chat or task changed during dispatch' }, { status: 409 });

    const dispatch = await dispatchAction(
      task.agent_id,
      {
        type: providerAction(provider),
        payload: {
          operation: 'turn',
          taskId: mainChat.task_id,
          chatId: subagentChatId,
          sessionId: subagentSessionId || undefined,
          text: prompt,
          resume: false,
          cwdRepo: settings.cwdRepo,
          cwdPath: settings.cwdPath ?? '.',
          settings,
          fullAccess,
          // 所有 Provider 的子会话都不挂载派发工具，服务端同时拒绝嵌套。
          subagentEnabled: false,
          requirementSystemPrompt: [
            buildWeaconChatContextSystemPrompt({ chatId: subagentChatId, taskId: mainChat.task_id, provider }),
            await getTaskRequirementPrompt(mainChat.task_id),
          ].filter(Boolean).join('\n\n'),
        },
      },
      { timeoutMs: 120_000, actionId: `subagent-dispatch-${subagentChatId}` },
    );
    if (!dispatch.ok) {
      if (dispatch.status < 500 || (dispatch.body as { ok?: boolean } | null)?.ok === false) await markSubagentRunFailed(subagentChatId);
      return NextResponse.json(
        { ok: false, error: (dispatch.body as { error?: string } | null)?.error || 'dispatch failed' },
        { status: dispatch.status },
      );
    }
    const result = (dispatch.body as { result?: { sessionId?: string } } | null)?.result;
    const actualSessionId = result?.sessionId || subagentSessionId;
    if (actualSessionId) {
      await updateChatSession(subagentChatId, actualSessionId);
      await updateSubagentSession(subagentChatId, actualSessionId);
    }

    return NextResponse.json({ ok: true, subagentId: subagentChatId, status: 'dispatched' });
  } catch (err) {
    return NextResponse.json({ ok: false, error: err instanceof Error ? err.message : String(err) }, { status: 500 });
  }
}
