import { getAgentId } from './identity.js';
import type { TaskContext } from './task-context.js';

type ScheduleFrequency = 'once' | 'daily' | 'weekly' | 'interval';

interface IntervalScheduleInput {
  intervalStartAt?: string;
  intervalMinutes?: number;
  intervalEndAt?: string | null;
}

export interface ScheduledTaskCreateInput extends IntervalScheduleInput {
  requestId: string;
  polltaskId: string | null;
  name: string;
  prompt: string;
  frequency: ScheduleFrequency;
  weekday: number | null;
  timeOfDay: string;
  runOnceAt: string | null;
}

export interface ScheduledTaskUpdateInput extends IntervalScheduleInput {
  name?: string;
  prompt?: string;
  frequency?: ScheduleFrequency;
  weekday?: number | null;
  timeOfDay?: string;
  runOnceAt?: string | null;
}

function isValidShanghaiWallClock(value: string): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2})$/.exec(value);
  if (!match) return false;
  const [, year, month, day, hour, minute] = match.map(Number);
  if (month < 1 || month > 12 || hour > 23 || minute > 59) return false;
  const instant = new Date(Date.UTC(year, month - 1, day, hour, minute));
  return instant.getUTCFullYear() === year && instant.getUTCMonth() === month - 1
    && instant.getUTCDate() === day && instant.getUTCHours() === hour && instant.getUTCMinutes() === minute;
}

function isScheduleFrequency(value: unknown): value is ScheduleFrequency {
  return value === 'once' || value === 'daily' || value === 'weekly' || value === 'interval';
}

function validateIntervalFields(input: Record<string, unknown>): IntervalScheduleInput {
  const result: IntervalScheduleInput = {};
  if ('intervalStartAt' in input) {
    const start = String(input.intervalStartAt ?? '').trim();
    if (start !== 'now' && !isValidShanghaiWallClock(start)) {
      throw new Error('interval start must use YYYY-MM-DD HH:mm in Asia/Shanghai or now');
    }
    result.intervalStartAt = start;
  }
  if ('intervalMinutes' in input) {
    const minutes = input.intervalMinutes;
    if (typeof minutes !== 'number' || !Number.isInteger(minutes) || minutes < 1 || minutes > 0xffffffff) {
      throw new Error('interval minutes must be a positive integer up to 4294967295');
    }
    result.intervalMinutes = minutes;
  }
  if ('intervalEndAt' in input) {
    const end = input.intervalEndAt === null ? null : String(input.intervalEndAt ?? '').trim();
    if (end !== null && !isValidShanghaiWallClock(end)) {
      throw new Error('interval end must use YYYY-MM-DD HH:mm in Asia/Shanghai or be permanent');
    }
    if (end && result.intervalStartAt && result.intervalStartAt !== 'now' && end < result.intervalStartAt) {
      throw new Error('interval end cannot be before the start');
    }
    result.intervalEndAt = end;
  }
  return result;
}

export function validateScheduledTaskInput(value: unknown): ScheduledTaskCreateInput {
  const input = value && typeof value === 'object' ? value as Record<string, unknown> : {};
  const requestId = String(input.requestId ?? '').trim();
  const polltaskId = String(input.polltaskId ?? '').trim() || null;
  const name = String(input.name ?? '').trim();
  const prompt = String(input.prompt ?? '').trim();
  const frequency = input.frequency;
  const weekday = frequency === 'weekly' ? Number(input.weekday) : null;
  const timeOfDay = String(input.timeOfDay ?? '').trim();
  const runOnceAt = frequency === 'once' ? String(input.runOnceAt ?? '').trim() : null;
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(requestId)) {
    throw new Error('requestId must be a UUID');
  }
  if (polltaskId && polltaskId.length > 255) throw new Error('polltaskId must contain at most 255 characters');
  if (!name || name.length > 255) throw new Error('name must contain 1-255 characters');
  if (!prompt || prompt.length > 100_000) throw new Error('prompt must contain 1-100000 characters');
  if (!isScheduleFrequency(frequency)) throw new Error('frequency must be once, daily, weekly, or interval');
  if ((frequency === 'daily' || frequency === 'weekly') && !/^([01]\d|2[0-3]):[0-5]\d$/.test(timeOfDay)) throw new Error('time must use HH:mm in Asia/Shanghai');
  if (frequency === 'once' && !isValidShanghaiWallClock(runOnceAt ?? '')) {
    throw new Error('once time must use YYYY-MM-DD HH:mm in Asia/Shanghai');
  }
  if (frequency === 'weekly' && (!Number.isInteger(weekday) || weekday! < 1 || weekday! > 7)) {
    throw new Error('weekday must be an integer from 1 (Monday) to 7 (Sunday)');
  }
  const interval = frequency === 'interval' ? validateIntervalFields(input) : {};
  if (frequency === 'interval' && (!interval.intervalStartAt || !interval.intervalMinutes)) {
    throw new Error('interval schedules require a start time and interval minutes');
  }
  return { requestId, polltaskId, name, prompt, frequency, weekday, timeOfDay, runOnceAt, ...interval };
}

