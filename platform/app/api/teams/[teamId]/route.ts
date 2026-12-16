import { NextResponse } from 'next/server';
import { getTeamDetail, updateTeam } from '@/module/teams';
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
    return NextResponse.json({ ok: true, detail: await getTeamDetail(teamId, teamActorIds(identity)) });
  } catch (error) {
    return teamErrorResponse(error);
  }
}

export async function PATCH(request: Request, { params: routeParams }: Context) {
  const params = await routeParams;
  const identity = await currentTeamIdentity();
  if (!identity) return unauthorizedTeamResponse();
  const teamId = parseTeamId(params.teamId);
  if (!teamId) return invalidTeamIdResponse();
  try {
    const body = (await request.json()) as { name?: unknown; description?: unknown };
    const patch: { name?: string; description?: string | null } = {};
    if (typeof body.name === 'string') patch.name = body.name;
    if (typeof body.description === 'string' || body.description === null) patch.description = body.description;
    const team = await updateTeam(teamId, teamActorIds(identity), patch);
    return NextResponse.json({ ok: true, team });
  } catch (error) {
    return teamErrorResponse(error);
  }
}
