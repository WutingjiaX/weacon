import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import ts from 'typescript';

function load(file, modules, globals = {}) {
  const exports = {};
  const source = readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
  new Function('exports', 'require', ...Object.keys(globals), ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText)(exports, (name) => {
    assert.ok(Object.hasOwn(modules, name), `unexpected import ${name}`);
    return modules[name];
  }, ...Object.values(globals));
  return exports;
}

function fixture(t, options = {}) {
  let agent = { agent_id: 'agent', instance_id: 'old', owner_sso_id: 'owner', version: '0.0.138', transport_mode: options.transport ?? 'direct-http' };
  const data = options.shared ?? { rows: [], notifications: [] };
  let now = 0;
  const runtimeGlobal = {};
  const timers = new Map();
  const reads = [];
  const globals = {
    globalThis: runtimeGlobal,
    Date: { now: () => now },
    setTimeout(fn, ms) { const timer = { unref() {} }; timers.set(timer, { fn, ms }); return timer; },
    clearTimeout(timer) { timers.delete(timer); },
  };
  const receipts = new Map();
  let restarts = 0, pings = 0, age = 0, pingOk = true;
  let failNotifications = 0, failRecovery = 0;
  let dispatchResult = options.dispatch;
  let transaction = Promise.resolve();
  const sequence = (row) => Number(JSON.parse(row.request_payload).sequence ?? 0);
  const queryOne = async (sql, args = [], store = data) => {
    if (sql.includes("action_type = 'update-agent'")) return options.updating ? { action_id: 'updating-device' } : null;
    if (sql.includes('FROM weacon_agents')) return { ...agent };
    if (sql.includes('FROM weacon_reverse_actions') || sql.includes('FROM weacon_ws_actions')) return options.delivery ?? null;
    if (sql.includes('SELECT restart_sequence AS sequence')) return { sequence: Math.max(0, ...store.rows.filter((row) => row.agent_id === args[0]).map(sequence)) };
    reads.push({ sql, args });
    let rows = store.rows;
    if (sql.includes('WHERE agent_id = ?')) {
      rows = rows.filter((row) => row.agent_id === args[0]);
      if (sql.includes('AND action_id = ?')) rows = rows.filter((row) => row.action_id === args[1]);
    }
    if (sql.includes('WHERE action_id = ? AND agent_id = ?')) rows = rows.filter((row) => row.agent_id === args[1]);
    if (sql.includes('WHERE action_id = ?')) rows = rows.filter((row) => row.action_id === args[0]);
    if (sql.split('ORDER BY')[0].includes('restart_pending = 1')) rows = rows.filter((row) => !['done', 'failed'].includes(row.status));
    rows = [...rows].sort((a, b) => {
      if (sql.includes('ORDER BY restart_pending')) {
        const pending = (row) => Number(!['done', 'failed'].includes(row.status));
        return pending(b) - pending(a) || sequence(b) - sequence(a) || b.action_id.localeCompare(a.action_id);
      }
      return b.action_id.localeCompare(a.action_id);
    });
    if (!rows[0]) return null;
    const outcome = JSON.parse(rows[0].response_body ?? 'null');
    return { ...rows[0], age_seconds: age, codex_version: outcome?.codexVersion, codex_not_installed: Number(outcome?.codexNotInstalled === true) };
  };
  const execute = async (sql, args, store = data) => {
    if (sql.startsWith('INSERT INTO weacon_notifications')) {
      if (failNotifications > 0) { failNotifications--; throw new Error('notification database unavailable'); }
      if (!store.notifications.some((n) => n.actionId === args[0] && n.type === args[1])) store.notifications.push({ actionId: args[0], type: args[1] });
      return { affectedRows: 1 };
    }
    if (sql.startsWith('INSERT')) {
      store.rows.push({ action_id: args[0], agent_id: args[1], status: 'restarting', request_payload: args[2], error: null });
      return { affectedRows: 1 };
    }
    const row = store.rows.find((row) => row.action_id === args.at(-1));
    if (!row || (sql.includes("status NOT IN") && ['done', 'failed'].includes(row.status))) return { affectedRows: 0 };
    if (sql.includes('SET request_payload = JSON_SET')) {
      row.request_payload = JSON.stringify({ ...JSON.parse(row.request_payload), notificationWritten: 1 });
      return { affectedRows: 1 };
    }
    if (sql.includes('updated_at = CURRENT_TIMESTAMP')) { row.status = args[0]; row.error = args[1]; }
    else { row.status = args[0]; row.response_body = args[1]; row.error = args[2]; }
    return { affectedRows: 1 };
  };
  const api = load('module/agents/restart.ts', {
    'server-only': {}, 'node:crypto': { randomUUID: () => options.ids?.shift() ?? randomUUID() },
    '../rds/schema': { ensureRestartQuerySchema: async () => {} },
    '../rds': {
      queryOneWeaconRow: queryOne, executeWeacon: execute, queryWeaconRows: async (sql, args = []) => {
        reads.push({ sql, args });
        if (failRecovery > 0) { failRecovery--; throw new Error('recovery database unavailable'); }
        const rows = data.rows.filter((row) => (!sql.includes('WHERE agent_id = ?') || row.agent_id === args[0])
          && (!['done', 'failed'].includes(row.status) || (sql.includes('restart_needs_check') && JSON.parse(row.request_payload).notificationWritten !== 1))
          && (!sql.includes('AND action_id > ?') || row.action_id > args[0]));
        return sql.includes('ORDER BY action_id') ? rows.sort((a, b) => a.action_id.localeCompare(b.action_id)).slice(0, 100) : rows;
      },
      withWeaconTransaction: (fn) => {
        const next = transaction.then(async () => {
          const draft = structuredClone(data);
          const result = await fn({ queryOne: (sql, args) => queryOne(sql, args, draft), execute: (sql, args) => execute(sql, args, draft) });
          Object.assign(data, draft);
          return result;
        });
        transaction = next.catch(() => {});
        return next;
      },
    },
    './registry': {
      getAgent: async () => agent ? ({ ...agent }) : null,
      composeNotificationTitle: () => 'restart outcome',
      dispatchAction: async (id, action, opts) => {
        if (action.payload?.operation === 'probe') return { ok: true, body: { result: { supported: options.supported !== false, updateCodexSupported: options.updateCodexSupported } } };
        if (action.payload?.operation === 'status') {
          await options.onStatus?.(id, action);
          return { ok: true, body: { ok: true, result: { receipt: receipts.get(action.payload.restartActionId) ?? null } } };
        }
        if (action.type === 'ping') { pings++; return { ok: pingOk, body: { ok: pingOk } }; }
        restarts++;
        return typeof dispatchResult === 'function' ? dispatchResult(id, action, opts) : dispatchResult ?? { ok: true, body: { ok: true, result: { restarting: true } } };
      },
    },
  }, globals);
  t.after(() => timers.clear());
  return {
    api, timers, reads,
    advance: (ms) => { now += ms; },
    tick: async (ms = 5_000) => {
      for (const [timer, task] of [...timers]) if (task.ms === ms && timers.delete(timer)) task.fn();
      await new Promise((resolve) => setImmediate(resolve));
    },
    restartPlatform: () => { timers.clear(); delete runtimeGlobal[Symbol.for('weacon.agent-restart-runtime')]; },
    get rows() { return data.rows; }, get callbacks() { return data.notifications; },
    agent: () => agent,
    removeAgent: () => { agent = null; },
    failRecovery: (count) => { failRecovery = count; },
    newInstance: (proven = true, instanceId = 'new') => {
      agent = { ...agent, instance_id: instanceId };
      if (proven) for (const row of data.rows) receipts.set(row.action_id, { actionId: row.action_id, status: 'done', current: true });
    },
    receipt: (value, id = data.rows.at(-1).action_id) => { receipts.set(id, { actionId: id, ...value }); },
    result: (value) => { dispatchResult = value; },
    failNotifications: (count) => { failNotifications = count; },
    age: (next) => { age = next; }, ping: (next) => { pingOk = next; }, restarts: () => restarts, pings: () => pings,
  };
}

