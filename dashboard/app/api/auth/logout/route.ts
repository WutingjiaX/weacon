import { cookies } from 'next/headers';
import { NextResponse } from 'next/server';
import { cookiePath, secureCookie, SESSION_COOKIE } from '@/module/auth';

export async function POST() {
  (await cookies()).set(SESSION_COOKIE, '', {
    httpOnly: true, sameSite: 'lax', secure: secureCookie(),
    path: cookiePath(), maxAge: 0,
  });
  return NextResponse.json({ ok: true });
}
