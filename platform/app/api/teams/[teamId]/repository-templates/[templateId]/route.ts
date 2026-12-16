import { NextResponse } from 'next/server';
import { deleteRepositoryTemplate, updateRepositoryTemplateRepos } from '@/module/repository-templates';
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

type Context = { params: Promise<{ teamId: string; templateId: string }> };

export async function PUT(request: Request, { params: routeParams }: Context) {
  const params = await routeParams;
  const identity = await currentTeamIdentity();
  if (!identity) return unauthorizedTeamResponse();
  const teamId = parseTeamId(params.teamId);
  const templateId = parseTeamId(params.templateId);
  if (!teamId || !templateId) return invalidTeamIdResponse();
  try {
    const body = (await request.json()) as { repos?: unknown };
    const template = await updateRepositoryTemplateRepos(
      teamId,
      templateId,
      teamActorIds(identity),
      { repos: Array.isArray(body.repos) ? body.repos : [] },
    );
    return NextResponse.json({ ok: true, template });
  } catch (error) {
    return teamErrorResponse(error);
  }
}

export async function DELETE(_request: Request, { params: routeParams }: Context) {
  const params = await routeParams;
  const identity = await currentTeamIdentity();
  if (!identity) return unauthorizedTeamResponse();
  const teamId = parseTeamId(params.teamId);
  const templateId = parseTeamId(params.templateId);
  if (!teamId || !templateId) return invalidTeamIdResponse();
  try {
    await deleteRepositoryTemplate(teamId, templateId, teamActorIds(identity));
    return NextResponse.json({ ok: true });
  } catch (error) {
    return teamErrorResponse(error);
  }
}