test('acceptance and the old online instance cannot produce restart success', async (t) => {
  const f = fixture(t);
  const started = await f.api.requestRestart(f.agent());
  assert.equal(started.status, 'restarting');
  assert.equal((await f.api.getRestartState('agent')).status, 'restarting');
  assert.equal(f.pings(), 0);
  assert.equal(f.callbacks.length, 0);
  f.newInstance(); f.ping(false);
  assert.equal((await f.api.getRestartState('agent')).status, 'reconnecting');
  assert.equal(f.callbacks.length, 0);
  f.ping(true);
  assert.equal((await f.api.getRestartState('agent')).status, 'done');
  assert.equal(f.callbacks[0].type, 'done');
  await f.api.getRestartState('agent');
  assert.equal(f.callbacks.length, 1);
});

test('concurrent clicks and refresh reuse the same durable operation', async (t) => {
  const f = fixture(t);
  const results = await Promise.all([f.api.requestRestart(f.agent()), f.api.requestRestart(f.agent())]);
  assert.equal(results[0].actionId, results[1].actionId);
  assert.equal(f.restarts(), 1);
  assert.equal((await f.api.getRestartState('agent')).actionId, results[0].actionId);
  assert.equal(await f.api.hasPendingRestart('agent'), true);
});

test('transport uncertainty and visibility timeout can still converge on later reconnect', async (t) => {
  const f = fixture(t, { dispatch: { ok: false, status: 504, body: { error: 'lost response' } } });
  await f.api.requestRestart(f.agent());
  f.age(121);
  assert.equal((await f.api.getRestartState('agent')).status, 'unknown');
  assert.equal(f.callbacks.length, 0);
  assert.equal((await f.api.requestRestart(f.agent())).status, 'unknown');
  assert.equal(f.restarts(), 1);
  f.newInstance();
  assert.equal((await f.api.getRestartState('agent')).status, 'done');
});

