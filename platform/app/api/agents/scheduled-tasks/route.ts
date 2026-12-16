import { NextResponse } from 'next/server';
import { dispatchAction } from '@/module/agents/registry';
import {
  createConfiguredScheduledTask,
  getScheduledTaskByRequestId,
  listScheduledTasks,
  ScheduledTaskIdempotencyConflictError,
  type ScheduledTaskUpdate,
} from '@/module/scheduled-tasks/registry';
import { AgentScheduleAccessError, authorizeAgentScheduleContext } from '@/module/scheduled-tasks/agent-context';
import { shanghaiWallClockUtc } from '@/module/scheduled-tasks/time';
import { parseIntervalTiming } from '@/module/scheduled-tasks/interval-input';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(req: Request) {
  try {
    const url = new URL(req.url);
    const input = Object.fromEntries(url.searchParams);
    const context = await authorizeAgentScheduleContext(req, input);
    const schedules = await listScheduledTasks(context.ownerSsoId);
    return NextResponse.json({ ok: true, schedules });
  } catch (error) {
    const status = error instanceof AgentScheduleAccessError ? error.status : 500;
    return NextResponse.json({ ok: false, error: error instanceof Error ? error.message : String(error) }, { status });
  }
}

export async function POST(req: Request) {
  try {
    const body = await req.json() as Record<string, unknown>;
    const context = await authorizeAgentScheduleContext(req, body);
    const { agentId, taskId, provider, ownerSsoId } = context;
    const requestId = String(body.requestId ?? '').trim();
    const polltaskId = String(body.polltaskId ?? '').trim() || null;
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(requestId)) {
      return NextResponse.json({ ok: false, error: 'invalid request id' }, { status: 400 });
    }
    if (polltaskId && polltaskId.length > 255) {
      return NextResponse.json({ ok: false, error: 'invalid poll task id' }, { status: 400 });
    }

    const name = String(body.name ?? '').trim();
    const prompt = String(body.prompt ?? '').trim();
    const frequency = body.frequency === 'once' || body.frequency === 'weekly' || body.frequency === 'daily' || body.frequency === 'interval'
      ? body.frequency : null;
    const weekday = frequency === 'weekly' ? Number(body.weekday) : null;
    const timeOfDay = frequency === 'interval' ? '' : String(body.timeOfDay ?? '').trim();
    const runOnceAt = frequency === 'once' ? shanghaiWallClockUtc(String(body.runOnceAt ?? '')) : null;
    const interval = frequency === 'interval' ? parseIntervalTiming(body) : {};
    if (!name || name.length > 255) throw new Error('名称不能为空且最多 255 个字符');
    if (!prompt || prompt.length > 100_000) throw new Error('Prompt 不能为空且最多 100000 个字符');
    if (!frequency) throw new Error('频率必须是 once、daily、weekly 或 interval');
    if ((frequency === 'daily' || frequency === 'weekly') && !/^([01]\d|2[0-3]):[0-5]\d$/.test(timeOfDay)) throw new Error('时间格式无效');
    if (frequency === 'weekly' && (!Number.isInteger(weekday) || weekday! < 1 || weekday! > 7)) throw new Error('星期格式无效');
    if (frequency === 'once' && !runOnceAt) throw new Error('一次性执行时间格式无效');

    const input: ScheduledTaskUpdate = {
      name, prompt, frequency, weekday, timeOfDay, enabled: true, targetType: 'task' as const, teamId: null,
      runOnceAt, requirementId: null, followerSsoIds: [], agentId, taskId, provider, polltaskId, ...interval,
    };
    const existing = await getScheduledTaskByRequestId(ownerSsoId, requestId);
    if (existing) {
      const schedule = await createConfiguredScheduledTask(ownerSsoId, requestId, input);
      return NextResponse.json({ ok: true, schedule });
    }

    const capability = await dispatchAction(agentId, { type: 'aiagent-capabilities' }, { timeoutMs: 20_000, affectsCircuitBreaker: false });
    const capabilityBody = (capability.body ?? {}) as { ok?: boolean; result?: { providers?: Record<string, { available?: boolean }> }; error?: string };
    if (!capability.ok || capabilityBody.ok !== true || !capabilityBody.result?.providers?.[provider]?.available) {
      return NextResponse.json({ ok: false, error: capabilityBody.error || 'current AI Agent is unavailable' }, { status: 409 });
    }

    const schedule = await createConfiguredScheduledTask(ownerSsoId, requestId, input);
    return NextResponse.json({ ok: true, schedule });
  } catch (error) {
    if (error instanceof AgentScheduleAccessError) {
      return NextResponse.json({ ok: false, error: error.message }, { status: error.status });
    }
    if (error instanceof ScheduledTaskIdempotencyConflictError) {
      return NextResponse.json({ ok: false, error: error.message }, { status: 409 });
    }
    return NextResponse.json({ ok: false, error: error instanceof Error ? error.message : String(error) }, { status: 400 });
  }
}
