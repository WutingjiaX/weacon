import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import ts from 'typescript';

const code = ts.transpileModule(fs.readFileSync(new URL('../module/scheduled-tasks/runtime.ts', import.meta.url), 'utf8') + '\nexport { tick };', {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
}).outputText;

function fixture(options = {}) {
  const calls = { queue: 0, due: 0, recovered: 0, heartbeat: 0, interval: 0 };
  let now = 100_000;
  let releaseId = options.live ?? 'live';
  const registry = {
    recoverScheduledRuns: async () => { calls.recovered++; },
    listQueuedScheduledRuns: async () => { calls.queue++; await options.queueWait; return []; },
    listDueScheduledTasks: async () => { calls.due++; return []; },
    recordSchedulerHeartbeat: async () => { calls.heartbeat++; },
  };
  const api = {};
  new Function('exports', 'require', 'process', 'Date', 'globalThis', 'setInterval', code)(api, (name) => {
    if (name === 'node:fs') return { readFileSync: () => JSON.stringify({ live: { id: releaseId } }) };
    if (name === './registry') return registry;
    return {};
  }, { env: { NODE_ENV: 'production', WEACON_RELEASE_ID: 'live', WEACON_PLATFORM_RUNTIME_STATE: 'state.json' } },
  { now: () => now }, {}, (_callback, ms) => { calls.interval = ms; return { unref() {} }; });
  return { api, calls, advance: (ms) => { now += ms; }, setLive: (id) => { releaseId = id; } };
}

test('durable queued runs are polled every second while automatic scans and recovery remain every 30 seconds', async () => {
  const f = fixture();
  await f.api.tick();
  for (let i = 0; i < 29; i++) { f.advance(1_000); await f.api.tick(); }
  assert.deepEqual(f.calls, { queue: 30, due: 1, recovered: 1, heartbeat: 1, interval: 0 });
  f.advance(1_000);
  await f.api.tick();
  assert.equal(f.calls.due, 2);
  assert.equal(f.calls.recovered, 2);
  f.api.startScheduledTaskRuntime();
  assert.equal(f.calls.interval, 1_000);
  await f.api.tick();
});

test('candidate wakes never claim runs; promotion allows the same durable queue to be consumed', async () => {
  const f = fixture({ live: 'other-release' });
  f.api.wakeScheduledTaskRuntime();
  await f.api.tick();
  assert.equal(f.calls.queue, 0);
  assert.equal(f.calls.due, 0);
  f.setLive('live');
  await f.api.tick();
  assert.equal(f.calls.queue, 1);
  assert.equal(f.calls.recovered, 1);
});

test('a wake during a busy tick cannot overlap the existing dispatcher', async () => {
  let unblock;
  const f = fixture({ queueWait: new Promise((resolve) => { unblock = resolve; }) });
  const first = f.api.tick();
  await new Promise((resolve) => setImmediate(resolve));
  f.api.wakeScheduledTaskRuntime();
  await f.api.tick();
  assert.equal(f.calls.queue, 1);
  unblock();
  await first;
  await f.api.tick();
  assert.equal(f.calls.queue, 2);
});
