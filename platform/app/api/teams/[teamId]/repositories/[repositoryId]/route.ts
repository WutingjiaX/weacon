import { NextResponse } from 'next/server';
import { deleteTeamRepository, updateTeamRepositoryConfig } from '@/module/team-repositories';
import type { TeamRepositoryConfigInput } from '@/module/team-repositories';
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

type Context = { params: Promise<{ teamId: string; repositoryId: string }> };

function resolveContext(params: Awaited<Context['params']>) {
  const teamId = parseTeamId(params.teamId);
  const repositoryId = Number(params.repositoryId);
  return {
    teamId,
    repositoryId: Number.isSafeInteger(repositoryId) && repositoryId > 0 ? repositoryId : null,
  };
}

export async function PUT(request: Request, { params: routeParams }: Context) {
  const params = await routeParams;
  const identity = await currentTeamIdentity();
  if (!identity) return unauthorizedTeamResponse();
  const { teamId, repositoryId } = resolveContext(params);
  if (!teamId) return invalidTeamIdResponse();
  if (!repositoryId) {
    return NextResponse.json({ ok: false, error: '仓库配置 ID 非法' }, { status: 400 });
  }
  try {
    const body = (await request.json()) as Record<string, unknown>;
    const repository = await updateTeamRepositoryConfig(teamId, repositoryId, teamActorIds(identity), {
      scriptConfig: body.scriptConfig as TeamRepositoryConfigInput['scriptConfig'],
      automationConfig: body.automationConfig as TeamRepositoryConfigInput['automationConfig'],
    });
    return NextResponse.json({ ok: true, repository });
  } catch (error) {
    return teamErrorResponse(error);
  }
}

export async function DELETE(_request: Request, context: Context) {
  const identity = await currentTeamIdentity();
  if (!identity) return unauthorizedTeamResponse();
  const { teamId, repositoryId } = resolveContext((await context.params));
  if (!teamId) return invalidTeamIdResponse();
  if (!repositoryId) {
    return NextResponse.json({ ok: false, error: '仓库配置 ID 非法' }, { status: 400 });
  }
  try {
    await deleteTeamRepository(teamId, repositoryId, teamActorIds(identity));
    return NextResponse.json({ ok: true });
  } catch (error) {
    return teamErrorResponse(error);
  }
}
