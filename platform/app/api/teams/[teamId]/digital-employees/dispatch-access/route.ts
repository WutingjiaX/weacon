import { NextResponse } from 'next/server';
import {
  getDispatchAccess, OrchestratorAccessError, setDispatchChat, setDispatchTasks,
} from '@/module/team-digital-employees/orchestrator-access';
import { orchestratorId } from '@/module/team-digital-employees/orchestrator-operations';
import {
  currentTeamIdentity, invalidTeamIdResponse, parseTeamId, teamErrorResponse, unauthorizedTeamResponse,
} from '@/module/teams/http';
import type { SessionIdentity } from '@/module/auth';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

type Context = { params: Promise<{ teamId: string }> };

async function withTeam(context: Context, run: (teamId: number, actor: SessionIdentity) => Promise<object>) {
  const actor = await currentTeamIdentity();
  if (!actor) return unauthorizedTeamResponse();
  const teamId = parseTeamId((await context.params).teamId);
  if (!teamId) return invalidTeamIdResponse();
  try {
    return NextResponse.json({ ok: true, ...await run(teamId, actor) });
  } catch (error) {
    if (error instanceof OrchestratorAccessError) return NextResponse.json({ ok: false, error: error.message }, { status: error.status });
    return teamErrorResponse(error);
  }
}

async function readBody(request: Request): Promise<Record<string, unknown>> {
  const body = await request.json().catch(() => null);
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new OrchestratorAccessError('请求格式无效', 400);
  return body;
}

export async function GET(request: Request, context: Context) {
  return withTeam(context, async (teamId, actor) => ({
    access: await getDispatchAccess(teamId, actor, orchestratorId(new URL(request.url).searchParams.get('devboxId'))),
  }));
}

export async function PUT(request: Request, context: Context) {
  return withTeam(context, async (teamId, actor) => {
    const { devboxId, taskIds } = await readBody(request);
    if (!Array.isArray(taskIds) || taskIds.length > 64) throw new OrchestratorAccessError('最多选择 64 个 Task', 400);
    return { access: await setDispatchTasks(teamId, actor, orchestratorId(devboxId), [...new Set(taskIds.map(orchestratorId))]) };
  });
}

export async function POST(request: Request, context: Context) {
  return withTeam(context, async (teamId, actor) => {
    const { chatId, enabled } = await readBody(request);
    if (typeof enabled !== 'boolean') throw new OrchestratorAccessError('需要有效授权状态', 400);
    return { chat: await setDispatchChat(teamId, actor, orchestratorId(chatId), enabled) };
  });
}
