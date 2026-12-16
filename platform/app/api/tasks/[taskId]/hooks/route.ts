import { NextResponse } from 'next/server';
import { cookies } from 'next/headers';
import { SESSION_COOKIE_NAME, parseSession } from '@/module/auth';
import { getTaskForViewer } from '@/module/tasks/registry';
import { cancelTaskAutomation, listTaskAutomations, rescanTaskAutomations, retryTaskAutomation } from '@/module/tasks/automations';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(_req: Request, { params: routeParams }: { params: Promise<{ taskId: string }> }) {
  const params = await routeParams;
  const token = (await cookies()).get(SESSION_COOKIE_NAME)?.value;
  const identity = token ? parseSession(token) : null;
  if (!identity) return NextResponse.json({ ok: false, error: '未登录' }, { status: 401 });
  try {
    const task = await getTaskForViewer(identity.ssoId, params.taskId);
    if (!task) return NextResponse.json({ ok: false, error: 'task not found' }, { status: 404 });
    if (task.workspace_kind === 'local') return (await import('@/module/local-chats/access')).localReadOnlyResponse(task)!;
    const local = await listTaskAutomations(identity.ssoId, params.taskId);
    return NextResponse.json({ ok: true, ...local });
  } catch (error) {
    return NextResponse.json(
      { ok: false, error: error instanceof Error ? error.message : String(error) },
      { status: 500 },
    );
  }
}

export async function POST(req: Request, { params: routeParams }: { params: Promise<{ taskId: string }> }) {
  const params = await routeParams;
  const token = (await cookies()).get(SESSION_COOKIE_NAME)?.value;
  const identity = token ? parseSession(token) : null;
  if (!identity) return NextResponse.json({ ok: false, error: '未登录' }, { status: 401 });
  try {
    const body = await req.json() as { operation?: unknown; executionKey?: unknown; executionKeys?: unknown };
    if (body.operation === 'scan') {
      await rescanTaskAutomations(identity.ssoId, params.taskId);
    } else if (body.operation === 'cancel') {
      const cancelled = await cancelTaskAutomation(identity.ssoId, params.taskId);
      return NextResponse.json({ ok: true, cancelled });
    } else if (body.operation === 'retry' && typeof body.executionKey === 'string') {
      await retryTaskAutomation(identity.ssoId, params.taskId, body.executionKey);
    } else if (
      body.operation === 'retry'
      && Array.isArray(body.executionKeys)
      && body.executionKeys.every((key): key is string => typeof key === 'string')
    ) {
      await retryTaskAutomation(identity.ssoId, params.taskId, body.executionKeys);
    } else {
      return NextResponse.json({ ok: false, error: '无效的操作' }, { status: 400 });
    }
    return NextResponse.json({ ok: true });
  } catch (error) {
    return NextResponse.json(
      { ok: false, error: error instanceof Error ? error.message : String(error) },
      { status: 502 },
    );
  }
}
