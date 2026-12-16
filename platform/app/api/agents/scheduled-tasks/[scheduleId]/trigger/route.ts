import { NextResponse } from 'next/server';
import { AgentScheduleAccessError, authorizeAgentScheduleContext } from '@/module/scheduled-tasks/agent-context';
import { ScheduledTaskTriggerError, triggerScheduledTask } from '@/module/scheduled-tasks/trigger';
import { wakeScheduledTaskRuntime } from '@/module/scheduled-tasks/runtime';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(req: Request, { params: routeParams }: { params: Promise<{ scheduleId: string }> }) {
  const params = await routeParams;
  try {
    const body = await req.json();
    const context = await authorizeAgentScheduleContext(req, body ?? {});
    const run = await triggerScheduledTask(context.identity, params.scheduleId, body?.requestId);
    wakeScheduledTaskRuntime();
    return NextResponse.json({ ok: true, ...run }, { status: 202 });
  } catch (error) {
    const status = error instanceof ScheduledTaskTriggerError || error instanceof AgentScheduleAccessError
      ? error.status : error instanceof SyntaxError ? 400 : 503;
    return NextResponse.json({ ok: false, error: error instanceof Error ? error.message : String(error),
      ...(error instanceof ScheduledTaskTriggerError && error.runId ? { runId: error.runId } : {}),
    }, { status });
  }
}
