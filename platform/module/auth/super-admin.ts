import 'server-only';

import type { SessionIdentity } from './session';

function normalizeEmail(value: string): string {
  return value.trim().toLowerCase();
}

export function superAdminEmails(): ReadonlySet<string> {
  const configured = process.env.WEACON_SUPER_ADMIN_EMAILS?.split(',') ?? [];
  return new Set(
    configured
      .map(normalizeEmail)
      .filter(Boolean),
  );
}

export function isSuperAdmin(identity: Pick<SessionIdentity, 'email' | 'ssoId'>): boolean {
  const allowed = superAdminEmails();
  return [identity.email, identity.ssoId].some((value) => allowed.has(normalizeEmail(value)));
}
