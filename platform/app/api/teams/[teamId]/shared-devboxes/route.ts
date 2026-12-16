import { NextResponse } from 'next/server';
import { listTeamSharedBotDevboxes } from '@/module/user-bots/team-registry';
import { currentTeamIdentity, invalidTeamIdResponse, parseTeamId, teamActorIds, unauthorizedTeamResponse } from '@/module/teams/http';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(_request: Request, { params: routeParams }: { params: Promise<{ teamId: string }> }) {
  const params = await routeParams;
  const actor = await currentTeamIdentity();
  if (!actor) return unauthorizedTeamResponse();
  const teamId = parseTeamId(params.teamId);
  if (!teamId) return invalidTeamIdResponse();
  try {
    return NextResponse.json({ ok: true, agents: await listTeamSharedBotDevboxes(teamId, teamActorIds(actor)) });
  } catch (error) {
    return NextResponse.json({ ok: false, error: error instanceof Error ? error.message : String(error) }, { status: 403 });
  }
}
