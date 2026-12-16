import { MAX_INTERVAL_MINUTES, shanghaiWallClockUtc, type ScheduleTiming } from './time';

export function parseIntervalTiming(body: Record<string, unknown>, current?: ScheduleTiming) {
  const start = 'intervalStartAt' in body
    ? body.intervalStartAt === 'now' ? 'now' : shanghaiWallClockUtc(String(body.intervalStartAt ?? ''))
    : current?.intervalStartAt ?? null;
  const end = 'intervalEndAt' in body
    ? body.intervalEndAt === null ? null : shanghaiWallClockUtc(String(body.intervalEndAt ?? ''))
    : current?.intervalEndAt ?? null;
  const minutes = 'intervalMinutes' in body ? body.intervalMinutes : current?.intervalMinutes;
  if (!start) throw new Error('开始时间必须使用 YYYY-MM-DD HH:mm（Asia/Shanghai）');
  if (typeof minutes !== 'number' || !Number.isInteger(minutes) || minutes < 1 || minutes > MAX_INTERVAL_MINUTES) {
    throw new Error('间隔分钟数必须是有效的正整数');
  }
  if ('intervalEndAt' in body && body.intervalEndAt !== null && !end) {
    throw new Error('终止时间必须使用 YYYY-MM-DD HH:mm（Asia/Shanghai），或选择永久');
  }
  return { intervalStartAt: start, intervalMinutes: minutes, intervalEndAt: end };
}
