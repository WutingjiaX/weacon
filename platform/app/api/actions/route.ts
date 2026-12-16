import { NextResponse } from 'next/server';
import { cookies } from 'next/headers';
import { SESSION_COOKIE_NAME, parseSession } from '@/module/auth';
import { listActionRuns } from '@/module/agents/action-history';
import { DevboxAccessError } from '@/module/agents/access';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

// GET /api/actions?agentId=... — list runs for one DevBox after applying the
// same owner/team-share use ACL as other DevBox operations.
export async function GET(req: Request) {
  const token = (await cookies()).get(SESSION_COOKIE_NAME)?.value;
  const identity = token ? parseSession(token) : null;
  if (!identity) {
    return NextResponse.json({ ok: false, error: '未登录' }, { status: 401 });
  }
  const agentId = new URL(req.url).searchParams.get('agentId')?.trim();
  if (!agentId) {
    return NextResponse.json({ ok: false, error: '缺少 agentId' }, { status: 400 });
  }
  try {
    const runs = await listActionRuns(identity, agentId);
    return NextResponse.json({ ok: true, runs });
  } catch (err) {
    if (err instanceof DevboxAccessError) {
      return NextResponse.json({ ok: false, error: err.message }, { status: err.status });
    }
    return NextResponse.json(
      { ok: false, error: err instanceof Error ? err.message : String(err) },
      { status: 500 },
    );
  }
}
