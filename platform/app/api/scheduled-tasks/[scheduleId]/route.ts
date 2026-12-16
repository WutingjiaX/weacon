import { cookies } from 'next/headers';
import { NextResponse } from 'next/server';
import { SESSION_COOKIE_NAME, parseSession } from '@/module/auth';
import { deleteScheduledTask, getScheduledTask, getSchedulerHealth, listScheduledTaskRuns, setScheduledTaskEnabled, updateScheduledTask } from '@/module/scheduled-tasks/registry';
import { isChatProvider } from '@/module/tasks/providers';
import { dispatchAction } from '@/module/agents/registry';
import { requireDevboxUse } from '@/module/agents/access';
import { shanghaiWallClockUtc } from '@/module/scheduled-tasks/time';
import { parseIntervalTiming } from '@/module/scheduled-tasks/interval-input';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

async function identity() {
  const token = (await cookies()).get(SESSION_COOKIE_NAME)?.value;
  return token ? parseSession(token) : null;
}

export async function GET(_req: Request, { params: routeParams }: { params: Promise<{ scheduleId: string }> }) {
  const params = await routeParams;
  const actor = await identity();
  if (!actor) return NextResponse.json({ ok: false, error: '未登录' }, { status: 401 });
  const schedule = await getScheduledTask(actor.ssoId, params.scheduleId);
  if (!schedule) return NextResponse.json({ ok: false, error: '定时任务不存在' }, { status: 404 });
  const [runs, schedulerHealth] = await Promise.all([
    listScheduledTaskRuns(actor.ssoId, params.scheduleId), getSchedulerHealth(),
  ]);
  return NextResponse.json({ ok: true, schedule, runs, schedulerHealth });
}

export async function PUT(req: Request, { params: routeParams }: { params: Promise<{ scheduleId: string }> }) {
  const params = await routeParams;
  const actor = await identity();
  if (!actor) return NextResponse.json({ ok: false, error: '未登录' }, { status: 401 });
  try {
    const body = await req.json() as Record<string, unknown>;
    const name = String(body.name ?? '').trim();
    const prompt = String(body.prompt ?? '');
    const frequency = body.frequency === 'once' || body.frequency === 'weekly' || body.frequency === 'interval' ? body.frequency : 'daily';
    const weekday = frequency === 'weekly' ? Number(body.weekday) : null;
    const timeOfDay = frequency === 'interval' ? '' : String(body.timeOfDay ?? '');
    const runOnceAt = frequency === 'once' ? shanghaiWallClockUtc(String(body.runOnceAt ?? '')) : null;
    const interval = frequency === 'interval' ? parseIntervalTiming(body) : {};
    const provider = isChatProvider(body.provider) ? body.provider : null;
    const targetType = body.targetType === 'requirement' ? 'requirement' : 'task';
    const teamId = Number.isSafeInteger(body.teamId) && Number(body.teamId) > 0 ? Number(body.teamId) : null;
    const requirementId = Number.isSafeInteger(body.requirementId) && Number(body.requirementId) > 0 ? Number(body.requirementId) : null;
    const followerSsoIds = Array.isArray(body.followerSsoIds)
      ? [...new Set(body.followerSsoIds.filter((item): item is string => typeof item === 'string' && Boolean(item.trim())).map((item) => item.trim()))]
      : [];
    if (!name || name.length > 255) throw new Error('名称不能为空且最多 255 个字符');
    if (prompt.length > 100_000) throw new Error('Prompt 最多 100000 个字符');
    if ((frequency === 'daily' || frequency === 'weekly') && !/^([01]\d|2[0-3]):[0-5]\d$/.test(timeOfDay)) throw new Error('时间格式无效');
    if (frequency === 'weekly' && (!Number.isInteger(weekday) || weekday! < 1 || weekday! > 7)) throw new Error('请选择星期');
    if (frequency === 'once' && !runOnceAt) throw new Error('执行时间格式无效');
    const enabled = body.enabled === true;
    if (enabled && frequency === 'once' && runOnceAt! <= new Date()) throw new Error('请选择未来的执行时间');
    const agentId = String(body.agentId ?? '').trim() || null;
    const taskId = String(body.taskId ?? '').trim() || null;
    if (enabled && targetType === 'task' && agentId && provider) {
      await requireDevboxUse(agentId, actor);
      const capability = await dispatchAction(agentId, { type: 'aiagent-capabilities' }, { timeoutMs: 20_000, affectsCircuitBreaker: false });
      const response = (capability.body ?? {}) as { ok?: boolean; result?: { providers?: Record<string, { available?: boolean }> }; error?: string };
      if (!capability.ok || response.ok !== true) throw new Error(response.error || 'DevBox Agent 能力探测失败');
      if (!response.result?.providers?.[provider]?.available) throw new Error('所选 Agent 当前在该 DevBox 上不可用');
    }
    const schedule = await updateScheduledTask(actor, params.scheduleId, {
      name, enabled, targetType, teamId, requirementId, followerSsoIds, agentId, taskId, provider, prompt, frequency, weekday, timeOfDay, runOnceAt, ...interval,
    });
    if (!schedule) return NextResponse.json({ ok: false, error: '定时任务不存在' }, { status: 404 });
    return NextResponse.json({ ok: true, schedule });
  } catch (error) {
    return NextResponse.json({ ok: false, error: error instanceof Error ? error.message : String(error) }, { status: 400 });
  }
}

export async function PATCH(req: Request, { params: routeParams }: { params: Promise<{ scheduleId: string }> }) {
  const params = await routeParams;
  const actor = await identity();
  if (!actor) return NextResponse.json({ ok: false, error: '未登录' }, { status: 401 });
  try {
    const body = await req.json() as Record<string, unknown>;
    if (typeof body.enabled !== 'boolean') throw new Error('enabled 必须是布尔值');
    const current = await getScheduledTask(actor.ssoId, params.scheduleId);
    if (!current) return NextResponse.json({ ok: false, error: '定时任务不存在' }, { status: 404 });
    if (body.enabled && current.agent_id && current.provider) {
      await requireDevboxUse(current.agent_id, actor);
      const capability = await dispatchAction(current.agent_id, { type: 'aiagent-capabilities' }, { timeoutMs: 20_000, affectsCircuitBreaker: false });
      const response = (capability.body ?? {}) as { ok?: boolean; result?: { providers?: Record<string, { available?: boolean }> }; error?: string };
      if (!capability.ok || response.ok !== true) throw new Error(response.error || 'DevBox Agent 能力探测失败');
      if (!response.result?.providers?.[current.provider]?.available) throw new Error('所选 Agent 当前在该 DevBox 上不可用');
    }
    const schedule = await setScheduledTaskEnabled(actor, params.scheduleId, body.enabled);
    if (!schedule) return NextResponse.json({ ok: false, error: '定时任务不存在' }, { status: 404 });
    return NextResponse.json({ ok: true, schedule });
  } catch (error) {
    return NextResponse.json({ ok: false, error: error instanceof Error ? error.message : String(error) }, { status: 400 });
  }
}

export async function DELETE(_req: Request, { params: routeParams }: { params: Promise<{ scheduleId: string }> }) {
  const params = await routeParams;
  const actor = await identity();
  if (!actor) return NextResponse.json({ ok: false, error: '未登录' }, { status: 401 });
  const deleted = await deleteScheduledTask(actor.ssoId, params.scheduleId);
  return NextResponse.json({ ok: deleted }, { status: deleted ? 200 : 404 });
}
