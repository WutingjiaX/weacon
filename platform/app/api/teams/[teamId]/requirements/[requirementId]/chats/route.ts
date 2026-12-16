import { randomUUID } from 'node:crypto';
import { NextResponse } from 'next/server';
import { dispatchAction, getAgent } from '@/module/agents/registry';
import { getDefaultDevboxAgentId } from '@/module/auth/user-settings';
import { ensureFeatureProviderSessions } from '@/module/tasks/chat-session-transfer';
import { initializeFeatureSessions, markFeatureInitializationFailed } from '@/module/tasks/feature-chat-initialization';
import { createChat, ensureFeatureWorkspaceTask, getFeatureWorkspaceTask, updateTaskStatus } from '@/module/tasks/registry';
import { isChatProvider } from '@/module/tasks/providers';
import { resolveWritableRequirementForTask } from '@/module/teams';
import {
  currentTeamIdentity,
  invalidTeamIdResponse,
  parseTeamId,
  teamActorIds,
  teamErrorResponse,
  unauthorizedTeamResponse,
} from '@/module/teams/http';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

type Context = { params: Promise<{ teamId: string; requirementId: string }> };

// Create a feature-space chat on the user's default DevBox/default AI agent.
// A hidden feature task keeps all existing chat/session isolation machinery reusable.
export async function POST(_request: Request, { params: routeParams }: Context) {
  const params = await routeParams;
  const identity = await currentTeamIdentity();
  if (!identity) return unauthorizedTeamResponse();
  const teamId = parseTeamId(params.teamId);
  const requirementId = parseTeamId(params.requirementId);
  if (!teamId || !requirementId) return invalidTeamIdResponse();

  try {
    const requirement = await resolveWritableRequirementForTask(requirementId, teamActorIds(identity));
    if (requirement.team_id !== teamId) {
      return NextResponse.json({ ok: false, error: '需求与当前团队不匹配' }, { status: 400 });
    }
    const agentId = await getDefaultDevboxAgentId(identity.ssoId);
    if (!agentId) return NextResponse.json({ ok: false, error: '请先设置默认 DevBox' }, { status: 400 });
    const agent = await getAgent(agentId);
    if (!agent || agent.owner_sso_id !== identity.ssoId) {
      return NextResponse.json({ ok: false, error: '默认 DevBox 不存在或不属于当前用户' }, { status: 400 });
    }
    const provider = agent.default_ai_agent_provider;
    if (!provider || !isChatProvider(provider)) {
      return NextResponse.json({ ok: false, error: '请先为默认 DevBox 设置默认 AI Agent' }, { status: 400 });
    }
    const capabilityDispatch = await dispatchAction(
      agentId,
      { type: 'aiagent-capabilities' },
      { affectsCircuitBreaker: false, persist: false },
    );
    const capabilityBody = (capabilityDispatch.body ?? {}) as {
      ok?: boolean;
      error?: string;
      result?: { providers?: Record<string, { available?: boolean }> };
    };
    if (!capabilityDispatch.ok || capabilityBody.ok !== true) {
      return NextResponse.json(
        { ok: false, error: capabilityBody.error || '默认 DevBox 当前不可用' },
        { status: capabilityDispatch.status },
      );
    }
    if (capabilityBody.result?.providers?.[provider]?.available !== true) {
      return NextResponse.json({ ok: false, error: `默认 AI Agent ${provider} 当前不可用` }, { status: 409 });
    }

    let task = await getFeatureWorkspaceTask(identity.ssoId, requirementId);
    let shouldDispatchWorkspace = task?.status !== 'ready';
    if (!task || task.agent_id !== agentId) {
      const taskId = randomUUID();
      const ensured = await ensureFeatureWorkspaceTask({
        taskId,
        ownerSsoId: identity.ssoId,
        requirementId,
        agentId,
        name: requirement.name,
        description: requirement.description ?? undefined,
        featureId: String(requirementId),
        workspaceKind: 'feature',
        repos: [],
      });
      task = ensured.task;
      shouldDispatchWorkspace = task.status !== 'ready';
    }
    if (shouldDispatchWorkspace) {
      const dispatch = await dispatchAction(agentId, {
        type: 'task-create',
        payload: { taskId: task.task_id, featureId: String(requirementId), workspaceKind: 'feature', repos: [] },
      });
      if (!dispatch.ok && dispatch.status !== 504) {
        await updateTaskStatus(task.task_id, 'failed').catch(() => {});
        return NextResponse.json({ ok: false, error: '需求工作区创建失败', detail: dispatch.body }, { status: dispatch.status });
      }
    }
    if (!task) throw new Error('需求工作区记录创建失败');
    await ensureFeatureProviderSessions({ targetAgentId: agentId, taskId: task.task_id, requirementId });

    const chatId = randomUUID();
    await createChat({
      chatId,
      taskId: task.task_id,
      ownerSsoId: identity.ssoId,
      provider,
      chatKind: 'feature-chat',
      settings: { featureInitialization: { status: 'initializing', total: 0, completed: 0, sessions: [] } },
    });
    void initializeFeatureSessions({
      chatId, teamId, requirementId, targetAgentId: agentId, actorIds: teamActorIds(identity),
    }).catch((error) => markFeatureInitializationFailed({ agentId, requirementId, chatId, error }));
    return NextResponse.json({ ok: true, chatId, taskId: task.task_id, provider });
  } catch (error) {
    return teamErrorResponse(error);
  }
}
