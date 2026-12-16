import { cookies } from 'next/headers';
import { NextResponse } from 'next/server';
import { SESSION_COOKIE_NAME, parseSession } from '@/module/auth';
import { issueDesktopLaunch } from '@/module/desktop/launches';
import { localChatHttpError, readBoundedBody } from '@/module/local-chats/http';
import { LocalChatError } from '@/module/local-chats/protocol';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(req: Request, { params: routeParams }: { params: Promise<{ taskId: string }> }) {
  const params = await routeParams;
  const identity = parseSession((await cookies()).get(SESSION_COOKIE_NAME)?.value ?? '');
  if (!identity) return NextResponse.json({ ok: false, error: '未登录' }, { status: 401 });
  try {
    const body = JSON.parse(await readBoundedBody(req));
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new LocalChatError('无效的启动请求');
    return NextResponse.json({ ok: true, ...await issueDesktopLaunch(identity.ssoId, params.taskId, body) },
      { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) { return localChatHttpError(error instanceof SyntaxError ? new LocalChatError('无效的启动请求') : error); }
}
