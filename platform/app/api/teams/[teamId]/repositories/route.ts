import { NextResponse } from 'next/server';
import { createTeamRepository, listTeamRepositories } from '@/module/team-repositories';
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

type Context = { params: Promise<{ teamId: string }> };

export async function GET(_request: Request, { params: routeParams }: Context) {
  const params = await routeParams;
  const identity = await currentTeamIdentity();
  if (!identity) return unauthorizedTeamResponse();
  const teamId = parseTeamId(params.teamId);
  if (!teamId) return invalidTeamIdResponse();
  try {
    return NextResponse.json({
      ok: true,
      repositories: await listTeamRepositories(teamId, teamActorIds(identity)),
    });
  } catch (error) {
    return teamErrorResponse(error);
  }
}

export async function POST(request: Request, { params: routeParams }: Context) {
  const params = await routeParams;
  const identity = await currentTeamIdentity();
  if (!identity) return unauthorizedTeamResponse();
  const teamId = parseTeamId(params.teamId);
  if (!teamId) return invalidTeamIdResponse();
  try {
    const body = (await request.json()) as Record<string, unknown>;
    const repository = await createTeamRepository(teamId, teamActorIds(identity), {
      gitPath: typeof body.gitPath === 'string' ? body.gitPath : '',
    });
    return NextResponse.json({ ok: true, repository }, { status: 201 });
  } catch (error) {
    return teamErrorResponse(error);
  }
}