export function validateScheduledTaskUpdateInput(value: unknown): ScheduledTaskUpdateInput {
  const input = value && typeof value === 'object' ? value as Record<string, unknown> : {};
  const result: ScheduledTaskUpdateInput = validateIntervalFields(input);
  if ('name' in input) {
    const name = String(input.name ?? '').trim();
    if (!name || name.length > 255) throw new Error('name must contain 1-255 characters');
    result.name = name;
  }
  if ('prompt' in input) {
    const prompt = String(input.prompt ?? '').trim();
    if (!prompt || prompt.length > 100_000) throw new Error('prompt must contain 1-100000 characters');
    result.prompt = prompt;
  }
  if ('frequency' in input) {
    if (!isScheduleFrequency(input.frequency)) {
      throw new Error('frequency must be once, daily, weekly, or interval');
    }
    result.frequency = input.frequency;
  }
  if ('weekday' in input) {
    const weekday = Number(input.weekday);
    if (!Number.isInteger(weekday) || weekday < 1 || weekday > 7) throw new Error('weekday must be an integer from 1 (Monday) to 7 (Sunday)');
    result.weekday = weekday;
  }
  if ('timeOfDay' in input) {
    const timeOfDay = String(input.timeOfDay ?? '').trim();
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(timeOfDay)) throw new Error('time must use HH:mm in Asia/Shanghai');
    result.timeOfDay = timeOfDay;
  }
  if ('runOnceAt' in input) {
    const runOnceAt = String(input.runOnceAt ?? '').trim();
    if (!isValidShanghaiWallClock(runOnceAt)) throw new Error('once time must use YYYY-MM-DD HH:mm in Asia/Shanghai');
    result.runOnceAt = runOnceAt;
  }
  if (!Object.keys(result).length) throw new Error('provide at least one field to update');
  return result;
}

type ScheduledTaskMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

export class ScheduledTaskRequestError extends Error {
  constructor(readonly statusCode: number, message: string, readonly runId?: string) {
    super(message);
  }
}

export function validateScheduledTaskTriggerInput(value: unknown): { requestId: string } {
  const input = value && typeof value === 'object' ? value as Record<string, unknown> : {};
  if (typeof input.requestId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(input.requestId)) {
    throw new ScheduledTaskRequestError(400, 'requestId must be a UUID');
  }
  return { requestId: input.requestId.toLowerCase() };
}

async function requestScheduledTasksForContext(
  context: TaskContext,
  method: ScheduledTaskMethod,
  path = '',
  body?: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const weaconUrl = process.env.WEACON_URL;
  const auth = process.env.WEACON_AUTH;
  if (!weaconUrl || !auth) throw new Error('weacon-agent is not connected to Weacon Platform');
  const response = await fetch(`${weaconUrl.replace(/\/$/, '')}/api/agents/scheduled-tasks${path}`, {
    method,
    headers: { authorization: `Bearer ${auth}`, 'content-type': 'application/json' },
    ...(method === 'GET' ? {} : { body: JSON.stringify({ agentId: getAgentId(), taskId: context.taskId, provider: context.provider, ...body }) }),
  });
  const result = await response.json().catch(() => ({})) as { ok?: boolean; error?: string } & Record<string, unknown>;
  if (!response.ok || result.ok !== true) throw new ScheduledTaskRequestError(
    response.status === 404 ? 404 : response.ok ? 502 : response.status,
    response.status === 404 && path.endsWith('/trigger') ? 'Platform does not support schedule trigger or the schedule was not found; upgrade Platform if needed'
      : result.error || `Platform returned HTTP ${response.status}`,
    typeof result.runId === 'string' ? result.runId : undefined,
  );
  return result;
}

export async function createScheduledTaskForContext(context: TaskContext, input: ScheduledTaskCreateInput): Promise<unknown> {
  return (await requestScheduledTasksForContext(context, 'POST', '', input as unknown as Record<string, unknown>)).schedule;
}

export async function listScheduledTasksForOwner(context: TaskContext): Promise<unknown[]> {
  const query = new URLSearchParams({ agentId: getAgentId(), taskId: context.taskId, provider: context.provider });
  const result = await requestScheduledTasksForContext(context, 'GET', `?${query.toString()}`);
  return Array.isArray(result.schedules) ? result.schedules : [];
}

export async function updateScheduledTaskForContext(context: TaskContext, scheduleId: string, input: ScheduledTaskUpdateInput): Promise<unknown> {
  return (await requestScheduledTasksForContext(context, 'PUT', `/${encodeURIComponent(scheduleId)}`, input as Record<string, unknown>)).schedule;
}

export async function setScheduledTaskEnabledForContext(context: TaskContext, scheduleId: string, enabled: boolean): Promise<unknown> {
  return (await requestScheduledTasksForContext(context, 'PATCH', `/${encodeURIComponent(scheduleId)}`, { enabled })).schedule;
}

export async function deleteScheduledTaskForContext(context: TaskContext, scheduleId: string): Promise<void> {
  await requestScheduledTasksForContext(context, 'DELETE', `/${encodeURIComponent(scheduleId)}`, {});
}

export async function triggerScheduledTaskForContext(context: TaskContext, scheduleId: string, input: { requestId: string }): Promise<Record<string, unknown>> {
  return requestScheduledTasksForContext(context, 'POST', `/${encodeURIComponent(scheduleId)}/trigger`, input);
}
