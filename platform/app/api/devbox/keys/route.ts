import { NextResponse } from 'next/server';
import { cookies } from 'next/headers';
import { SESSION_COOKIE_NAME, parseSession } from '@/module/auth';
import { createDevboxKey } from '@/module/devbox/keys';
import { getAgentRelease } from '@/module/super-admin';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

// POST /api/devbox/keys — 为当前登录用户签发一个一次性、10 分钟有效期的 DevBox 绑定 key。
// 前端拿返回的 key 和 Agent 目标版本拼出安装/启动命令；CLI 本身安装 registry latest。
// 需要登录态：从 weacon_session cookie 解析用户（与 /api/auth/me 同款）。
export async function POST(req: Request) {
  const token = (await cookies()).get(SESSION_COOKIE_NAME)?.value;
  const identity = token ? parseSession(token) : null;
  if (!identity) {
    return NextResponse.json({ ok: false, error: '未登录' }, { status: 401 });
  }

  try {
    const body = (await req.json().catch(() => ({}))) as { deviceType?: string; desktop?: { agentId?: unknown; requestId?: unknown } };
    const deviceType = body.deviceType === 'local' ? 'local' : 'devbox';
    if (body.desktop !== undefined) {
      const { DesktopLinkError, ensureDesktopDeviceLink, issueDesktopDeviceKey, parseDesktopDevice } = await import('@/module/devbox/desktop-link');
      const headers = { 'Cache-Control': 'no-store' };
      if (deviceType !== 'local' || req.headers.has('origin') || !parseSession(token!, true)) {
        return NextResponse.json({ ok: false, error: '桌面建联需要当前 App 登录会话' }, { status: 403, headers });
      }
      try {
        await ensureDesktopDeviceLink();
        const { agentId } = parseDesktopDevice(body.desktop);
        const release = await getAgentRelease().catch(() => null);
        const key = await issueDesktopDeviceKey(identity.ssoId, agentId, body.desktop.requestId, release?.target_version);
        return NextResponse.json({ ok: true, ...key, deviceType: 'local' }, { headers });
      } catch (error) {
        return error instanceof DesktopLinkError
          ? NextResponse.json({ ok: false, code: error.code, error: error.message }, { status: error.status, headers })
          : NextResponse.json({ ok: false, error: '平台暂时无法签发桌面建联凭据' }, { status: 503, headers });
      }
    }

    const [{ key, expiresAt, ttlSeconds, bindingId }, release] = await Promise.all([
      createDevboxKey(identity.ssoId, deviceType),
      getAgentRelease(),
    ]);
    return NextResponse.json({
      ok: true,
      key,
      deviceType,
      expiresAt: expiresAt.toISOString(),
      ttlSeconds,
      bindingId,
      agentVersion: release.target_version,
    });
  } catch (err) {
    return NextResponse.json(
      { ok: false, error: err instanceof Error ? err.message : String(err) },
      { status: 500 },
    );
  }
}
