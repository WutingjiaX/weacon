import { NextResponse } from 'next/server';
import { cookies } from 'next/headers';
import { SESSION_COOKIE_NAME, parseSession } from '@/module/auth';
import { dispatchTaskScript, type TaskScriptOperation } from '@/module/tasks/scripts';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

interface Context {
  params: Promise<{ taskId: string; repoName: string; scriptId: string }>;
}

async function identity() {
  const token = (await cookies()).get(SESSION_COOKIE_NAME)?.value;
  return token ? parseSession(token) : null;
}

export async function GET(request: Request, { params: routeParams }: Context) {
  const params = await routeParams;
  const viewer = await identity();
  if (!viewer) return NextResponse.json({ ok: false, error: '未登录' }, { status: 401 });
  try {
    const url = new URL(request.url);
    const result = await dispatchTaskScript(viewer.ssoId, params.taskId, 'logs', {
      repoName: params.repoName,
      scriptId: params.scriptId,
      stream: url.searchParams.get('stream') === 'stderr' ? 'stderr' : 'stdout',
      ...(url.searchParams.has('cursor') ? { cursor: Number(url.searchParams.get('cursor')) } : {}),
      limit: 64 * 1024,
    });
    return NextResponse.json({ ok: true, ...result as object });
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'LOCAL_CHAT_READ_ONLY') return NextResponse.json({ ok: false, code: error.code, error: error.message }, { status: 409 });
    return NextResponse.json({ ok: false, error: error instanceof Error ? error.message : String(error) }, { status: 502 });
  }
}

export async function POST(request: Request, { params: routeParams }: Context) {
  const params = await routeParams;
  const viewer = await identity();
  if (!viewer) return NextResponse.json({ ok: false, error: '未登录' }, { status: 401 });
  try {
    const body = await request.json().catch(() => ({})) as { operation?: string; runId?: string };
    if (body.operation !== 'start' && body.operation !== 'stop' && body.operation !== 'restart') {
      return NextResponse.json({ ok: false, error: 'operation 必须是 start、stop 或 restart' }, { status: 400 });
    }
    const result = await dispatchTaskScript(viewer.ssoId, params.taskId, body.operation as TaskScriptOperation, {
      repoName: params.repoName,
      scriptId: params.scriptId,
      ...(body.runId ? { runId: body.runId } : {}),
    });
    return NextResponse.json({ ok: true, result });
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'LOCAL_CHAT_READ_ONLY') return NextResponse.json({ ok: false, code: error.code, error: error.message }, { status: 409 });
    return NextResponse.json({ ok: false, error: error instanceof Error ? error.message : String(error) }, { status: 502 });
  }
}
