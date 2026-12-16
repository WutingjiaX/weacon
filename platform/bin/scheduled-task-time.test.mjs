import assert from 'node:assert/strict';
import test from 'node:test';
import { normalizeSqlParameters, utcSqlDate } from '../module/rds/sql-values.ts';
import { databaseUtc, firstScheduledRun, formatScheduledChatTitle, latestIntervalRun, nextScheduledRun, shanghaiWallClockUtc } from '../module/scheduled-tasks/time.ts';

test('daily schedules use Asia/Shanghai wall-clock time and return a UTC instant', () => {
  assert.equal(
    nextScheduledRun(
      { frequency: 'daily', weekday: null, timeOfDay: '17:59' },
      new Date('2026-08-07T09:58:30.000Z'),
    ).toISOString(),
    '2026-08-07T09:59:00.000Z',
  );
  assert.equal(
    nextScheduledRun(
      { frequency: 'daily', weekday: null, timeOfDay: '17:59' },
      new Date('2026-08-07T09:59:01.000Z'),
    ).toISOString(),
    '2026-08-08T09:59:00.000Z',
  );
});

test('weekly schedules use Shanghai weekdays across the UTC date boundary', () => {
  assert.equal(
    nextScheduledRun(
      { frequency: 'weekly', weekday: 1, timeOfDay: '00:30' },
      new Date('2026-08-09T16:20:00.000Z'),
    ).toISOString(),
    '2026-08-09T16:30:00.000Z',
  );
});

test('once schedules preserve the selected Shanghai wall-clock instant', () => {
  const runOnceAt = shanghaiWallClockUtc('2026-09-05 18:30');
  assert.equal(runOnceAt?.toISOString(), '2026-09-05T10:30:00.000Z');
  assert.equal(nextScheduledRun({ frequency: 'once', weekday: null, timeOfDay: '', runOnceAt }).toISOString(), '2026-09-05T10:30:00.000Z');
  assert.equal(shanghaiWallClockUtc('2026-02-30 09:00'), null);
});

const interval = {
  frequency: 'interval', weekday: null, timeOfDay: '', intervalMinutes: 10,
  intervalStartAt: shanghaiWallClockUtc('2027-01-01 00:05'),
  intervalEndAt: shanghaiWallClockUtc('2027-01-01 00:25'),
};

test('interval slots stay anchored across the Shanghai date boundary and include the end minute', () => {
  assert.equal(firstScheduledRun(interval, new Date('2026-12-31T15:59:31Z')).toISOString(), '2026-12-31T16:05:00.000Z');
  assert.equal(firstScheduledRun(interval, new Date('2026-12-31T16:05:31Z')).toISOString(), '2026-12-31T16:05:00.000Z');
  assert.equal(firstScheduledRun(interval, new Date('2026-12-31T16:06:00Z')).toISOString(), '2026-12-31T16:15:00.000Z');
  assert.equal(nextScheduledRun(interval, new Date('2026-12-31T16:15:32Z')).toISOString(), '2026-12-31T16:25:00.000Z');
  assert.equal(nextScheduledRun(interval, new Date('2026-12-31T16:25:00Z')), null);
  assert.equal(nextScheduledRun({ ...interval, intervalEndAt: null }, new Date('2026-12-31T16:25:00Z')).toISOString(), '2026-12-31T16:35:00.000Z');
});

test('interval recovery only picks the latest due slot while its window is open', () => {
  assert.equal(latestIntervalRun(interval, new Date('2026-12-31T16:04:59Z')), null);
  assert.equal(latestIntervalRun(interval, new Date('2026-12-31T16:25:59Z')).toISOString(), '2026-12-31T16:25:00.000Z');
  assert.equal(latestIntervalRun(interval, new Date('2026-12-31T16:26:00Z')), null);
  assert.throws(() => firstScheduledRun({ ...interval, intervalMinutes: 1.5 }), /正整数/);
  assert.throws(() => firstScheduledRun({ ...interval, intervalEndAt: shanghaiWallClockUtc('2027-01-01 00:04') }), /终止时间/);
});

test('RDS parameters serialize Date values as UTC without a second +08:00 shift', () => {
  const instant = new Date('2026-08-08T09:59:00.000Z');
  assert.equal(utcSqlDate(instant), '2026-08-08 09:59:00.000');
  assert.deepEqual(normalizeSqlParameters([instant, [instant]]), [
    '2026-08-08 09:59:00.000',
    ['2026-08-08 09:59:00.000'],
  ]);
  assert.deepEqual(normalizeSqlParameters({ from: instant }), { from: '2026-08-08 09:59:00.000' });
  assert.equal(databaseUtc('2026-08-08 09:59:00.000')?.toISOString(), '2026-08-08T09:59:00.000Z');
});

test('scheduled Chat titles use the Shanghai month and day for fresh and queued runs', () => {
  assert.equal(formatScheduledChatTitle('每日巡检', new Date('2026-12-31T15:59:59.999Z')), '12-31 每日巡检');
  assert.equal(formatScheduledChatTitle('每日巡检', new Date('2026-12-31T16:00:00.000Z')), '01-01 每日巡检');
  assert.equal(formatScheduledChatTitle('每日巡检', '2026-12-31 16:00:00.000'), '01-01 每日巡检');
});

test('scheduled Chat titles fit the database column without splitting Unicode characters', () => {
  const title = formatScheduledChatTitle(`${'巡'.repeat(248)}🔍结束`, '2026-12-08 01:00:00.000');
  assert.equal(title, `12-08 ${'巡'.repeat(248)}🔍`);
  assert.equal(Array.from(title).length, 255);
});
