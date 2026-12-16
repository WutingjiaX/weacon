import { NextResponse } from 'next/server';
import { resolveTeamConfigShare } from '@/module/team-config-import/service';
import { currentTeamIdentity, unauthorizedTeamResponse, teamErrorResponse } from '@/module/teams/http';
export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export async function GET(request: Request) {
  if (!await currentTeamIdentity()) return unauthorizedTeamResponse();
  try {
    const share = await resolveTeamConfigShare(new URL(request.url).searchParams.get('token') ?? '');
    return NextResponse.json({ ok: true, share });
  } catch (error) { return teamErrorResponse(error); }
}
