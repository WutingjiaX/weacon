import { NextResponse } from 'next/server';
import { addOrcaCounts } from '@/module/orca/history';
import { createTeamRequirement, listTeamRequirements } from '@/module/teams';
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
      requirements: await addOrcaCounts(teamId, await listTeamRequirements(teamId, teamActorIds(identity))),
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
    const body = (await request.json()) as { name?: unknown; description?: unknown; associationValues?: unknown; feishuChatId?: unknown };
    const requirement = await createTeamRequirement(teamId, teamActorIds(identity), {
      name: typeof body.name === 'string' ? body.name : '',
      description: typeof body.description === 'string' ? body.description : undefined,
      feishuChatId: typeof body.feishuChatId === 'string' ? body.feishuChatId : undefined,
      associationValues: body.associationValues && typeof body.associationValues === 'object'
        ? Object.fromEntries(Object.entries(body.associationValues).map(([key, value]) => [key, String(value ?? '')]))
        : undefined,
    });
    return NextResponse.json({ ok: true, requirement }, { status: 201 });
  } catch (error) {
    return teamErrorResponse(error);
  }
}
