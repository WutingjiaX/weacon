import { NextResponse } from 'next/server';
import { createTeam, listMyTeams } from '@/module/teams';
import { currentTeamIdentity, teamActorIds, teamErrorResponse, unauthorizedTeamResponse } from '@/module/teams/http';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET() {
  const identity = await currentTeamIdentity();
  if (!identity) return unauthorizedTeamResponse();
  try {
    return NextResponse.json({ ok: true, teams: await listMyTeams(teamActorIds(identity)) });
  } catch (error) {
    return teamErrorResponse(error);
  }
}

export async function POST(request: Request) {
  const identity = await currentTeamIdentity();
  if (!identity) return unauthorizedTeamResponse();
  try {
    const body = (await request.json()) as { name?: unknown; description?: unknown };
    const team = await createTeam(teamActorIds(identity), {
      name: typeof body.name === 'string' ? body.name : '',
      description: typeof body.description === 'string' ? body.description : undefined,
    });
    return NextResponse.json({ ok: true, team }, { status: 201 });
  } catch (error) {
    return teamErrorResponse(error);
  }
}
