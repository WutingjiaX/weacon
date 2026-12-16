import { NextResponse } from 'next/server';
import { cookies } from 'next/headers';
import { SESSION_COOKIE_NAME, parseSession } from '@/module/auth';
import { getNotificationSnapshot } from '@/module/notifications/registry';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

// GET /api/notifications — the current user's notifications + unread count, in
// one shot (the bell polls this). Scoped to the caller; requires a session.
export async function GET() {
  const token = (await cookies()).get(SESSION_COOKIE_NAME)?.value;
  const identity = token ? parseSession(token) : null;
  if (!identity) {
    return NextResponse.json({ ok: false, error: '未登录' }, { status: 401 });
  }
  try {
    return NextResponse.json({ ok: true, ...await getNotificationSnapshot(identity.ssoId) });
  } catch (err) {
    return NextResponse.json(
      { ok: false, error: err instanceof Error ? err.message : String(err) },
      { status: 500 },
    );
  }
}
