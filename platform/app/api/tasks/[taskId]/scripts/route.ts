import { NextResponse } from 'next/server';
import { cookies } from 'next/headers';
import { SESSION_COOKIE_NAME, parseSession } from '@/module/auth';
import { dispatchTaskScript } from '@/module/tasks/scripts';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(_request: Request, { params: routeParams }: { params: Promise<{ taskId: string }> }) {
  const params = await routeParams;
  const token = (await cookies()).get(SESSION_COOKIE_NAME)?.value;
  const identity = token ? parseSession(token) : null;
  if (!identity) return NextResponse.json({ ok: false, error: '未登录' }, { status: 401 });
  try {
    const result = await dispatchTaskScript(identity.ssoId, params.taskId, 'list');
    return NextResponse.json({ ok: true, ...result as object });
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'LOCAL_CHAT_READ_ONLY') return NextResponse.json({ ok: false, code: error.code, error: error.message }, { status: 409 });
    return NextResponse.json({ ok: false, error: error instanceof Error ? error.message : String(error) }, { status: 502 });
  }
}
