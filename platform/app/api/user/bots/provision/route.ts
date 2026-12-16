import { cookies } from 'next/headers';
import { NextResponse } from 'next/server';
import { SESSION_COOKIE_NAME, parseSession } from '@/module/auth';
import { startProvisioning } from '@/module/user-bots/provisioning/jobs';
import { requireTeamBotAccess } from '@/module/user-bots/team-registry';
import { teamActorIds } from '@/module/teams/http';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(request: Request) {
	const token = (await cookies()).get(SESSION_COOKIE_NAME)?.value;
	const actor = token ? parseSession(token) : null;
	if (!actor) return NextResponse.json({ ok: false, error: '未登录' }, { status: 401 });
	try {
		const body = await request.json().catch(() => ({})) as { name?: unknown; teamId?: unknown };
		const name = typeof body.name === 'string' ? body.name.trim() : '';
		const teamId = body.teamId == null ? null : Number(body.teamId);
		if (teamId != null && (!Number.isSafeInteger(teamId) || teamId <= 0)) return NextResponse.json({ ok: false, error: '团队参数无效' }, { status: 400 });
		if (teamId != null) await requireTeamBotAccess(teamId, teamActorIds(actor), true);
		if (name.length > 50) return NextResponse.json({ ok: false, error: '机器人名称最多 50 个字符' }, { status: 400 });
		return NextResponse.json({ ok: true, provisioning: await startProvisioning(actor.ssoId, name, { teamId, actorIds: teamActorIds(actor) }) });
	} catch (error) {
		return NextResponse.json({ ok: false, error: error instanceof Error ? error.message : String(error) }, { status: 502 });
	}
}