test('definitive rejection is failed, unsupported CLI never receives a restart', async (t) => {
  const rejected = fixture(t, { dispatch: { ok: true, body: { ok: false, error: 'busy' } } });
  assert.equal((await rejected.api.requestRestart(rejected.agent())).status, 'failed');
  assert.equal(rejected.callbacks[0].type, 'failed');
  const unsupported = fixture(t, { supported: false });
  await assert.rejects(unsupported.api.requestRestart(unsupported.agent()), /升级/);
  assert.equal(unsupported.restarts(), 0);
});

test('restart with Codex update reports a legacy fallback and requires proof from a capable runtime', async (t) => {
  const legacy = fixture(t, { dispatch: (_id, action) => {
    assert.equal(action.payload, undefined);
    return { ok: true, body: { ok: true } };
  } });
  await legacy.api.requestRestart(legacy.agent());
  await assert.rejects(legacy.api.requestRestart(legacy.agent(), true), /普通 Restart 正在进行/);
  legacy.newInstance();
  assert.equal((await legacy.api.getRestartState('agent')).status, 'done');
  assert.equal((await legacy.api.requestRestart(legacy.agent(), true)).codexUpdateUnsupported, true);
  legacy.newInstance(true, 'legacy-restarted');
  const legacyResult = await legacy.api.getRestartState('agent');
  assert.equal(legacyResult.status, 'done');
  assert.equal(legacyResult.codexUpdateUnsupported, true);
  assert.equal(legacyResult.codexVersion, undefined);

  const f = fixture(t, { updateCodexSupported: true, dispatch: (_id, action) => {
    assert.deepEqual(action.payload, { updateCodex: true });
    return { ok: true, body: { ok: true } };
  } });
  assert.equal((await f.api.requestRestart(f.agent(), true)).updateCodex, true);
  f.newInstance();
  assert.match((await f.api.getRestartState('agent')).error, /缺少有效的 Codex 版本或未安装状态/);
  assert.equal((await f.api.requestRestart(f.agent(), true)).status, 'restarting');
  f.receipt({ status: 'done', current: true, codexVersion: '0.174.0-alpha.17' });
  assert.equal((await f.api.getRestartState('agent')).status, 'restarting');
  f.newInstance(false, 'upgraded');
  const confirmed = await f.api.getRestartState('agent');
  assert.equal(confirmed.status, 'done');
  assert.equal(confirmed.codexVersion, '0.174.0-alpha.17');
  assert.deepEqual(await f.api.getRestartState('agent'), confirmed);
});

test('restart treats a missing Codex as a confirmed skip after reconnect', async (t) => {
  const f = fixture(t, { updateCodexSupported: true });
  await f.api.requestRestart(f.agent(), true);
  f.newInstance(false);
  f.receipt({ status: 'done', current: true, codexNotInstalled: true });
  const result = await f.api.getRestartState('agent');
  assert.equal(result.status, 'done');
  assert.equal(result.codexNotInstalled, true);
  assert.deepEqual(await f.api.getRestartState('agent'), result);
});

