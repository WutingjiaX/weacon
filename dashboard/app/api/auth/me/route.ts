import { cookies } from 'next/headers';
import { NextResponse } from 'next/server';
import { parseSession, SESSION_COOKIE } from '@/module/auth';

export const dynamic = 'force-dynamic';
export async function GET() {
  const token = (await cookies()).get(SESSION_COOKIE)?.value;
  const user = token ? parseSession(token) : null;
  return user
    ? NextResponse.json({ ok: true, user })
    : NextResponse.json({ ok: false, error: '未登录' }, { status: 401 });
}
