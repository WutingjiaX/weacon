export type ScheduleFrequency = 'once' | 'daily' | 'weekly' | 'interval';

export interface ScheduleTiming {
  frequency: ScheduleFrequency;
  weekday: number | null;
  timeOfDay: string;
  runOnceAt?: Date | string | null;
  intervalStartAt?: Date | string | null;
  intervalMinutes?: number | null;
  intervalEndAt?: Date | string | null;
}

const MINUTE_MS = 60_000;
const SHANGHAI_OFFSET_MS = 8 * 60 * 60 * 1000;
export const MAX_INTERVAL_MINUTES = 0xffffffff;
const MYSQL_MIN_TIME = Date.UTC(1000, 0, 1);
const MYSQL_MAX_MINUTE = Date.UTC(9999, 11, 31, 23, 59);

export function currentMinute(now = new Date()): Date {
  return new Date(Math.floor(now.getTime() / MINUTE_MS) * MINUTE_MS);
}

function intervalBounds(input: ScheduleTiming) {
  const start = databaseUtc(input.intervalStartAt ?? '')?.getTime();
  const end = databaseUtc(input.intervalEndAt ?? '')?.getTime();
  const minutes = input.intervalMinutes ?? 0;
  if (start === undefined || start < MYSQL_MIN_TIME || start > MYSQL_MAX_MINUTE) throw new Error('请选择有效的开始时间');
  if (!Number.isInteger(minutes) || minutes < 1 || minutes > MAX_INTERVAL_MINUTES) throw new Error('间隔分钟数必须是有效的正整数');
  if (input.intervalEndAt != null && (end === undefined || end < start || end > MYSQL_MAX_MINUTE)) {
    throw new Error('终止时间必须有效且不能早于开始时间');
  }
  return { start, end: end ?? MYSQL_MAX_MINUTE, step: minutes * MINUTE_MS };
}

/** An enabled rule can use the current minute; older slots are never backfilled on enable. */
export function firstScheduledRun(input: ScheduleTiming, now = new Date()): Date | null {
  return nextScheduledRun(input, input.frequency === 'interval' ? new Date(currentMinute(now).getTime() - 1) : now);
}

/** Recover only the latest due interval slot, while still within the configured end minute. */
export function latestIntervalRun(input: ScheduleTiming, now: Date): Date | null {
  const { start, end, step } = intervalBounds(input);
  const current = now.getTime();
  if (current < start || current >= end + MINUTE_MS) return null;
  return new Date(start + Math.floor((Math.min(current, end) - start) / step) * step);
}

/** Return the next UTC instant for a wall-clock schedule in Asia/Shanghai. */
export function nextScheduledRun(input: ScheduleTiming, now = new Date()): Date | null {
  if (input.frequency === 'interval') {
    const { start, end, step } = intervalBounds(input);
    const next = start + Math.max(0, Math.floor((now.getTime() - start) / step) + 1) * step;
    return next <= end ? new Date(next) : null;
  }
  if (input.frequency === 'once') {
    const instant = input.runOnceAt instanceof Date ? input.runOnceAt : databaseUtc(input.runOnceAt ?? '');
    if (!instant) throw new Error('一次性任务的执行时间无效');
    return instant;
  }
  const [hour, minute] = input.timeOfDay.split(':').map(Number);
  const localNow = new Date(now.getTime() + SHANGHAI_OFFSET_MS);
  const candidate = new Date(
    Date.UTC(localNow.getUTCFullYear(), localNow.getUTCMonth(), localNow.getUTCDate(), hour, minute)
      - SHANGHAI_OFFSET_MS,
  );
  if (input.frequency === 'daily') {
    if (candidate <= now) candidate.setUTCDate(candidate.getUTCDate() + 1);
    return candidate;
  }
  const currentWeekday = localNow.getUTCDay() || 7;
  let days = (Number(input.weekday) - currentWeekday + 7) % 7;
  if (days === 0 && candidate <= now) days = 7;
  candidate.setUTCDate(candidate.getUTCDate() + days);
  return candidate;
}

/** Parse a Shanghai wall-clock value (YYYY-MM-DD HH:mm) into a UTC instant. */
export function shanghaiWallClockUtc(value: string): Date | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})$/.exec(value);
  if (!match) return null;
  const [, year, month, day, hour, minute] = match.map(Number);
  const instant = new Date(Date.UTC(year, month - 1, day, hour - 8, minute));
  const local = new Date(instant.getTime() + SHANGHAI_OFFSET_MS);
  if (local.getUTCFullYear() !== year || local.getUTCMonth() !== month - 1 || local.getUTCDate() !== day
    || local.getUTCHours() !== hour || local.getUTCMinutes() !== minute) return null;
  return instant;
}

/** Parse a timezone-free MySQL DATETIME as UTC. */
export function databaseUtc(value: string | Date): Date | null {
  const parsed = value instanceof Date
    ? value
    : new Date(/[zZ]|[+-]\d\d:\d\d$/.test(value) ? value : `${value.replace(' ', 'T')}Z`);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

export function formatScheduledChatTitle(name: string, scheduledFor: string | Date): string {
  const instant = databaseUtc(scheduledFor);
  if (!instant) throw new Error('定时任务的运行时间无效');
  const monthDay = new Date(instant.getTime() + SHANGHAI_OFFSET_MS).toISOString().slice(5, 10);
  return Array.from(`${monthDay} ${name}`).slice(0, 255).join('');
}
