import { cookies } from 'next/headers';
import { NextResponse } from 'next/server';
import { getDashboardReport, REPORT_DAYS, type ReportDays } from '@/module/analytics';
import { parseSession, SESSION_COOKIE } from '@/module/auth';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(request: Request) {
  const token = (await cookies()).get(SESSION_COOKIE)?.value;
  if (!token || !parseSession(token)) return NextResponse.json({ ok: false, error: '未登录' }, { status: 401 });
  const searchParams = new URL(request.url).searchParams;
  const requested = Number(searchParams.get('days'));
  const days = REPORT_DAYS.includes(requested as ReportDays) ? requested as ReportDays : 7;
  const requestedDate = searchParams.get('date');
  const selectedDate = requestedDate && /^\d{4}-\d{2}-\d{2}$/.test(requestedDate) && !Number.isNaN(Date.parse(`${requestedDate}T00:00:00+08:00`)) ? requestedDate : undefined;
  try {
    return NextResponse.json({ ok: true, report: await getDashboardReport(days, selectedDate) });
  } catch (error) {
    console.error('[weacon-dashboard] report failed:', error);
    return NextResponse.json({ ok: false, error: '指标读取失败，请稍后重试' }, { status: 500 });
  }
}