for (const transport of ['reverse-sse', 'reverse-ws']) {
  test(`${transport} queue acceptance waits for the actual action result`, async (t) => {
    const delivery = { status: 'accepted', response_body: null, error: null };
    const f = fixture(t, { transport, delivery, dispatch: { ok: true, status: 202, body: { ok: true } } });
    await f.api.requestRestart(f.agent());
    assert.equal((await f.api.getRestartState('agent')).status, 'restarting');
    assert.equal(f.callbacks.length, 0);
    delivery.status = 'completed'; delivery.response_body = JSON.stringify({ ok: false, error: 'CLI busy' });
    const state = await f.api.getRestartState('agent');
    assert.equal(state.status, 'failed');
    assert.equal(state.error, 'CLI busy');
    assert.equal(f.callbacks[0].type, 'failed');
  });
  test(`${transport} preserves loopback uncertainty even when the transport stores HTTP 400 as failed`, async (t) => {
    const delivery = { status: 'failed', response_body: { ok: false, result: { outcomeUnknown: true } }, error: 'HTTP 400' };
    const f = fixture(t, { transport, delivery, dispatch: { ok: true, status: 202, body: { ok: true } } });
    await f.api.requestRestart(f.agent());
    assert.equal((await f.api.getRestartState('agent')).status, 'restarting');
    f.newInstance();
    assert.equal((await f.api.getRestartState('agent')).status, 'done');
  });
}

test('concurrent monitors issue only one terminal notification', async (t) => {
  const f = fixture(t);
  await f.api.requestRestart(f.agent()); f.newInstance();
  await Promise.all([f.api.getRestartState('agent'), f.api.getRestartState('agent')]);
  assert.equal(f.callbacks.length, 1);
});

test('unrelated Agent restart cannot settle a request still awaiting CLI acceptance', async (t) => {
  let release;
  let entered;
  const waiting = new Promise((resolve) => { entered = resolve; });
  const f = fixture(t, { dispatch: async () => { entered(); return new Promise((resolve) => { release = resolve; }); } });
  const post = f.api.requestRestart(f.agent());
  await waiting;
  f.newInstance(false);
  assert.equal((await f.api.getRestartState('agent')).status, 'restarting');
  assert.equal(f.callbacks.length, 0);
  release({ ok: true, body: { ok: false, error: 'CLI busy' } });
  assert.equal((await post).status, 'failed');
  assert.equal(f.callbacks[0].type, 'failed');
});

test('receipt must belong to this action and the current supervisor', async (t) => {
  const f = fixture(t);
  await f.api.requestRestart(f.agent()); f.newInstance(false);
  for (const value of [{ actionId: 'another', status: 'done', current: true }, { status: 'done', current: false }]) {
    f.receipt(value);
    assert.equal((await f.api.getRestartState('agent')).status, 'restarting');
  }
  f.receipt({ status: 'done', current: true });
  assert.equal((await f.api.getRestartState('agent')).status, 'done');
});

test('worker failure is visible even when the original Agent is still running', async (t) => {
  const f = fixture(t);
  await f.api.requestRestart(f.agent());
  f.receipt({ status: 'failed', error: 'worker exited' });
  assert.equal((await f.api.getRestartState('agent')).status, 'failed');
  assert.equal(await f.api.hasPendingRestart('agent'), false);
});

test('same-second retries are ordered by a locked per-machine sequence', async (t) => {
  const f = fixture(t, { ids: ['ffffffff-0000-4000-8000-000000000000', '10000000-0000-4000-8000-000000000000'], dispatch: { ok: true, body: { ok: false } } });
  await f.api.requestRestart(f.agent());
  f.result({ ok: true, body: { ok: true } });
  const retry = await f.api.requestRestart(f.agent());
  assert.equal((await f.api.getRestartState('agent')).actionId, retry.actionId);
  assert.equal(await f.api.hasPendingRestart('agent'), true);
  f.newInstance();
  assert.equal((await f.api.getRestartState('agent')).actionId, retry.actionId);
  assert.equal((await f.api.getRestartState('agent')).status, 'done');
});

test('notification failure rolls back the terminal state and retries once', async (t) => {
  const f = fixture(t);
  await f.api.requestRestart(f.agent()); f.newInstance(); f.failNotifications(1);
  await assert.rejects(f.api.getRestartState('agent'), /notification database/);
  assert.notEqual(f.rows[0].status, 'done');
  assert.equal(f.callbacks.length, 0);
  assert.equal((await f.api.getRestartState('agent')).status, 'done');
  await f.api.getRestartState('agent');
  assert.equal(f.callbacks.length, 1);
});

