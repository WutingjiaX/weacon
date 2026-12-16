import { NextResponse } from 'next/server';
import { exportTeamConfig } from '@/module/team-config-import/service';
import { currentTeamIdentity, teamActorIds, parseTeamId, invalidTeamIdResponse, unauthorizedTeamResponse, teamErrorResponse } from '@/module/teams/http';
export const runtime = 'nodejs';
export async function POST(request: Request, { params: routeParams }: { params: Promise<{ teamId: string }> }) {
  const params = await routeParams;
  const identity = await currentTeamIdentity();
  if (!identity) return unauthorizedTeamResponse();
  const teamId = parseTeamId(params.teamId);
  if (!teamId) return invalidTeamIdResponse();
  try {
    const body = await request.json();
    const share = await exportTeamConfig(teamId, teamActorIds(identity), body.modules);
    const url = new URL((process.env.WEACON_PUBLIC_URL || 'http://127.0.0.1:4600/weacon') + '/team-config');
    url.searchParams.set('configShare', share.token);
    return NextResponse.json({ ok: true, url: url.toString() });
  } catch (error) { return teamErrorResponse(error); }
}
