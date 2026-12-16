import { cookies } from 'next/headers';
import { authenticate, loginBody } from '../../../../../shared/accounts.mjs';
import { cookiePath, SESSION_COOKIE, SESSION_TTL, signSession, secureCookie } from '@/module/auth';

export async function POST(req: Request) {
  if (req.headers.get('content-type')?.split(';')[0] !== 'application/json') return new Response(null, { status: 415 });
  if (!process.env.DASHBOARD_ACCOUNTS) return Response.json({ ok: false }, { status: 503 });
  try {
    const identity = await authenticate(process.env.DASHBOARD_ACCOUNTS, await loginBody(req));
    if (!identity) return Response.json({ ok: false }, { status: 401 });
    (await cookies()).set(SESSION_COOKIE, signSession(identity), {
      httpOnly: true, sameSite: 'lax', secure: secureCookie(), path: cookiePath(), maxAge: SESSION_TTL,
    });
    return Response.json({ ok: true }, { headers: { 'Cache-Control': 'no-store' } });
  } catch {
    return Response.json({ ok: false }, { status: 503 });
  }
}
