import { NextResponse } from 'next/server';
import { getMeegoWorkItem, MeegoError, parseMeegoLink, resolveMeegoUser } from '@/module/meego';
import { createMeegoTeamRequirement, findTeamRequirementByMeegoLink, requireTeamRequirementWriteAccess } from '@/module/teams';
import {
	currentTeamIdentity, invalidTeamIdResponse, parseTeamId, teamActorIds, teamErrorResponse, unauthorizedTeamResponse,
} from '@/module/teams/http';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

type Context = { params: Promise<{ teamId: string }> };

export async function POST(request: Request, { params: routeParams }: Context) {
  const params = await routeParams;
	const identity = await currentTeamIdentity();
	if (!identity) return unauthorizedTeamResponse();
	const teamId = parseTeamId(params.teamId);
	if (!teamId) return invalidTeamIdResponse();
	try {
		const body = await request.json() as { url?: unknown };
		const link = parseMeegoLink(typeof body.url === 'string' ? body.url : '');
		const actors = teamActorIds(identity);
		await requireTeamRequirementWriteAccess(teamId, actors);
		const existing = await findTeamRequirementByMeegoLink(teamId, actors, link);
		if (existing) return NextResponse.json({ ok: true, requirement: existing, existing: true },
			{ headers: { 'Cache-Control': 'private, no-store' } });
		const user = await resolveMeegoUser(identity);
		const item = await getMeegoWorkItem(link, user.userKey);
		const requirement = await createMeegoTeamRequirement(teamId, actors, link, item);
		return NextResponse.json({ ok: true, requirement }, { headers: { 'Cache-Control': 'private, no-store' } });
	} catch (error) {
		if (error instanceof MeegoError) {
			return NextResponse.json({ ok: false, error: error.message, code: error.code },
				{ status: error.status, headers: { 'Cache-Control': 'private, no-store' } });
		}
		return teamErrorResponse(error);
	}
}
