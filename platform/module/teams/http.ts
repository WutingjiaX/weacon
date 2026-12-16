import 'server-only';

import { cookies } from 'next/headers';
import { NextResponse } from 'next/server';
import { SESSION_COOKIE_NAME, parseSession } from '../auth';
import type { SessionIdentity } from '../auth';
import { TeamError } from './errors';

export async function currentTeamIdentity() {
  const token = (await cookies()).get(SESSION_COOKIE_NAME)?.value;
  return token ? parseSession(token) : null;
}

/** Team membership rows historically contain either email or sso_id. */
export function teamActorIds(identity: SessionIdentity): string[] {
  return [...new Set([identity.email.trim(), identity.ssoId.trim()].filter(Boolean))];
}

export function parseTeamId(raw: string): number | null {
  const id = Number(raw);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

export function teamErrorResponse(error: unknown) {
  if (error instanceof TeamError) {
    return NextResponse.json({ ok: false, error: error.message, code: error.code }, { status: error.status });
  }
  return NextResponse.json(
    { ok: false, error: error instanceof Error ? error.message : String(error) },
    { status: 500 },
  );
}

export function unauthorizedTeamResponse() {
  return NextResponse.json({ ok: false, error: '未登录' }, { status: 401 });
}

export function invalidTeamIdResponse() {
  return NextResponse.json({ ok: false, error: '团队 ID 非法' }, { status: 400 });
}
