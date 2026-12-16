import { NextResponse } from 'next/server';
import { cookies } from 'next/headers';
import { SESSION_COOKIE_NAME, getUserBySsoId, isSuperAdmin, parseSession, sessionCookiePath } from '@/module/auth';
import { listAgentsByOwner } from '@/module/agents/registry';
import { getAgentRelease } from '@/module/super-admin';
import { buildAgentUpdateStatus } from '@/app/lib/agentVersion';
import { plugins } from '@/module/integrations/plugins.mjs';
import { secureCookie } from '@/module/auth/config';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

// 登录页确认浏览器已保存有效 Cookie。只验签，避免查询资料或覆盖其他请求刚写入的 Cookie。
export async function HEAD() {
  const token = (await cookies()).get(SESSION_COOKIE_NAME)?.value;
  return new Response(null, {
    status: token && parseSession(token) ? 204 : 401,
    headers: { 'Cache-Control': 'no-store' },
  });
}

// GET /api/auth/me — 返回当前登录用户信息。未登录 / session 无效 → 401。
export async function GET() {
  const token = (await cookies()).get(SESSION_COOKIE_NAME)?.value;
  const identity = token ? parseSession(token) : null;
  if (!identity) {
    const response = NextResponse.json({ ok: false, error: '未登录' }, { status: 401 });
    if (token) {
      response.cookies.set(SESSION_COOKIE_NAME, '', {
        httpOnly: true, sameSite: 'lax', secure: secureCookie(), path: sessionCookiePath(), maxAge: 0,
      });
    }
    return response;
  }

  // session 是无状态的；拉一次 users 表拿最新资料（display name / avatar 可能已更新）。
  const [user, agentRelease] = await Promise.all([
    getUserBySsoId(identity.ssoId),
    Promise.all([getAgentRelease(), listAgentsByOwner(identity.ssoId)])
      .then(([release, agents]) => buildAgentUpdateStatus(release.target_version, agents))
      .catch(() => null),
  ]);
  const { bots, orca } = plugins();
  return NextResponse.json({
    ok: true,
    user: {
      integrations: { bots, orca },
      id: identity.ssoId,
      name: user?.name ?? identity.username,
      email: user?.email ?? identity.email,
      username: user?.username ?? identity.username,
      avatar: user?.avatar ?? null,
      isSuperAdmin: isSuperAdmin(identity),
    },
    agentRelease,
  });
}
