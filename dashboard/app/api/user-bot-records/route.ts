import { cookies } from 'next/headers';
import { NextResponse } from 'next/server';
import { getUserBotRecords, REPORT_DAYS, type ReportDays } from '@/module/analytics';
import { parseSession, SESSION_COOKIE } from '@/module/auth';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const SCENES = new Set(['all', 'p2p', 'group']);
const STATUSES = new Set(['', 'ignored', 'rejected_sender', 'provisioning', 'queued', 'processing', 'dispatching', 'queued_chat', 'running', 'succeeded', 'failed']);

export async function GET(request: Request) {
	const token = (await cookies()).get(SESSION_COOKIE)?.value;
	if (!token || !parseSession(token)) return NextResponse.json({ ok: false, error: '未登录' }, { status: 401 });
	const params = new URL(request.url).searchParams;
	const requestedDays = Number(params.get('days'));
	const days = REPORT_DAYS.includes(requestedDays as ReportDays) ? requestedDays as ReportDays : 7;
	const requestedDate = params.get('date');
	const selectedDate = requestedDate && /^\d{4}-\d{2}-\d{2}$/.test(requestedDate) && !Number.isNaN(Date.parse(`${requestedDate}T00:00:00+08:00`)) ? requestedDate : undefined;
	const requestedScene = params.get('scene') ?? 'all';
	const scene = SCENES.has(requestedScene) ? requestedScene as 'all' | 'p2p' | 'group' : 'all';
	const requestedStatus = params.get('status') ?? '';
	const status = STATUSES.has(requestedStatus) ? requestedStatus : '';
	const query = (params.get('query') ?? '').slice(0, 128);
	const requestedCursor = Number(params.get('beforeId'));
	const beforeId = Number.isSafeInteger(requestedCursor) && requestedCursor > 0 ? requestedCursor : undefined;
	try {
		return NextResponse.json({ ok: true, ...await getUserBotRecords({ days, selectedDate, scene, status, query, beforeId }) });
	} catch (error) {
		console.error('[weacon-dashboard] user bot records failed:', error);
		return NextResponse.json({ ok: false, error: 'User Bot 记录读取失败，请稍后重试' }, { status: 500 });
	}
}
