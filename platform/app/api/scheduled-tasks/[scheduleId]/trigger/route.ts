import { cookies } from 'next/headers';
import { NextResponse } from 'next/server';
import { SESSION_COOKIE_NAME, parseSession } from '@/module/auth';
import { ScheduledTaskTriggerError, triggerScheduledTask } from '@/module/scheduled-tasks/trigger';
import { wakeScheduledTaskRuntime } from '@/module/scheduled-tasks/runtime';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(req: Request, { params: routeParams }: { params: Promise<{ scheduleId: string }> }) {
  const params = await routeParams;
  const token = (await cookies()).get(SESSION_COOKIE_NAME)?.value;
  const actor = token ? parseSession(token) : null;
  if (!actor) return NextResponse.json({ ok: false, error: '未登录' }, { status: 401 });
  try {
    const body = await req.json();
    const run = await triggerScheduledTask(actor, params.scheduleId, body?.requestId);
    wakeScheduledTaskRuntime();
    return NextResponse.json({ ok: true, ...run }, { status: 202 });
  } catch (error) {
    const status = error instanceof ScheduledTaskTriggerError ? error.status : error instanceof SyntaxError ? 400 : 503;
    return NextResponse.json({ ok: false, error: error instanceof Error ? error.message : String(error),
      ...(error instanceof ScheduledTaskTriggerError && error.runId ? { runId: error.runId } : {}),
    }, { status });
  }
}
