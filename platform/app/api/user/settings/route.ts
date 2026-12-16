import { NextResponse } from 'next/server';
import { cookies } from 'next/headers';
import { SESSION_COOKIE_NAME, parseSession } from '@/module/auth';
import {
  getUserSettings,
  setClaudeAutoContinueEnabled,
  setSelectedTeamId,
  setSubagentEnabled,
} from '@/module/auth/user-settings';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

async function identityOr401() {
  const token = (await cookies()).get(SESSION_COOKIE_NAME)?.value;
  return token ? parseSession(token) : null;
}

// GET /api/user/settings — 读当前登录用户的个人配置（含 subagentEnabled）。
export async function GET() {
  const identity = await identityOr401();
  if (!identity) return NextResponse.json({ ok: false, error: '未登录' }, { status: 401 });
  try {
    const settings = await getUserSettings(identity.ssoId);
    return NextResponse.json({ ok: true, settings });
  } catch (err) {
    return NextResponse.json({ ok: false, error: err instanceof Error ? err.message : String(err) }, { status: 500 });
  }
}

// POST /api/user/settings — 更新个人配置（支持局部更新）。
export async function POST(req: Request) {
  const identity = await identityOr401();
  if (!identity) return NextResponse.json({ ok: false, error: '未登录' }, { status: 401 });
  try {
    const body = (await req.json().catch(() => ({}))) as {
      subagentEnabled?: unknown;
      claudeAutoContinueEnabled?: unknown;
      selectedTeamId?: unknown;
    };
    const hasSubagentEnabled = body.subagentEnabled !== undefined;
    const hasClaudeAutoContinueEnabled = body.claudeAutoContinueEnabled !== undefined;
    const hasSelectedTeamId = body.selectedTeamId !== undefined;
    if (!hasSubagentEnabled && !hasClaudeAutoContinueEnabled && !hasSelectedTeamId) {
      return NextResponse.json({ ok: false, error: '没有可更新的配置' }, { status: 400 });
    }
    if (hasSubagentEnabled) {
      if (typeof body.subagentEnabled !== 'boolean') {
        return NextResponse.json({ ok: false, error: 'subagentEnabled must be a boolean' }, { status: 400 });
      }
      await setSubagentEnabled(identity.ssoId, body.subagentEnabled);
    }
    if (hasClaudeAutoContinueEnabled) {
      if (typeof body.claudeAutoContinueEnabled !== 'boolean') {
        return NextResponse.json({ ok: false, error: 'claudeAutoContinueEnabled must be a boolean' }, { status: 400 });
      }
      await setClaudeAutoContinueEnabled(identity.ssoId, body.claudeAutoContinueEnabled);
    }
    if (hasSelectedTeamId) {
      if (
        body.selectedTeamId !== null
        && (!Number.isSafeInteger(body.selectedTeamId) || Number(body.selectedTeamId) <= 0)
      ) {
        return NextResponse.json({ ok: false, error: 'selectedTeamId must be a positive integer or null' }, { status: 400 });
      }
      await setSelectedTeamId(identity.ssoId, body.selectedTeamId as number | null);
    }
    const settings = await getUserSettings(identity.ssoId);
    return NextResponse.json({ ok: true, settings });
  } catch (err) {
    return NextResponse.json({ ok: false, error: err instanceof Error ? err.message : String(err) }, { status: 500 });
  }
}
