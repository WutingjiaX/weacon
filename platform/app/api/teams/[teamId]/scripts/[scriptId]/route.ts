import { NextResponse } from 'next/server';
import { deleteTeamScript, updateTeamScript } from '@/module/team-scripts';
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

type Context = { params: Promise<{ teamId: string; scriptId: string }> };

function parseScriptId(raw: string): number | null {
  const id = Number(raw);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

export async function PUT(request: Request, { params: routeParams }: Context) {
  const params = await routeParams;
  const identity = await currentTeamIdentity();
  if (!identity) return unauthorizedTeamResponse();
  const teamId = parseTeamId(params.teamId);
  if (!teamId) return invalidTeamIdResponse();
  const scriptId = parseScriptId(params.scriptId);
  if (!scriptId) return NextResponse.json({ ok: false, error: '脚本 ID 非法' }, { status: 400 });
  try {
    const body = (await request.json()) as Record<string, unknown>;
    const script = await updateTeamScript(teamId, scriptId, teamActorIds(identity), {
      name: typeof body.name === 'string' ? body.name : '',
      description: typeof body.description === 'string' ? body.description : undefined,
      content: typeof body.content === 'string' ? body.content : '',
    });
    return NextResponse.json({ ok: true, script });
  } catch (error) {
    return teamErrorResponse(error);
  }
}

export async function DELETE(_request: Request, { params: routeParams }: Context) {
  const params = await routeParams;
  const identity = await currentTeamIdentity();
  if (!identity) return unauthorizedTeamResponse();
  const teamId = parseTeamId(params.teamId);
  if (!teamId) return invalidTeamIdResponse();
  const scriptId = parseScriptId(params.scriptId);
  if (!scriptId) return NextResponse.json({ ok: false, error: '脚本 ID 非法' }, { status: 400 });
  try {
    await deleteTeamScript(teamId, scriptId, teamActorIds(identity));
    return NextResponse.json({ ok: true });
  } catch (error) {
    return teamErrorResponse(error);
  }
}
