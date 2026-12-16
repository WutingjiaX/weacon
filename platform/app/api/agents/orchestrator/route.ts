import { NextResponse } from 'next/server';
import { UserAgentConfigError } from '@/module/agent-configs/files';
import { TeamError } from '@/module/teams/errors';
import { MeegoError } from '@/module/meego/errors';
import { getAgent } from '@/module/agents/registry';
import { getUserBySsoId } from '@/module/auth/users';
import { authenticateBoundAgent } from '@/module/devbox/keys';
import { authorizeOrchestratorHost, authorizeOrchestratorSource, OrchestratorAccessError } from '@/module/team-digital-employees/orchestrator-access';
import { executeOrchestratorOperation, orchestratorId } from '@/module/team-digital-employees/orchestrator-operations';
import { ChatCliOperationError } from '@/module/tasks/chat-cli-operations';
import { ChatOperationRequestConflict } from '@/module/tasks/chat-operation-requests';
import { TaskChatCreationError } from '@/module/tasks/create-task-chat';
import { isChatProvider } from '@/module/tasks/providers';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new OrchestratorAccessError('请求格式无效', 400);
  return value as Record<string, unknown>;
}

function authorizeSource(body: Record<string, unknown>, teamId: number, agentId: string, ownerSsoId: string) {
  if (body.sourceKind === 'host' && body.sourceTurn === undefined) return authorizeOrchestratorHost(teamId, agentId, ownerSsoId);
  if (body.sourceKind !== undefined) throw new OrchestratorAccessError('来源身份无效', 400);
  const { provider, chatId, taskId, actionId, messageId } = record(body.sourceTurn);
  if (!isChatProvider(provider)) throw new OrchestratorAccessError('来源 Provider 无效', 400);
  return authorizeOrchestratorSource(teamId, agentId, ownerSsoId, {
    provider, chatId: orchestratorId(chatId), taskId: orchestratorId(taskId),
    actionId: orchestratorId(actionId), messageId: orchestratorId(messageId),
  });
}

export async function POST(request: Request) {
  const bearer = /^Bearer\s+(.+)$/i.exec(request.headers.get('authorization') ?? '')?.[1];
  if (!bearer) return NextResponse.json({ ok: false, error: '需要 Agent 绑定凭据' }, { status: 401 });
  try {
    const body = record(await request.json().catch(() => null));
    const agentId = orchestratorId(body.agentId);
    const teamId = body.teamId;
    if (typeof teamId !== 'number' || !Number.isSafeInteger(teamId) || teamId <= 0) {
      throw new OrchestratorAccessError('需要有效的团队 ID', 400);
    }
    const agent = await getAgent(agentId);
    if (!agent) throw new OrchestratorAccessError('来源 DevBox 不可用', 401);
    const auth = await authenticateBoundAgent(bearer, agentId, agent.device_type);
    if (!auth.ok || !auth.ownerSsoId || auth.ownerSsoId !== agent.owner_sso_id) {
      throw new OrchestratorAccessError('Agent 绑定凭据无效', 401);
    }
    const source = await authorizeSource(body, teamId, agentId, auth.ownerSsoId);
    const user = await getUserBySsoId(source.actorSsoId);
    if (!user) throw new OrchestratorAccessError('来源账号不可用', 401);
    const result = await executeOrchestratorOperation(source, {
      ssoId: source.actorSsoId, email: user.email ?? '', username: user.username ?? '',
    }, record(body.input));
    return NextResponse.json(result.body, { status: result.statusCode });
  } catch (error) {
    if (error instanceof MeegoError || error instanceof TeamError) {
      return NextResponse.json({ ok: false, error: error.message, code: error.code,
        ...(error instanceof TeamError && error.missingFields && { missingFields: error.missingFields }) }, { status: error.status });
    }
    if (error instanceof OrchestratorAccessError || error instanceof ChatCliOperationError
      || error instanceof ChatOperationRequestConflict || error instanceof TaskChatCreationError || error instanceof UserAgentConfigError) {
      return NextResponse.json({ ok: false, error: error.message }, { status: error.status });
    }
    console.error('[orchestrator]', error);
    return NextResponse.json({ ok: false, error: 'Orchestrator 请求失败，请查询原回执' }, { status: 500 });
  }
}
