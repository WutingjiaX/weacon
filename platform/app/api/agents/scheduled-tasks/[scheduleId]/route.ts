import { NextResponse } from 'next/server';
import { dispatchAction } from '@/module/agents/registry';
import { AgentScheduleAccessError, authorizeAgentScheduleContext } from '@/module/scheduled-tasks/agent-context';
import {
  deleteScheduledTask,
  getScheduledTask,
  scheduleTiming,
  setScheduledTaskEnabled,
  updateScheduledTask,
  type ScheduledTaskRow,
} from '@/module/scheduled-tasks/registry';
import { databaseUtc, shanghaiWallClockUtc } from '@/module/scheduled-tasks/time';
import { parseIntervalTiming } from '@/module/scheduled-tasks/interval-input';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

function followers(schedule: ScheduledTaskRow): string[] {
  if (Array.isArray(schedule.follower_sso_ids)) return schedule.follower_sso_ids;
  if (typeof schedule.follower_sso_ids !== 'string') return [];
  try {
    const parsed = JSON.parse(schedule.follower_sso_ids) as unknown;
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === 'string') : [];
  } catch {
    return [];
  }
}

async function ownedSchedule(context: Awaited<ReturnType<typeof authorizeAgentScheduleContext>>, scheduleId: string) {
  return getScheduledTask(context.ownerSsoId, scheduleId);
}

async function ensureProviderAvailable(agentId: string, provider: string): Promise<void> {
  const capability = await dispatchAction(agentId, { type: 'aiagent-capabilities' }, { timeoutMs: 20_000, affectsCircuitBreaker: false });
  const result = (capability.body ?? {}) as { ok?: boolean; result?: { providers?: Record<string, { available?: boolean }> }; error?: string };
  if (!capability.ok || result.ok !== true || !result.result?.providers?.[provider]?.available) {
    throw new Error(result.error || 'current AI Agent is unavailable');
  }
}

function errorResponse(error: unknown) {
  const status = error instanceof AgentScheduleAccessError ? error.status : 400;
  return NextResponse.json({ ok: false, error: error instanceof Error ? error.message : String(error) }, { status });
}

export async function PUT(req: Request, { params: routeParams }: { params: Promise<{ scheduleId: string }> }) {
  const params = await routeParams;
  try {
    const body = await req.json() as Record<string, unknown>;
    const context = await authorizeAgentScheduleContext(req, body);
    const current = await ownedSchedule(context, params.scheduleId);
    if (!current) return NextResponse.json({ ok: false, error: 'scheduled task not found for current user' }, { status: 404 });

    const name = 'name' in body ? String(body.name ?? '').trim() : current.name;
    const prompt = 'prompt' in body ? String(body.prompt ?? '').trim() : (current.prompt ?? '');
    const frequency = 'frequency' in body ? body.frequency : current.frequency;
    if (!name || name.length > 255) throw new Error('name must contain 1-255 characters');
    if (prompt.length > 100_000) throw new Error('prompt must contain at most 100000 characters');
    if (frequency !== 'once' && frequency !== 'daily' && frequency !== 'weekly' && frequency !== 'interval') {
      throw new Error('frequency must be once, daily, weekly, or interval');
    }
    if (!('frequency' in body) && current.frequency === 'once' && 'timeOfDay' in body) {
      throw new Error('a one-time schedule must be changed with runOnceAt, not timeOfDay');
    }
    if (frequency !== 'interval' && ['intervalStartAt', 'intervalMinutes', 'intervalEndAt'].some((key) => key in body)) {
      throw new Error('interval fields require an interval schedule');
    }
    if (frequency === 'interval' && ('timeOfDay' in body || 'runOnceAt' in body || 'weekday' in body)) {
      throw new Error('an interval schedule uses intervalStartAt, intervalMinutes, and intervalEndAt');
    }
    const interval = frequency === 'interval'
      ? parseIntervalTiming(body, current.frequency === 'interval' ? scheduleTiming(current) : undefined)
      : {};

    const weekday = frequency === 'weekly'
      ? ('weekday' in body ? Number(body.weekday) : current.weekday)
      : null;
    const timeOfDay = frequency === 'once' || frequency === 'interval'
      ? ''
      : ('timeOfDay' in body ? String(body.timeOfDay ?? '').trim() : current.time_of_day);
    const runOnceAt = frequency === 'once'
      ? ('runOnceAt' in body ? shanghaiWallClockUtc(String(body.runOnceAt ?? '')) : databaseUtc(current.run_once_at ?? ''))
      : null;
    if (frequency === 'weekly' && (!Number.isInteger(weekday) || weekday! < 1 || weekday! > 7)) throw new Error('weekday must be an integer from 1 (Monday) to 7 (Sunday)');
    if ((frequency === 'daily' || frequency === 'weekly') && !/^([01]\d|2[0-3]):[0-5]\d$/.test(timeOfDay)) throw new Error('time must use HH:mm in Asia/Shanghai');
    if (frequency === 'once' && !runOnceAt) throw new Error('once time must use YYYY-MM-DD HH:mm in Asia/Shanghai');
    if (frequency === 'once' && ('frequency' in body || 'runOnceAt' in body) && runOnceAt! <= new Date()) {
      throw new Error('choose a future one-time schedule');
    }
    const schedule = await updateScheduledTask(context.identity, params.scheduleId, {
      name,
      enabled: Boolean(current.enabled),
      targetType: current.target_type,
      teamId: current.team_id,
      requirementId: current.requirement_id,
      agentId: current.agent_id,
      taskId: current.task_id,
      provider: current.provider,
      prompt,
      followerSsoIds: followers(current),
      frequency,
      weekday,
      timeOfDay,
      runOnceAt,
      ...interval,
    });
    if (!schedule) return NextResponse.json({ ok: false, error: 'scheduled task not found for current user' }, { status: 404 });
    return NextResponse.json({ ok: true, schedule });
  } catch (error) {
    return errorResponse(error);
  }
}

export async function PATCH(req: Request, { params: routeParams }: { params: Promise<{ scheduleId: string }> }) {
  const params = await routeParams;
  try {
    const body = await req.json() as Record<string, unknown>;
    const context = await authorizeAgentScheduleContext(req, body);
    const current = await ownedSchedule(context, params.scheduleId);
    if (!current) return NextResponse.json({ ok: false, error: 'scheduled task not found for current user' }, { status: 404 });
    if (typeof body.enabled !== 'boolean') throw new Error('enabled must be a boolean');
    if (body.enabled && current.target_type === 'task' && current.agent_id && current.provider) {
      await ensureProviderAvailable(current.agent_id, current.provider);
    }
    const schedule = await setScheduledTaskEnabled(context.identity, params.scheduleId, body.enabled);
    if (!schedule) return NextResponse.json({ ok: false, error: 'scheduled task not found for current user' }, { status: 404 });
    return NextResponse.json({ ok: true, schedule });
  } catch (error) {
    return errorResponse(error);
  }
}

export async function DELETE(req: Request, { params: routeParams }: { params: Promise<{ scheduleId: string }> }) {
  const params = await routeParams;
  try {
    const body = await req.json() as Record<string, unknown>;
    const context = await authorizeAgentScheduleContext(req, body);
    const current = await ownedSchedule(context, params.scheduleId);
    if (!current) return NextResponse.json({ ok: false, error: 'scheduled task not found for current user' }, { status: 404 });
    const deleted = await deleteScheduledTask(context.ownerSsoId, params.scheduleId);
    return NextResponse.json({ ok: deleted }, { status: deleted ? 200 : 404 });
  } catch (error) {
    return errorResponse(error);
  }
}
