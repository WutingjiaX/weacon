import { cookies } from 'next/headers';
import { SESSION_COOKIE_NAME, parseSession } from '@/module/auth';
import { desktopDeviceStatus, DesktopLinkError, ensureDesktopDeviceLink, parseDesktopDevice } from '@/module/devbox/desktop-link';
import { readBoundedBody } from '@/module/local-chats/http';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(req: Request) {
  const identity = parseSession((await cookies()).get(SESSION_COOKIE_NAME)?.value ?? '', true);
  const headers = { 'Cache-Control': 'no-store' };
  if (!identity || req.headers.has('origin')) return Response.json({ ok: false, error: '请登录 Weacon App' }, { status: 401, headers });
  try {
    const body = await readBoundedBody(req).then(text => JSON.parse(text)).catch(() => null);
    if (body?.capability === true && Object.keys(body).length === 1) {
      await ensureDesktopDeviceLink();
      return Response.json({ ok: true, state: 'new' }, { headers });
    }
    return Response.json({ ok: true, ...await desktopDeviceStatus(identity.ssoId, parseDesktopDevice(body)) }, { headers });
  } catch (error) {
    return error instanceof DesktopLinkError
      ? Response.json({ ok: false, code: error.code, error: error.message }, { status: error.status, headers })
      : Response.json({ ok: false, error: '平台暂时无法核对本机连接' }, { status: 503, headers });
  }
}
