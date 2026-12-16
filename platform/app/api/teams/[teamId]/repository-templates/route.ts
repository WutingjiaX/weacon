import { NextResponse } from 'next/server';
import { createRepositoryTemplate, listRepositoryTemplates } from '@/module/repository-templates';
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
      templates: await listRepositoryTemplates(teamId, teamActorIds(identity)),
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
    const body = (await request.json()) as { name?: unknown; description?: unknown };
    const template = await createRepositoryTemplate(teamId, teamActorIds(identity), {
      name: typeof body.name === 'string' ? body.name : '',
      description: typeof body.description === 'string' ? body.description : undefined,
    });
    return NextResponse.json({ ok: true, template }, { status: 201 });
  } catch (error) {
    return teamErrorResponse(error);
  }
}
