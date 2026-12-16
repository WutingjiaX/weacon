import { parseModules } from '@/module/team-config-import/share';
import { NextResponse } from 'next/server';
import { previewTeamConfigImport } from '@/module/team-config-import';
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

export async function GET(request: Request, { params: routeParams }: Context) {
  const params = await routeParams;
	const identity = await currentTeamIdentity();
	if (!identity) return unauthorizedTeamResponse();
	const targetTeamId = parseTeamId(params.teamId);
	const sourceTeamId = parseTeamId(new URL(request.url).searchParams.get('sourceTeamId') ?? '');
	if (!targetTeamId || !sourceTeamId) return invalidTeamIdResponse();
	try {
		const preview = await previewTeamConfigImport(targetTeamId, sourceTeamId, teamActorIds(identity), {
			modules: new URL(request.url).searchParams.has('modules') ? parseModules(new URL(request.url).searchParams.get('modules')!.split(',')) : undefined,
			shareToken: new URL(request.url).searchParams.get('shareToken') ?? undefined,
		});
		return NextResponse.json({ ok: true, preview });
	} catch (error) {
		return teamErrorResponse(error);
	}
}
