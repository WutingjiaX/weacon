import 'server-only';
import jwt from 'jsonwebtoken';

export const SESSION_COOKIE = 'weacon_dashboard_session';
export const SESSION_TTL = 7 * 24 * 3600;

export interface Identity { ssoId: string; username: string; email: string }

function sessionSecret() {
  const secret = process.env.DASHBOARD_SESSION_SECRET?.trim();
  if (!secret || secret.length < 32) throw new Error('Configure a private DASHBOARD_SESSION_SECRET');
  return secret;
}

export function cookiePath(): string {
  return process.env.NEXT_PUBLIC_BASE_PATH || '/';
}

export function secureCookie(): boolean {
  return process.env.DASHBOARD_PUBLIC_URL?.startsWith('https://') === true;
}

export function signSession(identity: Identity): string {
  return jwt.sign(
    { iss: 'weacon-dashboard', sub: identity.ssoId, user: identity.username, email: identity.email },
    sessionSecret(),
    { algorithm: 'HS256', expiresIn: SESSION_TTL },
  );
}

export function parseSession(token: string): Identity | null {
  try {
    const payload = jwt.verify(token, sessionSecret(), { algorithms: ['HS256'], issuer: 'weacon-dashboard' });
    if (typeof payload === 'string' || typeof payload.sub !== 'string') return null;
    return {
      ssoId: payload.sub,
      username: typeof payload.user === 'string' ? payload.user : '',
      email: typeof payload.email === 'string' ? payload.email : '',
    };
  } catch { return null; }
}
