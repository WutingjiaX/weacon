import { NextResponse } from 'next/server';
import { UserAgentConfigError } from '@/module/agent-configs/files';
import type { SessionIdentity } from '@/module/auth';
import {
  getTeamDigitalEmployeeConfig,
  listOrchestratorTasks,
  removeOrchestrator,
  saveOrchestrator,
  setDevboxSharedWithDigitalEmployees,
  TeamDigitalEmployeeSchemaUnavailable,
} from '@/module/team-digital-employees/service';
import { isChatProvider } from '@/module/tasks/providers';
import { setDigitalEmployeeAgentShare } from '@/module/team-digital-employees/orchestrator-agent-access';
import { OrchestratorAccessError } from '@/module/team-digital-employees/orchestrator-access';
import { disableOrchestrator, launchOrchestratorChat } from '@/module/team-digital-employees/orchestrator-launch';
import { ChatOperationRequestConflict } from '@/module/tasks/chat-operation-requests';
import { TeamError } from '@/module/teams/errors';
import {
  currentTeamIdentity, invalidTeamIdResponse, parseTeamId, teamErrorResponse, unauthorizedTeamResponse,
} from '@/module/teams/http';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

type Context = { params: Promise<{ teamId: string }> };

async function withTeam({ params }: Context, run: (teamId: number, actor: SessionIdentity) => Promise<object>) {
  const actor = await currentTeamIdentity();
  if (!actor) return unauthorizedTeamResponse();
  const teamId = parseTeamId((await params).teamId);
  if (!teamId) return invalidTeamIdResponse();
  try {
    return NextResponse.json({ ok: true, ...await run(teamId, actor) });
  } catch (error) {
    if (error instanceof TeamError) return teamErrorResponse(error);
    if (error instanceof OrchestratorAccessError || error instanceof ChatOperationRequestConflict) {
      return NextResponse.json({ ok: false, error: error.message }, { status: error.status });
    }
    if (error instanceof TeamDigitalEmployeeSchemaUnavailable || error instanceof UserAgentConfigError) {
      const status = error instanceof UserAgentConfigError ? error.status : 503;
      return NextResponse.json({ ok: false, error: error.message }, { status });
    }
    console.error('[team-digital-employees]', error);
    return NextResponse.json({ ok: false, error: '数字员工配置请求失败，请稍后重试' }, { status: 500 });
  }
}

function requiredId(value: unknown, label: string): string {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > 64) {
    throw new TeamError(`请选择有效的${label}`, 400, 'INVALID_RESOURCE_ID');
  }
  return value.trim();
}

async function readBody(request: Request): Promise<Record<string, unknown>> {
  const body = await request.json().catch(() => null);
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new TeamError('请求格式无效', 400, 'INVALID_REQUEST');
  }
  return body;
}

export async function GET(request: Request, context: Context) {
  return withTeam(context, async (teamId, actor) => {
    const devboxId = new URL(request.url).searchParams.get('devboxId');
    if (devboxId !== null) {
      return { tasks: await listOrchestratorTasks(teamId, actor, requiredId(devboxId, '开发机')) };
    }
    return { config: await getTeamDigitalEmployeeConfig(teamId, actor) };
  });
}

export async function PUT(request: Request, context: Context) {
  return withTeam(context, async (teamId, actor) => {
    const { devboxId, taskId, provider, teamAgentId, enabled } = await readBody(request);
    if (enabled !== undefined && typeof enabled !== 'boolean') {
      throw new TeamError('Orchestrator 启用状态必须是布尔值', 400, 'INVALID_ORCHESTRATOR_ENABLED');
    }
    const base = { devboxId: requiredId(devboxId, '开发机'), enabled };
    if (taskId == null && provider == null && teamAgentId == null) {
      return { orchestrator: await saveOrchestrator(teamId, actor, base) };
    }
    if (!isChatProvider(provider)) throw new TeamError('请选择有效的 AI Agent 类型', 400, 'INVALID_AI_AGENT');
    if (typeof teamAgentId !== 'number' || !Number.isSafeInteger(teamAgentId) || teamAgentId <= 0) {
      throw new TeamError('请选择有效的团队 Agent', 400, 'INVALID_TEAM_AGENT');
    }
    return { orchestrator: await saveOrchestrator(teamId, actor, {
      ...base, taskId: requiredId(taskId, '快捷建聊 Task'), provider, teamAgentId,
    }) };
  });
}

function agentConfigId(value: unknown, hasDevbox: boolean) {
  if (hasDevbox) throw new TeamError('请分别操作 Agent 和开发机分享', 400, 'INVALID_REQUEST');
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) {
    throw new TeamError('请选择有效的 Agent', 400, 'INVALID_AGENT_ID');
  }
  return value;
}

export async function POST(request: Request, context: Context) {
  return withTeam(context, async (teamId, actor) => {
    const { devboxId, agentConfigId: id } = await readBody(request);
    if (id !== undefined) {
      return { agentShares: await setDigitalEmployeeAgentShare(teamId, actor, agentConfigId(id, devboxId !== undefined), true) };
    }
    return { sharedDevboxes: await setDevboxSharedWithDigitalEmployees(teamId, actor, requiredId(devboxId, '开发机'), true) };
  });
}

export async function PATCH(request: Request, context: Context) {
  return withTeam(context, async (teamId, actor) => {
    const { operation, requestId } = await readBody(request);
    if (operation === 'remove') {
      await removeOrchestrator(teamId, actor);
      return { orchestrator: null };
    }
    if (operation === 'disable') {
      await disableOrchestrator(teamId, actor);
      return { enabled: false };
    }
    if (operation === 'launch' && typeof requestId === 'string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(requestId)) {
      return launchOrchestratorChat(teamId, actor, requestId.toLowerCase());
    }
    throw new TeamError('操作或请求 ID 无效', 400, 'INVALID_ORCHESTRATOR_OPERATION');
  });
}

export async function DELETE(request: Request, context: Context) {
  return withTeam(context, async (teamId, actor) => {
    const params = new URL(request.url).searchParams;
    const ids = params.getAll('agentConfigId');
    if (ids.length) {
      const id = ids.length === 1 && /^\d+$/.test(ids[0]) ? Number(ids[0]) : null;
      return { agentShares: await setDigitalEmployeeAgentShare(teamId, actor, agentConfigId(id, params.has('devboxId')), false) };
    }
    const devboxId = params.get('devboxId');
    return { sharedDevboxes: await setDevboxSharedWithDigitalEmployees(teamId, actor, requiredId(devboxId, '开发机'), false) };
  });
}
