import { secureCookie } from '@/module/auth/config';
import { NextResponse } from 'next/server';
import { cookies } from 'next/headers';
import { SESSION_COOKIE_NAME, sessionCookiePath } from '@/module/auth';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

// POST /api/auth/logout — 清除 session cookie。session 无状态，无需删 DB。
// 删除写回一条同名同 Path 的过期 cookie，属性与 /api/auth/exchange 写入时完全一致
// （path/httpOnly/sameSite/secure）——属性不匹配浏览器可能不覆盖，登出就删不掉，
// 会被 middleware 当成"仍登录"弹回首页。
export async function POST() {
  (await cookies()).set(SESSION_COOKIE_NAME, '', {
    httpOnly: true,
    sameSite: 'lax',
    secure: secureCookie(),
    path: sessionCookiePath(),
    maxAge: 0,
  });
  return NextResponse.json({ ok: true });
}
