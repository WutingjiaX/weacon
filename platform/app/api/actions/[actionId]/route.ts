import { NextResponse } from 'next/server';
import { cookies } from 'next/headers';
import { SESSION_COOKIE_NAME, parseSession } from '@/module/auth';
import { getActionRun } from '@/module/agents/action-history';
import { DevboxAccessError } from '@/module/agents/access';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

// GET /api/actions/[actionId] — proxy the DevBox-local audit timeline. Old
// callback rows remain a read-only fallback during agent rollout/offline use.
export async function GET(_req: Request, { params: routeParams }: { params: Promise<{ actionId: string }> }) {
  const params = await routeParams;
  const token = (await cookies()).get(SESSION_COOKIE_NAME)?.value;
  const identity = token ? parseSession(token) : null;
  if (!identity) {
    return NextResponse.json({ ok: false, error: '未登录' }, { status: 401 });
  }
  try {
    const events = await getActionRun(identity, params.actionId);
    return NextResponse.json({ ok: true, events });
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
