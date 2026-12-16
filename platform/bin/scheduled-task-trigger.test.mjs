import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import test from 'node:test';
import ts from 'typescript';
import { groupInitializationLoader } from './group-initialization-test-loader.mjs';

const requestId = '11111111-1111-4111-8111-111111111111';
const otherRequestId = '22222222-2222-4222-8222-222222222222';
const identity = { ssoId: 'owner', username: 'owner', email: 'owner@example.com' };

function fixture(options = {}) {
  const schedule = { schedule_id: 'schedule', owner_sso_id: 'owner', deleted_at: null,
    enabled: 0, frequency: 'once', once_consumed_at: '2026-01-01', run_once_at: '2026-01-01',
    next_run_at: null, target_type: 'task', agent_id: 'agent', task_id: 'task', provider: 'codex',
    name: 'Review', prompt: 'Review saved configuration', ...options.schedule };
  const runs = [];
  const calls = { queries: [], writes: [], validations: 0 };
  let poolUsed = 0;
  const poolWaiters = [];
  const acquire = () => new Promise((resolve) => {
    const grant = () => { poolUsed++; resolve(() => { poolUsed--; poolWaiters.shift()?.(); }); };
    if (poolUsed < (options.poolSize ?? 10)) grant(); else poolWaiters.push(grant);
  });
  let tail = Promise.resolve();
  const transaction = {
    queryOne: async (sql, args) => {
      calls.queries.push(sql);
      if (sql.includes('FROM weacon_scheduled_tasks')) {
        assert.match(sql, /owner_sso_id = \?.*deleted_at IS NULL FOR UPDATE/);
        return args[0] === schedule.schedule_id && args[1] === schedule.owner_sso_id && !schedule.deleted_at ? schedule : null;
      }
      if (sql.includes('trigger_request_id =')) return runs.find((run) => run.schedule_id === args[0] && run.requestId === args[1]) ?? null;
      if (sql.includes("status IN ('queued'")) return runs.find((run) => run.status !== 'succeeded' && run.status !== 'failed') ?? null;
      throw new Error(`Unexpected query ${sql}`);
    },
    execute: async (sql, args) => {
      calls.writes.push(sql);
      assert.match(sql, /^INSERT INTO weacon_scheduled_task_manual_runs/);
      const [run_id, schedule_id, owner_sso_id, requestId, chat_id, task_id, action_id, config] = args;
      assert.equal(owner_sso_id, identity.ssoId);
      runs.push({ run_id, schedule_id, requestId, chat_id, task_id, action_id, config: JSON.parse(config), status: 'queued' });
    },
  };
  class DevboxAccessError extends Error {}
  const load = groupInitializationLoader({
    'module/scheduled-tasks/registry': { getScheduledTask: async (owner, id) => {
      const release = await acquire();
      try { return id === schedule.schedule_id && owner === schedule.owner_sso_id && !schedule.deleted_at ? structuredClone(schedule) : null; }
      finally { release(); }
    } },
    'module/rds': { queryOneWeaconRow: async (sql, args) => {
      const release = await acquire();
      try { return await transaction.queryOne(sql, args); } finally { release(); }
    }, withWeaconTransaction: async (callback) => {
      const preceding = tail;
      let release;
      tail = new Promise((resolve) => { release = resolve; });
      await preceding;
      const releaseConnection = await acquire();
      try { return await callback(transaction); } finally { releaseConnection(); release(); }
    } },
    'module/rds/schema': { ensureScheduledTaskTriggerSchema: async () => { if (options.schemaMissing) throw new Error('migration 062'); } },
    'module/agents/access': { DevboxAccessError, requireDevboxUse: async () => {
      calls.validations++;
      if (options.forbidden) throw new DevboxAccessError('forbidden');
    } },
    'module/agents/registry': { getAgent: async () => options.missingDefault ? null : { owner_sso_id: 'owner', default_ai_agent_provider: 'pi' } },
    'module/auth/user-settings': { getDefaultDevboxAgentId: async () => 'default-agent' },
    'module/auth/users': { getUserBySsoId: async () => identity },
    'module/tasks/registry': { getTask: async () => {
      const release = await acquire();
      try {
        if (options.changeDuringValidation) schedule.prompt = 'Concurrent saved config';
        return options.missingTask ? null : { agent_id: 'agent', worktree_status: 'ready', status: 'ready', ...options.task };
      } finally { release(); }
    } },
    'module/tasks/providers': { isChatProvider: (provider) => ['codex', 'pi', 'traex', 'claude-code'].includes(provider) },
    'module/teams': { resolveWritableRequirementForTask: async () => {
      if (options.missingRequirement) throw new Error('missing');
      return { team_id: options.requirementTeam ?? 7 };
    } },
  });
  const api = load('module/scheduled-tasks/trigger.ts');
  return { api, runs, calls, schedule, trigger: (id = requestId, actor = identity) => api.triggerScheduledTask(actor, 'schedule', id) };
}

