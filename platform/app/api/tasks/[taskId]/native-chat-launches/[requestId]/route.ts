import { cookies } from 'next/headers';
import { NextResponse } from 'next/server';
import { SESSION_COOKIE_NAME, parseSession } from '@/module/auth';
import { readDesktopLaunch } from '@/module/desktop/launches';
import { localChatHttpError } from '@/module/local-chats/http';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(_req: Request, { params: routeParams }: { params: Promise<{ taskId: string; requestId: string }> }) {
  const params = await routeParams;
  const identity = parseSession((await cookies()).get(SESSION_COOKIE_NAME)?.value ?? '');
  if (!identity) return NextResponse.json({ ok: false, error: '未登录' }, { status: 401 });
  try {
    return NextResponse.json({ ok: true, ...await readDesktopLaunch(identity.ssoId, params.taskId, params.requestId) },
      { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) { return localChatHttpError(error); }
}
