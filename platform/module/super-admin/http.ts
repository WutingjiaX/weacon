import 'server-only';

import { cookies } from 'next/headers';
import { NextResponse } from 'next/server';
import { SESSION_COOKIE_NAME, isSuperAdmin, parseSession } from '../auth';
import type { SessionIdentity } from '../auth';
import { SuperAdminError, superAdminErrors } from './errors';

export async function currentSuperAdmin(): Promise<SessionIdentity | null> {
  const token = (await cookies()).get(SESSION_COOKIE_NAME)?.value;
  const identity = token ? parseSession(token) : null;
  return identity && isSuperAdmin(identity) ? identity : null;
}

export async function requireSuperAdmin(): Promise<SessionIdentity> {
  const identity = await currentSuperAdmin();
  if (!identity) throw superAdminErrors.forbidden();
  return identity;
}

export function parsePositiveId(raw: string): number | null {
  const id = Number(raw);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

export function superAdminErrorResponse(error: unknown) {
  if (error instanceof SuperAdminError) {
    return NextResponse.json({ ok: false, error: error.message, code: error.code }, { status: error.status });
  }
  return NextResponse.json(
    { ok: false, error: error instanceof Error ? error.message : String(error) },
    { status: 500 },
  );
}