test('manual execution preserves paused and already consumed once plans and snapshots saved config', async () => {
  const f = fixture();
  const before = structuredClone(f.schedule);
  const run = await f.trigger();
  assert.equal(run.status, 'queued');
  assert.equal(run.requestId, requestId);
  assert.equal(run.scheduleId, 'schedule');
  assert.deepEqual(f.schedule, before);
  assert.equal(f.runs[0].config.trigger_source, 'manual');
  f.schedule.prompt = 'Changed later';
  assert.equal(f.runs[0].config.prompt, 'Review saved configuration');
  assert.notEqual(f.runs[0].chat_id, f.runs[0].action_id);
  assert.notEqual(f.runs[0].run_id, f.runs[0].chat_id);
});

test('daily and weekly manual executions retain enabled state and next automatic slot', async () => {
  for (const frequency of ['daily', 'weekly']) {
    const f = fixture({ schedule: { frequency, enabled: 1, next_run_at: '2026-12-01T00:00:00Z' } });
    const before = structuredClone(f.schedule);
    await f.trigger();
    assert.deepEqual(f.schedule, before);
  }
});

test('concurrent retries create exactly one run; retries converge despite changed configuration', async () => {
  const f = fixture();
  const result = await Promise.all(Array.from({ length: 6 }, () => f.trigger()));
  assert.equal(f.runs.length, 1);
  assert(result.every((run) => run.runId === result[0].runId));
  const validationsBeforeRetry = f.calls.validations;
  f.schedule.prompt = null;
  f.runs[0].status = 'succeeded';
  assert.equal((await f.trigger()).status, 'succeeded');
  assert.equal(f.calls.validations, validationsBeforeRetry);
});

test('different concurrent requests cannot create overlapping manual runs', async () => {
  const f = fixture();
  const result = await Promise.allSettled([f.trigger(), f.trigger(otherRequestId)]);
  assert.equal(result[0].status, 'fulfilled');
  assert.equal(result[1].status, 'rejected');
  assert.equal(result[1].reason.status, 409);
  assert.equal(result[1].reason.runId, f.runs[0].run_id);
  assert.equal(f.runs.length, 1);
  f.runs[0].status = 'unknown';
  await assert.rejects(f.trigger(otherRequestId), { status: 409 });
  f.runs[0].status = 'failed';
  await f.trigger(otherRequestId);
  assert.equal(f.runs.length, 2);
});

test('ownership, deletion, invalid config and unavailable targets cannot enqueue a run', async () => {
  for (const options of [
    { schedule: { deleted_at: 'now' } }, { schedule: { prompt: '' } },
    { schedule: { task_id: null } }, { missingTask: true }, { forbidden: true },
    { task: { archived_at: 'now' } }, { task: { agent_id: 'other-agent' } },
    { task: { worktree_status: 'creating' } },
    { task: { setup_blocking: 1, setup_status: 'failed', setup_error: 'setup failed' } },
  ]) {
    const f = fixture(options);
    await assert.rejects(f.trigger());
    assert.equal(f.runs.length, 0);
  }
  const f = fixture();
  await assert.rejects(f.trigger(requestId, { ...identity, ssoId: 'other-owner' }), { status: 404 });
  await assert.rejects(f.trigger('invalid'), { status: 400 });
  assert.equal(f.runs.length, 0);
});

test('requirement manual triggers resolve the current owner defaults and enforce the configured team', async () => {
  const schedule = { target_type: 'requirement', team_id: 7, requirement_id: 12, agent_id: null, task_id: null, provider: null };
  const f = fixture({ schedule });
  await f.trigger();
  assert.equal(f.runs.length, 1);
  for (const extra of [{ requirementTeam: 8 }, { missingRequirement: true }, { missingDefault: true }]) {
    const invalid = fixture({ schedule, ...extra });
    await assert.rejects(invalid.trigger(), { status: 400 });
    assert.equal(invalid.runs.length, 0);
  }
});

