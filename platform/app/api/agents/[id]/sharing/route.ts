import { NextResponse } from 'next/server';
import { cookies } from 'next/headers';
import { SESSION_COOKIE_NAME, parseSession } from '@/module/auth';
import { DevboxSharingError, getDevboxSharing, setDevboxSharing } from '@/module/agents/access';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

async function identity() {
  const token = (await cookies()).get(SESSION_COOKIE_NAME)?.value;
  return token ? parseSession(token) : null;
}

export async function GET(_req: Request, { params: routeParams }: { params: Promise<{ id: string }> }) {
  const params = await routeParams;
  const actor = await identity();
  if (!actor) return NextResponse.json({ ok: false, error: '未登录' }, { status: 401 });
  try {
    return NextResponse.json({ ok: true, teams: await getDevboxSharing(params.id, actor) });
  } catch (error) {
    const status = error instanceof DevboxSharingError ? error.status : 500;
    return NextResponse.json({ ok: false, error: error instanceof Error ? error.message : String(error) }, { status });
  }
}

export async function PUT(req: Request, { params: routeParams }: { params: Promise<{ id: string }> }) {
  const params = await routeParams;
  const actor = await identity();
  if (!actor) return NextResponse.json({ ok: false, error: '未登录' }, { status: 401 });
  try {
    const body = await req.json().catch(() => null) as { teamIds?: unknown } | null;
    if (!body) return NextResponse.json({ ok: false, error: '请求 JSON 非法' }, { status: 400 });
    if (!Array.isArray(body.teamIds) || body.teamIds.some((id) => !Number.isSafeInteger(id) || Number(id) <= 0)) {
      return NextResponse.json({ ok: false, error: '团队列表非法' }, { status: 400 });
    }
    const teams = await setDevboxSharing(params.id, body.teamIds.map(Number), actor);
    return NextResponse.json({ ok: true, teams });
  } catch (error) {
    const status = error instanceof DevboxSharingError ? error.status : 500;
    return NextResponse.json({ ok: false, error: error instanceof Error ? error.message : String(error) }, { status });
  }
}
