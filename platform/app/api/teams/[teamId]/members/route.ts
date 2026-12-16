import { NextResponse } from 'next/server';
import { addTeamMembers } from '@/module/teams';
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

export async function POST(request: Request, { params: routeParams }: { params: Promise<{ teamId: string }> }) {
  const params = await routeParams;
  const identity = await currentTeamIdentity();
  if (!identity) return unauthorizedTeamResponse();
  const teamId = parseTeamId(params.teamId);
  if (!teamId) return invalidTeamIdResponse();
  try {
    const body = (await request.json()) as { userIds?: unknown; role?: unknown };
    const userIds = Array.isArray(body.userIds)
      ? body.userIds.filter((value): value is string => typeof value === 'string')
      : [];
    const added = await addTeamMembers(
      teamId,
      teamActorIds(identity),
      userIds,
      typeof body.role === 'string' ? body.role : undefined,
    );
    return NextResponse.json({ ok: true, added });
  } catch (error) {
    return teamErrorResponse(error);
  }
}