test('feature schema gate fails before queuing but does not advance any schedule', async () => {
  const f = fixture({ schemaMissing: true });
  await assert.rejects(f.trigger(), /migration 062/);
  assert.equal(f.calls.queries.length, 0);
  const migration = fs.readFileSync(new URL('../module/rds/migrations/062_runtime_schedules_restart.sql', import.meta.url));
  const checksum = createHash('sha256').update(migration).digest('hex');
  for (const file of ['module/rds/schema.ts', 'bin/weacon-platform.js']) {
    assert(fs.readFileSync(new URL('../' + file, import.meta.url), 'utf8').includes(checksum));
  }
});

test('concurrent triggers finish even with a single shared pool connection', async () => {
  const f = fixture({ poolSize: 1 });
  let timer;
  try {
    await Promise.race([
      Promise.all(Array.from({ length: 20 }, () => f.trigger())),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('nested connection acquisition stalled')), 1_000); }),
    ]);
  } finally { clearTimeout(timer); }
  assert.equal(f.runs.length, 1);
});

test('configuration changed during preflight cannot slip an unvalidated target into the transaction', async () => {
  const f = fixture({ changeDuringValidation: true });
  await assert.rejects(f.trigger(), { status: 409, message: '配置在校验期间已更改，请刷新后重试' });
  assert.equal(f.runs.length, 0);
  await f.trigger();
  assert.equal(f.runs[0].config.prompt, 'Concurrent saved config');
});

function routeFixture(machine, options = {}) {
  const calls = [];
  const mocks = {
    'next/headers': { cookies: () => ({ get: () => options.unauthenticated ? null : { value: 'trusted-session' } }) },
    'next/server': { NextResponse: { json: (body, init) => Response.json(body, init) } },
    '@/module/auth': { SESSION_COOKIE_NAME: 'session', parseSession: () => identity },
    '@/module/scheduled-tasks/agent-context': { AgentScheduleAccessError: class extends Error {},
      authorizeAgentScheduleContext: async () => ({ identity }) },
    '@/module/scheduled-tasks/trigger': { ScheduledTaskTriggerError: fixture().api.ScheduledTaskTriggerError,
      triggerScheduledTask: async (...args) => {
        calls.push(args);
        if (options.error) throw options.error;
        return { runId: 'run', status: 'queued', scheduleId: 'schedule', requestId };
      } },
    '@/module/scheduled-tasks/runtime': { wakeScheduledTaskRuntime: () => { calls.push('wake'); } },
  };
  const code = ts.transpileModule(fs.readFileSync(new URL(`../app/api/${machine ? 'agents/' : ''}scheduled-tasks/[scheduleId]/trigger/route.ts`, import.meta.url), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const exports = {};
  new Function('exports', 'require', code)(exports, (name) => { assert(name in mocks, name); return mocks[name]; });
  return { calls, post: (body = JSON.stringify({ requestId, owner_sso_id: 'forged' })) => exports.POST(
    new Request('http://test/trigger', { method: 'POST', body }), { params: { scheduleId: 'schedule' } },
  ) };
}

for (const machine of [false, true]) {
  test(`${machine ? 'Agent' : 'web'} trigger route persists with trusted identity before waking and returns 202`, async () => {
    const f = routeFixture(machine);
    const response = await f.post();
    assert.equal(response.status, 202);
    assert.equal((await response.json()).runId, 'run');
    assert.deepEqual(f.calls, [[identity, 'schedule', requestId], 'wake']);
    const invalid = routeFixture(machine);
    assert.equal((await invalid.post('{invalid')).status, 400);
    assert.deepEqual(invalid.calls, []);
    const failed = routeFixture(machine, { error: new Error('database unavailable') });
    assert.equal((await failed.post()).status, 503);
    assert.equal(failed.calls.includes('wake'), false);
  });
}

test('web trigger requires login before parsing or enqueueing', async () => {
  const f = routeFixture(false, { unauthenticated: true });
  assert.equal((await f.post()).status, 401);
  assert.deepEqual(f.calls, []);
});
