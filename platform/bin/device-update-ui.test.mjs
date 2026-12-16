import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import ts from 'typescript';
const compile = file => ts.transpileModule(readFileSync(new URL(file, import.meta.url), 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText;
const presentation = {};
new Function('exports', compile('../app/lib/deviceUpdate.ts'))(presentation);
const job = (stage = 'updating-agent', agentId = 'a', extra = {}) => ({
  actionId: `update-${agentId}`, agentId, stage, targetVersion: '1.2.3', createdAt: Date.now(), ...extra,
});
function fixture(initial = {}, machines = [{ agent_id: 'a' }]) {
  const slots = [], effects = [], timers = new Map(), requests = [], messages = [], jobs = { ...initial };
  const dialogs = [];
  let tasks = [];
  let cursor = 0, dirty = false, result, hold, failGet = false, denyGet = false;
  const same = (a, b) => a?.length === b.length && b.every((v, i) => Object.is(v, a[i]));
  const react = {
    useState(initial) {
      const i = cursor++; slots[i] ??= { value: initial };
      return [slots[i].value, next => {
        const value = typeof next === 'function' ? next(slots[i].value) : next;
        if (!Object.is(value, slots[i].value)) { slots[i].value = value; dirty = true; }
      }];
    },
    useRef: initial => slots[cursor++] ??= { current: initial },
    useCallback(fn, deps) { const i = cursor++; if (!same(slots[i]?.deps, deps)) slots[i] = { deps, fn }; return slots[i].fn; },
    useEffect(fn, deps) { const i = cursor++; if (!same(slots[i]?.deps, deps)) effects.push(() => { slots[i]?.cleanup?.(); slots[i] = { deps, cleanup: fn() }; }); },
  };
  const message = Object.fromEntries(['success', 'warning', 'error'].map(type => [type, content => messages.push({ type, content })]));
  const modal = { confirm(config) {
    const { promise, resolve } = Promise.withResolvers();
    dialogs.push({ ...config, resolve });
    return Object.assign(promise, { destroy: () => resolve(false) });
  } };
  const modules = {
    react, antd: { App: { useApp: () => ({ message, modal }) } },
    './basePath': { withBase: p => p }, './deviceUpdate': presentation,
    '../components/DeviceUpdateConfirmation': { deviceUpdateConfirmation: (machines, total) => ({ machines, total }) },
  };
  const fetch = async (url, options) => {
    requests.push({ url, method: options.method ?? 'GET' });
    const snapshot = structuredClone(jobs[url.split('/')[3]] ?? null);
    if (hold && !options.method) { const wait = hold; hold = null; await wait; }
    if (failGet && !options.method) throw new Error('network unavailable');
    if (denyGet && !options.method) return { ok: false, status: 403, json: async () => ({ ok: false, error: '状态不可访问' }) };
    if (url === '/api/tasks/running-chats?forUpdate=1') {
      assert.equal(options.cache, 'no-store');
      return { ok: true, json: async () => ({ ok: true, tasks }) };
    }
    return { ok: true, status: 200, json: async () => options.method === 'POST'
      ? { ok: true, body: { ok: true, result: { update: snapshot } } } : { ok: true, update: snapshot } };
  };
  const exports = {};
  new Function('exports', 'require', 'fetch', 'setTimeout', 'clearTimeout', compile('../app/lib/useDeviceUpdates.ts'))(
    exports, n => { assert.ok(n in modules, n); return modules[n]; }, fetch,
    (fn, ms) => { const id = {}; timers.set(id, { fn, ms }); return id; }, id => timers.delete(id));
  function render(next = machines) {
    machines = next;
    for (let i = 0; i < 20; i++) {
      cursor = 0; dirty = false; effects.length = 0; result = exports.useDeviceUpdates(machines);
      effects.forEach(fn => fn()); if (!dirty) return result;
    }
    throw new Error('render loop');
  }
  const flush = async () => { await new Promise(r => setImmediate(r)); render(); await new Promise(r => setImmediate(r)); return render(); };
  return {
    render, flush, requests, timers, messages, dialogs, runningTasks: rows => { tasks = rows; },
    respond: next => { jobs[next.agentId] = next; },
    failGet: v => { failGet = v; }, denyGet: () => { denyGet = true; },
    hold: () => { let release; hold = new Promise(r => { release = r; }); return release; },
    tick: async (ms = 3_000) => { for (const [id, t] of [...timers]) if (t.ms === ms) { timers.delete(id); t.fn(); } return flush(); },
    unmount: () => { for (const slot of slots) slot?.cleanup?.(); },
  };
}
test('historical results do not flash/replay; shared machines do not query update state', async () => {
  const f = fixture({ a: job('done', 'a', { outcome: 'success' }) }, [{ agent_id: 'a' }, { agent_id: 'shared', access_role: 'shared' }]);
  f.render(); await f.flush(); assert.equal(f.requests.length, 1); assert.equal(f.messages.length, 0);
  assert.equal(f.render().succeeded.a, undefined); assert.equal(f.timers.size, 0);
});
test('single update tracks stages, flashes only verified success, and emits exactly one toast', async () => {
  const f = fixture(); f.render(); await f.flush(); f.respond(job());
  const pending = f.render().updateAgent('a'); await f.flush(); assert.equal(f.render().updating.a, true);
  f.respond(job('verifying')); await f.tick(); assert.equal(f.render().updates.a.stage, 'verifying'); assert.equal(f.messages.length, 0);
  f.respond(job('done', 'a', { outcome: 'success' })); await f.tick(); await pending;
  assert.equal(f.render().updating.a, false); assert.equal(f.render().succeeded.a, true);
  assert.deepEqual(f.messages.map(m => m.type), ['success']); await f.tick(); assert.equal(f.messages.length, 1);
  await f.tick(1_600); assert.equal(f.render().succeeded.a, false);
});
test('warning, partial failure, unknown and failure stop loading without completing the border', async () => {
  for (const [stage, outcome, type] of [['done', 'needs-action', 'warning'], ['done', 'partial-failure', 'warning'], ['unknown', undefined, 'warning'], ['failed', 'failed', 'error']]) {
    const f = fixture(); f.render(); await f.flush(); f.respond(job());
    const pending = f.render().updateAgent('a'); await f.flush();
    f.respond(job(stage, 'a', { outcome, error: '需要检查', pluginResults: [{ provider: 'codex', providerHome: '/custom', status: 'needs-trust', message: '请审查信任' }] }));
    await f.tick(); await pending; assert.equal(f.render().updating.a, false); assert.equal(f.render().succeeded.a, false);
    assert.deepEqual(f.messages.map(m => m.type), [type]); assert.match(f.messages[0].content, /需要检查.*codex.*请审查信任/);
  }
});
test('batch machines finish independently and emit only one aggregate notification', async () => {
  const f = fixture({}, [{ agent_id: 'a' }, { agent_id: 'b' }]); f.render(); await f.flush();
  f.respond(job()); f.respond(job('updating-plugin', 'b')); const pending = f.render().updateAllAgents(); await f.flush();
  assert.equal(f.dialogs.length, 0);
  assert.deepEqual(f.requests.slice(2).map(r => r.url), ['/api/tasks/running-chats?forUpdate=1', '/api/agents/a/action', '/api/agents/b/action']);
  f.respond(job('done', 'a', { outcome: 'success' })); await f.tick();
  assert.equal(f.render().updating.a, false); assert.equal(f.render().succeeded.a, true);
  assert.equal(f.render().updating.b, true); assert.equal(f.messages.length, 0);
  f.respond(job('failed', 'b', { outcome: 'failed', error: '安装失败' })); await f.tick(); await pending;
  assert.equal(f.render().updatingAll, false); assert.equal(f.render().succeeded.b, false); assert.equal(f.messages.length, 1);
  assert.equal(f.messages[0].type, 'warning'); assert.match(f.messages[0].content, /完成 1 台.*失败 1 台.*安装失败/);
});
const task = (agent_id, task_id, chat_count = 1) => ({ agent_id, task_id, task_name: '任务 ' + task_id, chat_count });
test('shared-only lists have no batch targets and single updates do not run the batch check', async () => {
  const shared = fixture({}, [{ agent_id: 's', access_role: 'shared' }]);
  await shared.render().updateAllAgents();
  assert.deepEqual(shared.requests, []);
  const f = fixture(); f.render(); await f.flush();
  f.runningTasks([task('a', '1')]);
  f.respond(job('done', 'a', { outcome: 'success' }));
  await f.render().updateAgent('a');
  assert.deepEqual(f.requests.map(r => r.url), ['/api/agents/a/update', '/api/agents/a/action']);
});
test('Update All checks once, groups live tasks on target machines and only submits the checked batch after confirmation', async () => {
  const f = fixture({}, [{ agent_id: 'a', name: '开发机' }, { agent_id: 'b', hostname: 'host' },
    { agent_id: 'idle' }, { agent_id: 'shared', access_role: 'shared' }]);
  f.render(); await f.flush();
  for (const id of ['a', 'b', 'idle']) f.respond(job('done', id, { outcome: 'success' }));
  f.runningTasks([task('b', '3'), task('shared', '4'), task('a', '1', 2), task('a', '2')]);
  const release = f.hold();
  const first = f.render().updateAllAgents();
  await f.render().updateAllAgents();
  assert.equal(f.render().updatingAll, true);
  assert.equal(f.requests.filter(r => r.url.includes('running-chats')).length, 1);
  release(); await f.flush();
  assert.equal(f.dialogs.length, 1);
  assert.equal(f.dialogs[0].total, 3);
  assert.deepEqual(f.dialogs[0].machines, [
    { id: 'a', name: '开发机', tasks: [task('a', '1', 2), task('a', '2')] },
    { id: 'b', name: 'host', tasks: [task('b', '3')] },
  ]);
  const posts = () => f.requests.filter(r => r.method === 'POST').map(r => r.url);
  assert.deepEqual(posts(), []);
  f.dialogs[0].resolve(false); await first;
  assert.equal(f.render().updatingAll, false);
  assert.deepEqual(posts(), []); assert.deepEqual(f.messages, []);
  f.runningTasks([task('a', 'new')]);
  const second = f.render().updateAllAgents(); await f.flush();
  assert.deepEqual(f.dialogs[1].machines[0].tasks, [task('a', 'new')]);
  f.render([{ agent_id: 'new-machine' }]);
  f.dialogs[1].resolve(true); await second;
  assert.deepEqual(posts(), ['/api/agents/a/action', '/api/agents/b/action', '/api/agents/idle/action']);
  assert.equal(f.messages.length, 1);
});
test('failed or invalid checks do not submit any updates, and a fresh check can retry', async () => {
  const f = fixture(); f.render(); await f.flush(); f.respond(job('done', 'a', { outcome: 'success' }));
  f.failGet(true); await f.render().updateAllAgents();
  f.failGet(false); f.runningTasks(undefined); await f.render().updateAllAgents();
  f.runningTasks([{}]); await f.render().updateAllAgents();
  assert.equal(f.render().updatingAll, false);
  assert.equal(f.requests.some(r => r.method === 'POST'), false);
  assert.deepEqual(f.messages.map(m => m.type), ['error', 'error', 'error']);
  f.runningTasks([]); await f.render().updateAllAgents();
  assert.equal(f.requests.filter(r => r.method === 'POST').length, 1);
});
test('leaving DevBox during the check or confirmation cancels the batch', async () => {
  for (const checking of [true, false]) {
    const f = fixture(); f.render(); await f.flush(); f.runningTasks([task('a', '1')]);
    const release = checking ? f.hold() : null;
    const pending = f.render().updateAllAgents(); await f.flush();
    f.unmount(); release?.(); f.dialogs[0]?.resolve(true);
    await pending;
    assert.equal(f.requests.some(r => r.method === 'POST'), false);
    assert.equal(f.messages.length, 0);
  }
});
test('pending updates resume on entry and report the terminal transition once', async () => {
  const f = fixture({ a: job('reconnecting') }); f.render(); await f.flush(); assert.equal(f.render().updating.a, true);
  f.respond(job('done', 'a', { outcome: 'success' })); await f.tick(5_000);
  assert.equal(f.render().updating.a, false); assert.equal(f.render().succeeded.a, true); assert.equal(f.messages.length, 1);
  await f.tick(5_000); assert.equal(f.messages.length, 1);
});
test('a stale initial response cannot overwrite a concurrently submitted update', async () => {
  const f = fixture({ a: job('done', 'a', { actionId: 'old', outcome: 'success' }) });
  const release = f.hold(); f.render(); f.respond(job()); const pending = f.render().updateAgent('a'); await f.flush();
  release(); await f.flush(); assert.equal(f.render().updates.a.actionId, 'update-a'); assert.equal(f.render().updating.a, true);
  f.respond(job('done', 'a', { outcome: 'success' })); await f.tick(); await pending; await f.tick(5_000); assert.equal(f.messages.length, 1);
});
test('network failure retains loading; inaccessible status settles to one warning', async () => {
  const f = fixture(); f.render(); await f.flush(); f.respond(job()); const pending = f.render().updateAgent('a'); await f.flush();
  f.failGet(true); await f.tick(); assert.equal(f.render().updating.a, true); assert.equal(f.messages.length, 0);
  f.failGet(false); f.denyGet(); await f.tick(); await pending; assert.equal(f.render().updating.a, false);
  assert.equal(f.messages.length, 1); assert.equal(f.messages[0].type, 'warning');
});
test('unmount aborts request polling and suppresses late messages', async () => {
  const f = fixture(); f.render(); await f.flush(); f.respond(job()); const pending = f.render().updateAgent('a'); await f.flush();
  f.unmount(); await pending; assert.equal(f.timers.size, 0); assert.equal(f.messages.length, 0);
});
