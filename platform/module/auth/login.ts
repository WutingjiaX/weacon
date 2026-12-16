import 'server-only';
import { cookies } from 'next/headers';
import { SESSION_COOKIE_NAME, SESSION_TTL_SECONDS, sessionCookiePath, secureCookie } from './config';
import { signSession } from './session';
import { upsertUserFromClaims } from './users';

export async function login(claims: { email: string; username: string; display_name?: string }) {
  const { ssoId, user } = await upsertUserFromClaims(claims);
  const token = signSession({ ssoId, username: user.username ?? '', email: user.email ?? '' });
  (await cookies()).set(SESSION_COOKIE_NAME, token, {
    httpOnly: true, sameSite: 'lax', secure: secureCookie(), path: sessionCookiePath(), maxAge: SESSION_TTL_SECONDS,
  });
}
