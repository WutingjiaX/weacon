import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import ts from 'typescript';

function fixture(initial = null, activeChats = []) {
  const slots = [], requests = [], effects = [], timers = new Map();
  let cursor = 0, dirty = false, result, agentId = 'agent', manageable = true;
  let restart = initial, hold, failPost = false, failGet = 0, rejectPost = 0;
  const warnings = [], confirmations = [], successes = [];
  const same = (a, b) => a?.length === b.length && b.every((value, i) => Object.is(value, a[i]));
  const react = {
    useState(initial) {
      const i = cursor++;
      slots[i] ??= { value: initial };
      return [slots[i].value, (value) => { if (!Object.is(value, slots[i].value)) { slots[i].value = value; dirty = true; } }];
    },
    useRef(initial) { return slots[cursor++] ??= { current: initial }; },
    useCallback(fn, deps) {
      const i = cursor++;
      if (!same(slots[i]?.deps, deps)) slots[i] = { deps, fn };
      return slots[i].fn;
    },
    useEffect(fn, deps) {
      const i = cursor++;
      if (!same(slots[i]?.deps, deps)) effects.push(() => { slots[i]?.cleanup?.(); slots[i] = { deps, cleanup: fn() }; });
    },
  };
  const message = { success(text) { successes.push(text); }, error() {}, warning(text) { warnings.push(text); } };
  const modal = { confirm(config) { confirmations.push(config); } };
  const modules = { react, antd: { App: { useApp: () => ({ message, modal }) } }, './basePath': { withBase: (path) => path } };
  const source = readFileSync(new URL('../app/lib/useDevboxRestart.ts', import.meta.url), 'utf8');
  const exports = {};
  const fetch = async (url, options) => {
    requests.push({ url, method: options.method ?? 'GET', ...(options.body ? { body: JSON.parse(options.body) } : {}) });
    const captured = restart;
    if (hold) { const wait = hold; hold = undefined; await wait; }
    if (options.method === 'POST' && failPost) throw new Error('response lost');
    if (options.method === 'POST' && rejectPost) return { ok: false, status: rejectPost, json: async () => ({ ok: false, error: 'rejected' }) };
    if (!options.method && failGet > 0) { failGet--; throw new Error('status unavailable'); }
    return { ok: true, json: async () => ({ ok: true, restart: captured }) };
  };
  const code = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  new Function('exports', 'require', 'fetch', 'setInterval', 'clearInterval', 'setTimeout', 'clearTimeout', code)(exports, (name) => {
    assert.ok(Object.hasOwn(modules, name), name); return modules[name];
  }, fetch,
    (fn, ms) => { const id = {}; timers.set(id, { fn, ms, repeat: true }); return id; }, (id) => timers.delete(id),
    (fn, ms) => { const id = {}; timers.set(id, { fn, ms, repeat: false }); return id; }, (id) => timers.delete(id));
  function render(nextAgent = agentId, nextManageable = manageable) {
    agentId = nextAgent; manageable = nextManageable;
    for (let i = 0; i < 20; i++) {
      cursor = 0; dirty = false; effects.length = 0;
      result = exports.useDevboxRestart(agentId, manageable, activeChats);
      effects.forEach((fn) => fn());
      if (!dirty) return result;
    }
    throw new Error('render loop');
  }
  const flush = async () => {
    await new Promise((resolve) => setImmediate(resolve)); render();
    await new Promise((resolve) => setImmediate(resolve)); return render();
  };
  return {
    render, flush, requests, timers, warnings, confirmations, successes,
    failGet: (count) => { failGet = count; },
    rejectPost: (status) => { rejectPost = status; },
    respond: (next) => { restart = next; },
    hold: () => { let release; hold = new Promise((resolve) => { release = resolve; }); return release; },
    losePost: () => { failPost = true; },
    tick: async () => { for (const [id, task] of [...timers]) { if (!task.repeat) timers.delete(id); task.fn(); } return flush(); },
    unmount: () => { for (const slot of slots) slot?.cleanup?.(); },
  };
}
const state = (status = 'restarting', actionId = 'action') => ({ actionId, status, error: null });

test('entering an idle/completed DevBox reads once and schedules no polling', async () => {
  for (const initial of [null, state('done'), state('failed')]) {
    const f = fixture(initial);
    f.render(); await f.flush();
    await f.tick(); await f.tick();
    assert.equal(f.requests.length, 1);
    assert.equal(f.timers.size, 0);
  }
});

test('user restart starts action-specific polling, completion stops it', async () => {
  const f = fixture();
  f.render(); await f.flush();
  f.respond(state());
  f.render().start(); await f.flush();
  assert.equal(f.requests[1].method, 'POST');
  assert.deepEqual(f.requests[1].body, { type: 'restart-agent', payload: { updateCodex: true } });
  assert.equal(f.timers.size, 1);
  await f.tick();
  assert.match(f.requests.at(-1).url, /restart\?actionId=action$/);
  f.respond(state('done'));
  assert.equal((await f.tick()).restart.status, 'done');
  assert.equal(f.timers.size, 0);
  const count = f.requests.length;
  await f.tick();
  assert.equal(f.requests.length, count);
});

