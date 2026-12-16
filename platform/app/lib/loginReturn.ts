export const REAUTH_PARAM = 'reauth';

/**
 * Accept only an application-local path under the configured Next.js basePath.
 * The fallback must itself be a trusted application path.
 */
export function sanitizeInternalReturnPath(
  raw: string | null | undefined,
  basePath: string,
  fallback: string,
): string {
  const value = raw?.trim() ?? '';
  if (!value || /[\r\n\\]/.test(value) || !value.startsWith('/') || value.startsWith('//')) {
    return fallback;
  }

  try {
    const placeholder = 'http://return.local';
    const parsed = new URL(value, placeholder);
    const withinBasePath = !basePath
      || parsed.pathname === basePath
      || parsed.pathname.startsWith(`${basePath}/`);
    if (parsed.origin !== placeholder || parsed.pathname.startsWith('//') || !withinBasePath) return fallback;
    return `${parsed.pathname}${parsed.search}${parsed.hash}`;
  } catch {
    return fallback;
  }
}

/** The final destination must leave the login flow. SSO callbacks use the lower-level sanitizer. */
export function sanitizePostLoginPath(raw: string | null, basePath: string, fallback: string): string {
  const destination = sanitizeInternalReturnPath(raw, basePath, fallback);
  const path = destination.split(/[?#]/, 1)[0];
  // A single PKCE completion URL may continue the signed desktop login.
  if (path === basePath + '/api/auth/desktop/complete' && /^\?state=[a-zA-Z0-9_-]{43}$/.test(destination.slice(path.length))) return destination;
  return path === `${basePath}/login` || path === `${basePath}/login/`
    || path === `${basePath}/api/auth` || path.startsWith(`${basePath}/api/auth/`) ? fallback : destination;
}
