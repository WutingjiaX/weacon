import 'server-only';

export const SESSION_COOKIE_NAME = 'weacon_session';
export const SESSION_TTL_SECONDS = 7 * 24 * 3600;

export function configuredSessionSecret(): string | null {
  const secret = process.env.WEACON_SESSION_SECRET?.trim();
  return secret && secret.length >= 32 ? secret : null;
}

export const sessionSigningSecret = configuredSessionSecret;

export function sessionSecret(): string {
  const secret = configuredSessionSecret();
  if (!secret) throw new Error('A private WEACON_SESSION_SECRET is required');
  return secret;
}

export function sessionCookiePath(): string {
  return process.env.NEXT_PUBLIC_BASE_PATH || '/';
}

export function secureCookie(): boolean {
  return process.env.WEACON_PUBLIC_URL?.startsWith('https://') === true;
}
