import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

export const loginToken = () => randomBytes(32).toString('base64url');
export const validLoginToken = (value) => typeof value === 'string' && /^[A-Za-z0-9_-]{43}$/.test(value);
export const hashLoginToken = (value) => createHash('sha256').update(value).digest('hex');
export const pkceChallenge = (verifier) => createHash('sha256').update(verifier).digest('base64url');

export function matchesLoginToken(a, b) {
  return typeof a === 'string' && typeof b === 'string' && a.length === b.length
    && /^[\x00-\x7f]*$/.test(a) && /^[\x00-\x7f]*$/.test(b)
    && timingSafeEqual(Buffer.from(a), Buffer.from(b));
}

export function desktopEnvironment(raw, basePath) {
  if (!raw) return null;
  try {
    const url = new URL(raw);
    if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash
      || url.pathname.replace(/\/$/, '') !== basePath) return null;
    return url.origin + basePath;
  } catch {
    return null;
  }
}

export function desktopCallback(code, state) {
  if (!validLoginToken(code) || !validLoginToken(state)) throw new Error('Invalid desktop login callback');
  return 'weacon-desktop://auth/callback?' + new URLSearchParams({ code, state });
}
