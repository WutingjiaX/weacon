import { NextResponse } from 'next/server';
import { softDeleteTeamRequirement, updateTeamRequirement } from '@/module/teams';
import {
  currentTeamIdentity, invalidTeamIdResponse, parseTeamId, teamActorIds,
  teamErrorResponse, unauthorizedTeamResponse,
} from '@/module/teams/http';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
type Context = { params: Promise<{ teamId: string; requirementId: string }> };

export async function PUT(request: Request, { params: routeParams }: Context) {
  const params = await routeParams;
  const identity = await currentTeamIdentity();
  if (!identity) return unauthorizedTeamResponse();
  const teamId = parseTeamId(params.teamId);
  const requirementId = parseTeamId(params.requirementId);
  if (!teamId || !requirementId) return invalidTeamIdResponse();
  try {
    const body = (await request.json()) as { name?: unknown; description?: unknown; associationValues?: unknown; feishuChatId?: unknown };
    const requirement = await updateTeamRequirement(teamId, requirementId, teamActorIds(identity), {
      name: typeof body.name === 'string' ? body.name : '',
      description: typeof body.description === 'string' ? body.description : null,
      feishuChatId: typeof body.feishuChatId === 'string' ? body.feishuChatId : null,
      associationValues: body.associationValues && typeof body.associationValues === 'object'
        ? Object.fromEntries(Object.entries(body.associationValues).map(([key, value]) => [key, String(value ?? '')]))
        : undefined,
    });
    return NextResponse.json({ ok: true, requirement });
  } catch (error) {
    return teamErrorResponse(error);
  }
}

export async function DELETE(_request: Request, { params: routeParams }: Context) {
  const params = await routeParams;
  const identity = await currentTeamIdentity();
  if (!identity) return unauthorizedTeamResponse();
  const teamId = parseTeamId(params.teamId);
  const requirementId = parseTeamId(params.requirementId);
  if (!teamId || !requirementId) return invalidTeamIdResponse();
  try {
    await softDeleteTeamRequirement(teamId, requirementId, teamActorIds(identity));
    return NextResponse.json({ ok: true });
  } catch (error) {
    return teamErrorResponse(error);
  }
}
