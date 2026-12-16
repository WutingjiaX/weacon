import { NextResponse } from 'next/server';
import {
  getTeamCollaborationConfig,
  updateTeamCollaborationConfig,
} from '@/module/team-collaboration-config';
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
    const config = await getTeamCollaborationConfig(teamId, teamActorIds(identity));
    return NextResponse.json({ ok: true, config });
  } catch (error) {
    return teamErrorResponse(error);
  }
}

export async function PUT(request: Request, { params: routeParams }: Context) {
  const params = await routeParams;
  const identity = await currentTeamIdentity();
  if (!identity) return unauthorizedTeamResponse();
  const teamId = parseTeamId(params.teamId);
  if (!teamId) return invalidTeamIdResponse();
  try {
    const body = (await request.json()) as Record<string, unknown>;
    if (typeof body.systemPrompt !== 'string') {
      return NextResponse.json({ ok: false, error: 'systemPrompt 必须是字符串' }, { status: 400 });
    }
    if (typeof body.injectSystemPrompt !== 'boolean') {
      return NextResponse.json(
        { ok: false, error: 'injectSystemPrompt 必须是布尔值' },
        { status: 400 },
      );
    }
    if ('requirementAssociationFields' in body && !Array.isArray(body.requirementAssociationFields)) {
      return NextResponse.json(
        { ok: false, error: 'requirementAssociationFields 必须是数组' },
        { status: 400 },
      );
    }
    const config = await updateTeamCollaborationConfig(
      teamId,
      teamActorIds(identity),
      body.systemPrompt,
      body.injectSystemPrompt,
      Array.isArray(body.requirementAssociationFields) ? body.requirementAssociationFields.map((field) => {
        const value = field && typeof field === 'object' ? field as Record<string, unknown> : {};
        return { name: String(value.name ?? ''), required: value.required === true };
      }) : undefined,
    );
    return NextResponse.json({ ok: true, config });
  } catch (error) {
    return teamErrorResponse(error);
  }
}
