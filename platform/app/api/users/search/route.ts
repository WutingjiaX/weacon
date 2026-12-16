import { NextResponse } from 'next/server';
import { searchTeamUsers } from '@/module/teams';
import { currentTeamIdentity, teamErrorResponse, unauthorizedTeamResponse } from '@/module/teams/http';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(request: Request) {
  if (!await currentTeamIdentity()) return unauthorizedTeamResponse();
  try {
    const q = new URL(request.url).searchParams.get('q') ?? '';
    return NextResponse.json({ ok: true, users: await searchTeamUsers(q) });
  } catch (error) {
    return teamErrorResponse(error);
  }
}
