import { NextResponse } from 'next/server';
import { cookies } from 'next/headers';
import { SESSION_COOKIE_NAME, parseSession } from '@/module/auth';
import { getNotification } from '@/module/notifications/registry';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(_request: Request, { params: routeParams }: { params: Promise<{ notificationId: string }> }) {
  const params = await routeParams;
  const token = (await cookies()).get(SESSION_COOKIE_NAME)?.value;
  const identity = token ? parseSession(token) : null;
  if (!identity) return NextResponse.json({ ok: false, error: '未登录' }, { status: 401 });
  const notificationId = Number(params.notificationId);
  if (!Number.isSafeInteger(notificationId) || notificationId <= 0) {
    return NextResponse.json({ ok: false, error: '通知 ID 非法' }, { status: 400 });
  }
  try {
    const notification = await getNotification(identity.ssoId, notificationId);
    if (!notification) return NextResponse.json({ ok: false, error: '通知不存在' }, { status: 404 });
    return NextResponse.json({ ok: true, notification });
  } catch (error) {
    return NextResponse.json(
      { ok: false, error: error instanceof Error ? error.message : String(error) },
      { status: 500 },
    );
  }
}
