import assert from 'node:assert/strict';
import test from 'node:test';
import { createHeartbeat, nextReportDelay } from '../dist/heartbeat.js';

const flush = async () => { for (let i = 0; i < 8; i++) await Promise.resolve(); };
function harness(report, extra = {}) {
  let time = 0;
  let seq = 0;
  const timers = new Map();
  const warnings = [];
  const results = [];
  const heartbeat = createHeartbeat({
    report, now: () => time, random: () => 1,
    setTimer: (callback, delay) => {
      const id = ++seq;
      timers.set(id, { callback, due: time + delay });
      return id;
    },
    clearTimer: (id) => timers.delete(id),
    warn: (message) => warnings.push(message),
    onResult: (result) => results.push(result),
    ...extra,
  });
  return {
    heartbeat, warnings, results, timers,
    async advance(ms) {
      const target = time + ms;
      await flush();
      for (;;) {
        const entry = [...timers].sort((a, b) => a[1].due - b[1].due || a[0] - b[0])[0];
        if (!entry || entry[1].due > target) break;
        time = entry[1].due;
        timers.delete(entry[0]);
        entry[1].callback();
        await flush();
      }
      time = target;
      await flush();
    },
  };
}

test('fast retries back off, stay bounded, and successful reports reset the cadence', async () => {
  assert.deepEqual([1, 2, 3, 4, 5, 6, 100].map((n) => nextReportDelay(false, n, () => 1)),
    [2000, 5000, 10000, 20000, 30000, 60000, 60000]);
  assert.equal(nextReportDelay(false, 1, () => 0), 1800);
  let calls = 0;
  const h = harness(async () => ({ connected: ++calls > 3 }));
  h.heartbeat.start();
  await h.advance(17_000);
  assert.equal(calls, 4);
  assert.equal(h.heartbeat.snapshot().failures, 0);
  await h.advance(5_000);
  assert.equal(calls, 5);
  h.heartbeat.stop();
});

test('synchronous report failures and monitor exceptions cannot break scheduling', async () => {
  let calls = 0;
  const h = harness(() => {
    if (++calls === 1) throw new Error('identity construction failed');
    return Promise.resolve({ connected: true });
  }, { onResult: () => { throw new Error('port monitor failed'); } });
  h.heartbeat.start();
  await h.advance(12_000);
  assert.equal(calls, 4);
  assert.equal(h.heartbeat.snapshot().state, 'waiting');
  assert(h.warnings.some((message) => message.includes('identity construction failed')));
  assert(h.warnings.some((message) => message.includes('port monitor failed')));
  h.heartbeat.stop();
});

test('a hung promise is cancelled, retried, and its late result cannot fork the loop', async () => {
  let finishOld;
  let firstSignal;
  let calls = 0;
  const h = harness((signal) => {
    calls += 1;
    if (calls > 1) return Promise.resolve({ connected: true });
    firstSignal = signal;
    return new Promise((resolve) => { finishOld = resolve; });
  });
  h.heartbeat.start();
  await h.advance(12_000);
  assert.equal(firstSignal.aborted, true);
  assert.equal(calls, 2);
  assert.equal(h.heartbeat.snapshot().recoveries, 1);
  finishOld({ connected: false, fatal: true });
  await flush();
  assert.equal(h.heartbeat.snapshot().state, 'waiting');
  assert.equal(h.results.length, 2);
  await h.advance(5_000);
  assert.equal(calls, 3);
  h.heartbeat.stop();
});

test('the independent watchdog repairs a missing next-wakeup timer', async () => {
  let calls = 0;
  const h = harness(async () => { calls += 1; return { connected: true }; });
  h.heartbeat.start();
  await flush();
  // The latest timer after completion is the next report, distinct from its watchdog.
  h.timers.delete(Math.max(...h.timers.keys()));
  await h.advance(15_000);
  assert.equal(calls, 2);
  assert.equal(h.heartbeat.snapshot().recoveries, 1);
  h.heartbeat.stop();
});

test('network failures keep retrying without changing the agent process', async () => {
  let calls = 0;
  const h = harness(async () => ({ connected: ++calls > 12 }));
  h.heartbeat.start();
  await h.advance(10 * 60_000);
  assert(calls > 12);
  assert.equal(h.heartbeat.snapshot().recoveries, 0);
  assert.equal(h.heartbeat.snapshot().failures, 0);
  h.heartbeat.stop();
});

test('shutdown cancels in-flight work and a late completion cannot reschedule', async () => {
  let finish;
  let signal;
  const h = harness((value) => { signal = value; return new Promise((resolve) => { finish = resolve; }); });
  h.heartbeat.start();
  h.heartbeat.stop();
  assert.equal(signal.aborted, true);
  finish({ connected: true });
  await h.advance(60_000);
  assert.equal(h.heartbeat.snapshot().state, 'stopped');
  assert.equal(h.timers.size, 0);
  assert.equal(h.results.length, 0);
});

test('terminal binding rejection does not retry and websocket mode does not report', async () => {
  let calls = 0;
  const h = harness(async () => { calls += 1; return { connected: false, fatal: true }; });
  h.heartbeat.start();
  await h.advance(180_000);
  assert.equal(calls, 1);
  assert.equal(h.heartbeat.snapshot().state, 'fatal');
  assert.equal(h.heartbeat.snapshot().overdueMs, 0);
  h.heartbeat.stop();
  const ws = harness(async () => { calls += 1; return { connected: true }; }, { enabled: false });
  ws.heartbeat.start();
  await ws.advance(180_000);
  assert.equal(calls, 1);
  assert.equal(ws.timers.size, 0);
  ws.heartbeat.stop();
});