test('legacy terminal records missing notifications are repaired idempotently', async (t) => {
  const f = fixture(t);
  await f.api.requestRestart(f.agent());
  f.rows[0].status = 'done';
  await f.api.getRestartState('agent'); await f.api.getRestartState('agent');
  assert.equal(f.callbacks.length, 1);
});

test('loss of the loopback response remains uncertain until the receipt proves success', async (t) => {
  const f = fixture(t, { dispatch: { ok: true, body: { ok: false, result: { outcomeUnknown: true }, error: 'socket closed' } } });
  assert.equal((await f.api.requestRestart(f.agent())).status, 'restarting');
  f.newInstance();
  assert.equal((await f.api.getRestartState('agent')).status, 'done');
});

test('browser restart rejects shared members and never trusts browser connection parameters', async () => {
  for (const shared of [true, false]) {
    let requests = 0;
    const agent = { agent_id: 'agent', owner_sso_id: 'owner' };
    const api = load('app/api/agents/[id]/action/route.ts', {
      'next/server': { NextResponse: Response }, 'next/headers': { cookies: () => ({ get: () => ({ value: 'session' }) }) },
      '@/module/auth': { SESSION_COOKIE_NAME: 'session', parseSession: () => ({ ssoId: shared ? 'shared' : 'owner' }) },
      '@/module/agents/registry': { getAgent: async () => agent },
      '@/module/devbox/keys': {}, '@/module/super-admin': {}, '@/module/agents/access': { canUseDevbox: async () => true },
      '@/module/agents/update': { hasPendingDeviceUpdate: async () => false },
    '@/module/agents/restart': { requestRestart: async (input) => { requests++; assert.deepEqual(input, agent); return { actionId: 'id', status: 'restarting' }; } },
    });
    const response = await api.POST(new Request('https://test', { method: 'POST', body: JSON.stringify({ type: 'restart-agent', payload: { weaconUrl: 'https://evil', auth: 'evil', command: 'evil' } }) }), { params: { id: 'agent' } });
    assert.equal(response.status, shared ? 403 : 202);
    assert.equal(requests, shared ? 0 : 1);
  }
});

test('restart status endpoint enforces login and ownership', async () => {
  for (const [identity, owner, status] of [[null, 'owner', 401], [{ ssoId: 'shared' }, 'owner', 404], [{ ssoId: 'owner' }, 'owner', 200]]) {
    let reads = 0;
    const api = load('app/api/agents/[id]/restart/route.ts', {
      'next/server': { NextResponse: Response }, 'next/headers': { cookies: () => ({ get: () => ({ value: 'session' }) }) },
      '@/module/auth': { SESSION_COOKIE_NAME: 'session', parseSession: () => identity },
      '@/module/agents/registry': { getAgent: async () => ({ owner_sso_id: owner }) },
      '@/module/agents/update': { hasPendingDeviceUpdate: async () => false },
    '@/module/agents/restart': { getRestartState: async (agentId, actionId) => { reads++; assert.equal(agentId, 'agent'); assert.equal(actionId, 'action'); return null; } },
    });
    assert.equal((await api.GET(new Request('https://test?actionId=action'), { params: { id: 'agent' } })).status, status);
    assert.equal(reads, status === 200 ? 1 : 0);
  }
});

test('idle recovery runs once and leaves no periodic history scan', async (t) => {
  const f = fixture(t);
  f.api.startRestartRuntime(); f.api.startRestartRuntime();
  await f.tick();
  assert.equal(f.reads.length, 1);
  assert.match(f.reads[0].sql, /SELECT action_id, agent_id, status/);
  assert.doesNotMatch(f.reads[0].sql, /JOIN|JSON_/);
  assert.match(f.reads[0].sql, /restart_needs_check = 1/);
  assert.equal(f.timers.size, 0);
  await f.tick();
  assert.equal(f.reads.length, 1);
  assert.equal(await f.api.getRestartState('agent'), null);
  assert.equal(f.timers.size, 0);
});