test('Restart confirms if chats are active and displays the verified Codex version', async () => {
  const f = fixture(null, ['active-chat']);
  f.render(); await f.flush();
  f.respond({ ...state(), updateCodex: true });
  f.render().start();
  assert.equal(f.requests.length, 1);
  await f.confirmations[0].onOk();
  await f.flush();
  assert.deepEqual(f.requests[1].body, { type: 'restart-agent', payload: { updateCodex: true } });
  f.respond({ ...state('done'), updateCodex: true, codexVersion: '0.173.0' });
  await f.tick();
  assert.match(f.successes[0], /Codex app-server 0\.173\.0/);
});

test('a pending restart is resumed on entry and unknown status uses a slower poll', async () => {
  const f = fixture(state());
  f.render(); await f.flush();
  assert.equal(f.requests.length, 1);
  assert.equal([...f.timers.values()][0].ms, 5_000);
  f.respond(state('unknown'));
  await f.tick();
  assert.equal([...f.timers.values()][0].ms, 60_000);
  f.unmount();
  assert.equal(f.timers.size, 0);
});

test('switching DevBoxes discards a late response and clears the old poll', async () => {
  const f = fixture(state());
  f.render(); await f.flush();
  const release = f.hold();
  const pending = f.tick();
  f.respond(null);
  f.render('other-agent'); await f.flush();
  release(); await pending;
  assert.equal(f.render().restart, null);
  assert.equal(f.timers.size, 0);
  assert.match(f.requests.at(-1).url, /other-agent\/restart$/);
});

test('an initial read cannot overwrite the action returned by a concurrent submit', async () => {
  const f = fixture(state('done', 'old-action'));
  const release = f.hold();
  f.render();
  f.respond(state('restarting', 'new-action'));
  f.render().start(); await f.flush();
  release();
  const result = await f.flush();
  assert.equal(result.restart.actionId, 'new-action');
  assert.equal(f.timers.size, 1);
});

test('a lost POST response triggers one recovery read and resumes its operation', async () => {
  const f = fixture();
  f.render(); await f.flush();
  f.respond(state()); f.losePost();
  f.render().start(); await f.flush();
  assert.deepEqual(f.requests.map((request) => request.method), ['GET', 'POST', 'GET']);
  assert.equal(f.render().restart.actionId, 'action');
  assert.equal(f.timers.size, 1);
});

test('unmanageable DevBoxes never request restart status', async () => {
  const f = fixture();
  f.render('agent', false); await f.flush();
  assert.equal(f.requests.length, 0);
  assert.equal(f.timers.size, 0);
});

test('lost POST recovery retries an empty read until the delayed operation becomes visible', async () => {
  const f = fixture();
  f.render(); await f.flush();
  f.losePost(); f.render().start(); await f.flush();
  assert.equal(f.requests.length, 3);
  assert.equal(f.render().pending, true);
  assert.equal(f.timers.size, 1);
  f.respond(state('restarting', 'late-action'));
  await f.tick();
  assert.equal(f.render().restart.actionId, 'late-action');
  await f.tick();
  assert.match(f.requests.at(-1).url, /actionId=late-action$/);
});

test('an old terminal record cannot end recovery of an uncertain new POST', async () => {
  const f = fixture(state('done', 'previous-action'));
  f.render(); await f.flush();
  f.losePost(); f.render().start(); await f.flush();
  assert.equal(f.render().pending, true);
  await f.tick();
  assert.equal(f.render().pending, true);
  f.respond(state('failed', 'new-action'));
  await f.tick();
  assert.equal(f.render().restart.actionId, 'new-action');
  assert.equal(f.render().pending, false);
  assert.equal(f.timers.size, 0);
});

test('uncertain submission recovery has a bounded budget even when reads fail', async () => {
  const f = fixture();
  f.render(); await f.flush();
  f.failGet(20); f.losePost(); f.render().start(); await f.flush();
  for (let i = 0; i < 11; i++) await f.tick();
  assert.equal(f.requests.length, 14, 'one initial GET, one POST, twelve recovery GETs');
  assert.equal(f.timers.size, 0);
  assert.equal(f.render().pending, false);
  assert.equal(f.warnings.length, 1);
  await f.tick();
  assert.equal(f.requests.length, 14);
});

test('switching DevBoxes cancels uncertain submission recovery', async () => {
  const f = fixture();
  f.render(); await f.flush();
  f.losePost(); f.render().start(); await f.flush();
  f.render('other-agent'); await f.flush();
  assert.equal(f.render().pending, false);
  assert.equal(f.timers.size, 0);
  const count = f.requests.length;
  await f.tick();
  assert.equal(f.requests.length, count);
});

test('an explicit 4xx rejection does not start submission recovery', async () => {
  const f = fixture();
  f.render(); await f.flush();
  f.rejectPost(403); f.render().start(); await f.flush();
  assert.equal(f.requests.length, 2);
  assert.equal(f.timers.size, 0);
  assert.equal(f.render().pending, false);
});

test('an unresolved initial read cannot mistake an old terminal record for the new request', async () => {
  const f = fixture(state('done', 'old-action'));
  const release = f.hold();
  f.render();
  f.losePost(); f.render().start(); await f.flush();
  assert.equal(f.render().pending, true);
  release(); await f.flush();
  assert.equal(f.render().pending, true);
  f.respond(state('restarting', 'new-action')); await f.tick();
  assert.equal(f.render().restart.actionId, 'new-action');
});
