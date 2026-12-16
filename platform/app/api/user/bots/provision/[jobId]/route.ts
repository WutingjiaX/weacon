import { cookies } from 'next/headers';
import { NextResponse } from 'next/server';
import { SESSION_COOKIE_NAME, parseSession } from '@/module/auth';
import { cancelProvisioning, pollProvisioning } from '@/module/user-bots/provisioning/jobs';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(_request: Request, { params: routeParams }: { params: Promise<{ jobId: string }> }) {
  const params = await routeParams;
	const token = (await cookies()).get(SESSION_COOKIE_NAME)?.value;
	const actor = token ? parseSession(token) : null;
	if (!actor) return NextResponse.json({ ok: false, error: '未登录' }, { status: 401 });
	try {
		return NextResponse.json({ ok: true, provisioning: await pollProvisioning(actor.ssoId, params.jobId) });
	} catch (error) {
		return NextResponse.json({ ok: false, error: error instanceof Error ? error.message : String(error) }, { status: 404 });
	}
}

export async function DELETE(_request: Request, { params: routeParams }: { params: Promise<{ jobId: string }> }) {
  const params = await routeParams;
	const token = (await cookies()).get(SESSION_COOKIE_NAME)?.value;
	const actor = token ? parseSession(token) : null;
	if (!actor) return NextResponse.json({ ok: false, error: '未登录' }, { status: 401 });
	return NextResponse.json({ ok: cancelProvisioning(actor.ssoId, params.jobId) });
}
