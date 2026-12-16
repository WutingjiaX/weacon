import { parseModules } from '@/module/team-config-import/share';
import { NextResponse } from 'next/server';
import { importTeamConfig } from '@/module/team-config-import';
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

export async function POST(request: Request, { params: routeParams }: Context) {
  const params = await routeParams;
	const identity = await currentTeamIdentity();
	if (!identity) return unauthorizedTeamResponse();
	const targetTeamId = parseTeamId(params.teamId);
	if (!targetTeamId) return invalidTeamIdResponse();
	try {
		const body = (await request.json()) as Record<string, unknown>;
		const sourceTeamId = typeof body.sourceTeamId === 'number' ? body.sourceTeamId : Number.NaN;
		if (!Number.isSafeInteger(sourceTeamId) || sourceTeamId <= 0) return invalidTeamIdResponse();
		const result = await importTeamConfig(targetTeamId, sourceTeamId, teamActorIds(identity), { modules: body.modules === undefined ? undefined : parseModules(body.modules), shareToken: typeof body.shareToken === 'string' ? body.shareToken : undefined });
		return NextResponse.json({ ok: true, result }, { status: 201 });
	} catch (error) {
		return teamErrorResponse(error);
	}
}