test('a submitted restart is polled by primary key and stops after completion', async (t) => {
  const f = fixture(t);
  const started = await f.api.requestRestart(f.agent());
  f.reads.length = 0;
  await f.tick();
  assert.equal(f.reads.length, 1);
  assert.match(f.reads[0].sql, /WHERE action_id = \? AND agent_id = \?/);
  assert.deepEqual(f.reads[0].args, [started.actionId, 'agent']);
  assert.equal(f.timers.size, 1);
  f.newInstance();
  await f.tick();
  assert.equal(f.rows[0].status, 'done');
  assert.equal(f.callbacks.length, 1);
  assert.equal(f.timers.size, 0);
  f.reads.length = 0;
  await f.tick();
  assert.equal(f.reads.length, 0);
});

test('action-specific reads skip history sorting and cannot read another machine', async (t) => {
  const f = fixture(t);
  const started = await f.api.requestRestart(f.agent());
  f.reads.length = 0;
  assert.equal((await f.api.getRestartState('agent', started.actionId)).actionId, started.actionId);
  assert.match(f.reads[0].sql, /AND action_id = \?/);
  assert.doesNotMatch(f.reads[0].sql, /ORDER BY|sequence/);
  assert.equal(await f.api.getRestartState('other-agent', started.actionId), null);
  assert.equal(await f.api.getRestartState('agent', 'other-action'), null);
});

test('unknown operations back off and can still complete without a page', async (t) => {
  const f = fixture(t);
  await f.api.requestRestart(f.agent());
  f.age(121);
  await f.tick();
  assert.equal(f.rows[0].status, 'unknown');
  assert.deepEqual([...f.timers.values()].map((task) => task.ms), [60_000]);
  f.newInstance();
  await f.tick(60_000);
  assert.equal(f.rows[0].status, 'done');
  assert.equal(f.timers.size, 0);
});

test('Platform restart recovers pending work and notification debt only once', async (t) => {
  const f = fixture(t);
  await f.api.requestRestart(f.agent());
  f.restartPlatform();
  f.newInstance();
  f.api.startRestartRuntime();
  await f.tick(); // Recovery registers the known action.
  f.failNotifications(1);
  await f.tick();
  assert.notEqual(f.rows[0].status, 'done');
  assert.equal(f.timers.size, 1, 'failed notification transaction keeps its targeted retry');
  await f.tick();
  assert.equal(f.rows[0].status, 'done');
  assert.equal(f.callbacks.length, 1);
  assert.equal(f.timers.size, 0);
  assert.equal(f.reads.filter(({ sql }) => sql.includes('SELECT action_id, agent_id, status FROM')).length, 1);

  f.rows[0].request_payload = JSON.stringify({ sequence: 1 });
  f.restartPlatform();
  f.api.startRestartRuntime();
  await f.tick(); await f.tick();
  assert.equal(f.callbacks.length, 1, 'legacy terminal debt repairs without duplicate notification');
  assert.equal(JSON.parse(f.rows[0].request_payload).notificationWritten, 1);
  assert.equal(f.timers.size, 0);
});

test('a failed startup recovery retries until success, then stops scanning', async (t) => {
  const f = fixture(t);
  f.failRecovery(1);
  f.api.startRestartRuntime();
  await f.tick();
  assert.deepEqual([...f.timers.values()].map((task) => task.ms), [60_000]);
  await f.tick(60_000);
  assert.equal(f.reads.length, 2);
  assert.equal(f.timers.size, 0);
  f.api.startRestartRuntime(); await f.tick(60_000);
  assert.equal(f.reads.length, 2);
});

test('startup recovery traverses indexed pages without skipping pending work or notification debt', async (t) => {
  const f = fixture(t);
  for (let i = 0; i < 235; i++) f.rows.push({
    action_id: `recovery-${String(i).padStart(3, '0')}`, agent_id: 'agent', status: i % 2 ? 'unknown' : 'done',
    request_payload: JSON.stringify({ sequence: i }), error: null,
  });
  f.rows.push({ action_id: 'already-notified', agent_id: 'agent', status: 'done', request_payload: '{"notificationWritten":1}', error: null });
  f.api.startRestartRuntime();
  await f.tick();
  assert.equal(f.timers.size, 235);
  const pages = f.reads.filter(({ sql }) => sql.includes('restart_needs_check = 1'));
  assert.equal(pages.length, 3);
  assert.deepEqual(pages.map(({ args }) => args), [[], ['recovery-099'], ['recovery-199']]);
});

test('a missing action or deleted DevBox releases its targeted monitor', async (t) => {
  for (const remove of ['action', 'agent']) {
    const f = fixture(t);
    await f.api.requestRestart(f.agent());
    if (remove === 'action') f.rows.length = 0;
    else f.removeAgent();
    await f.tick();
    assert.equal(f.timers.size, 0);
  }
});

test('heartbeats take over a restart created after a new release already recovered', async (t) => {
  const shared = { rows: [], notifications: [] };
  const next = fixture(t, { shared });
  next.api.startRestartRuntime(); await next.tick();
  const old = fixture(t, { shared });
  const started = await old.api.requestRestart(old.agent());
  old.restartPlatform(); // The old release drains before the operation settles.
  next.newInstance();
  next.api.resumeAgentRestarts('agent'); await next.tick();
  await next.tick();
  assert.equal(shared.rows[0].status, 'done');
  assert.equal(next.callbacks.length, 1);
  const discovery = next.reads.find(({ sql }) => sql.includes('SELECT action_id, agent_id, status FROM') && sql.includes('WHERE agent_id = ?'));
  assert.deepEqual(discovery.args, ['agent']);
  assert.doesNotMatch(discovery.sql, /JOIN|JSON_|ORDER BY/);
  assert.equal(shared.rows[0].action_id, started.actionId);
  assert.equal(next.timers.size, 0);
});

test('heartbeat discovery is throttled, agent-scoped, and rediscovers same-instance late work', async (t) => {
  const f = fixture(t);
  f.api.resumeAgentRestarts('agent'); f.api.resumeAgentRestarts('agent');
  await f.tick();
  assert.equal(f.reads.length, 1);
  assert.equal(f.timers.size, 0);
  f.rows.push({ action_id: 'late', agent_id: 'agent', status: 'restarting', request_payload: '{"instanceId":"old"}', error: null });
  f.rows.push({ action_id: 'unrelated', agent_id: 'other', status: 'restarting', request_payload: '{}', error: null });
  f.api.resumeAgentRestarts('agent'); await f.tick();
  assert.equal(f.reads.length, 1);
  f.advance(60_000);
  f.api.resumeAgentRestarts('agent'); await f.tick();
  assert.equal(f.timers.size, 1);
  f.receipt({ status: 'failed', error: 'worker failed without changing instance' }, 'late');
  await f.tick();
  assert.equal(f.rows.find((row) => row.action_id === 'late').status, 'failed');
  assert.equal(f.rows.find((row) => row.action_id === 'unrelated').status, 'restarting');
  assert.equal(f.timers.size, 0);
});

test('failed heartbeat discovery retries on the next heartbeat', async (t) => {
  const f = fixture(t);
  f.failRecovery(1);
  f.api.resumeAgentRestarts('agent'); await f.tick();
  f.api.resumeAgentRestarts('agent'); await f.tick();
  assert.equal(f.reads.length, 2);
});

test('startup and heartbeat recovery share a fair five-check background limit', async (t) => {
  const held = [];
  let active = 0, peak = 0;
  const f = fixture(t, { onStatus: async () => {
    active++; peak = Math.max(peak, active);
    await new Promise((resolve) => held.push(resolve));
    active--;
  } });
  for (let i = 0; i < 20; i++) f.rows.push({ action_id: `action-${i}`, agent_id: `agent-${i}`, status: 'restarting', request_payload: '{"instanceId":"old"}', error: null });
  f.api.startRestartRuntime(); await f.tick();
  await f.tick();
  assert.equal(active, 5);
  assert.equal(held.length, 5);
  f.rows.push({ action_id: 'heartbeat-extra', agent_id: 'extra', status: 'restarting', request_payload: '{"instanceId":"old"}', error: null });
  f.api.resumeAgentRestarts('extra'); await f.tick(); await f.tick();
  assert.equal(active, 5, 'heartbeat recovery uses the same background slots');
  for (let i = 0; i < 5; i++) {
    held.splice(0).forEach((release) => release());
    await new Promise((resolve) => setImmediate(resolve));
    assert.ok(active <= 5);
  }
  assert.equal(active, 0);
  assert.equal(peak, 5);
  assert.equal(f.timers.size, 21, 'every queued operation got a turn and scheduled its own next check');
});


test('a reserved unified update prevents a competing restart under the same agent row lock', async t => {
  const f = fixture(t, { updating: true });
  await assert.rejects(f.api.requestRestart(f.agent()), /正在更新/);
  assert.equal(f.restarts(), 0);
});
