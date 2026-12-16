import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import ts from 'typescript';

const user = (id = 'alice', referenceId) => ({ kind: 'user', userId: id, label: id, token: `@user:${id}`, referenceId });
const ref = (id, userId = 'alice', extra = {}) => ({ id, userId, status: 'ready', total: 1, completed: 1, used: false, ...extra });
const deferred = () => { let resolve; const promise = new Promise((done) => { resolve = done; }); return { promise, resolve }; };
const settle = () => new Promise((resolve) => setImmediate(resolve));

function fixture(handler) {
  const slots = [];
  let cursor = 0, effects = [], currentMentions = [], currentChatId = 'current';
  const requests = [], timers = new Map();
  let nextTimer = 0;
  const same = (a, b) => a && b && a.length === b.length && a.every((item, index) => Object.is(item, b[index]));
  const react = {
    useState(value) { const i = cursor++; if (!(i in slots)) slots[i] = value; return [slots[i], (next) => { slots[i] = typeof next === 'function' ? next(slots[i]) : next; }]; },
    useRef(value) { const i = cursor++; if (!(i in slots)) slots[i] = { current: value }; return slots[i]; },
    useMemo(fn, deps) { const i = cursor++; if (!slots[i] || !same(slots[i].deps, deps)) slots[i] = { value: fn(), deps }; return slots[i].value; },
    useCallback(fn, deps) { return react.useMemo(() => fn, deps); },
    useEffect(fn, deps) { const i = cursor++; if (!slots[i] || !same(slots[i].deps, deps)) effects.push(() => { slots[i]?.cleanup?.(); slots[i] = { deps, cleanup: fn() }; }); },
  };
  const source = fs.readFileSync(new URL('../app/components/ChatUserReferences.tsx', import.meta.url), 'utf8');
  const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX } }).outputText;
  const exports = {};
  const setMentions = (update) => { currentMentions = typeof update === 'function' ? update(currentMentions) : update; };
  const fetch = async (url, options = {}) => {
    const request = { url, method: options.method || 'GET', userId: options.body ? JSON.parse(options.body).userId : undefined };
    requests.push(request);
    const body = await handler(request);
    return { ok: body.ok !== false, json: async () => body };
  };
  new Function('exports', 'require', 'fetch', 'setTimeout', 'clearTimeout', compiled)(exports, (name) => {
    if (name === 'react') return react;
    if (name.endsWith('/basePath')) return { withBase: (value) => value };
    return {};
  }, fetch, (fn) => { const id = ++nextTimer; timers.set(id, fn); return id; }, (id) => timers.delete(id));
  const render = (mentions = currentMentions, chatId = currentChatId) => {
    currentMentions = mentions; currentChatId = chatId; cursor = 0; effects = [];
    const value = exports.useChatUserReferences(currentChatId, currentMentions, true, setMentions);
    for (const effect of effects) effect();
    return value;
  };
  return { render, requests, get mentions() { return currentMentions; }, tick: async () => { const callbacks = [...timers.values()]; timers.clear(); for (const callback of callbacks) await callback(); } };
}

test('reselect waits for its new POST and never binds an older used reference from GET', async () => {
  const preparation = deferred();
  const f = fixture((request) => request.method === 'POST' ? preparation.promise : { ok: true, references: [ref('old', 'alice', { used: true })] });
  const initial = f.render([]);
  const pending = initial.prepare('alice');
  f.render([user()]);
  await settle();
  assert.equal(f.mentions[0].referenceId, undefined);
  assert.equal(f.render().blocked, true);
  preparation.resolve({ ok: true, reference: ref('new') });
  await pending;
  const ready = f.render();
  assert.equal(f.mentions[0].referenceId, 'new');
  assert.equal(ready.blocked, false);
  assert.equal(f.requests.filter((request) => request.method === 'POST').length, 1);
});

test('an older GET cannot overwrite the immutable reference returned by explicit retry', async () => {
  const olderGet = deferred();
  const f = fixture((request) => request.method === 'GET' ? olderGet.promise : { ok: true, reference: ref('new') });
  const initial = f.render([user('alice', 'failed')]);
  await initial.prepare('alice');
  assert.equal(f.mentions[0].referenceId, 'new');
  olderGet.resolve({ ok: true, references: [ref('failed', 'alice', { status: 'failed' })] });
  await settle();
  assert.equal(f.mentions[0].referenceId, 'new');
  assert.equal(f.render().blocked, false);
});

test('late prefetch response after token removal is cancelled by exact reference id', async () => {
  const preparation = deferred();
  const f = fixture((request) => request.method === 'POST' ? preparation.promise : { ok: true, references: [] });
  const initial = f.render([]);
  const pending = initial.prepare('alice');
  f.render([user()]);
  await settle();
  f.render([]);
  preparation.resolve({ ok: true, reference: ref('late') });
  await pending;
  assert.deepEqual(f.mentions, []);
  assert.ok(f.requests.some((request) => request.method === 'DELETE' && request.url.endsWith('?referenceId=late')));
});

test('late prefetch response after chat switch cleans its original chat only', async () => {
  const preparation = deferred();
  const f = fixture((request) => request.method === 'POST' ? preparation.promise : { ok: true, references: [] });
  const initial = f.render([]);
  const pending = initial.prepare('alice');
  f.render([user()]);
  f.render([], 'different');
  preparation.resolve({ ok: true, reference: ref('late') });
  await pending;
  assert.ok(f.requests.some((request) => request.method === 'DELETE' && request.url === '/api/tasks/chat/current/user-references?referenceId=late'));
  assert.deepEqual(f.mentions, []);
});

test('cancelled multi-user polling cannot prepare the next user after its first await', async () => {
  const preparation = deferred();
  const f = fixture((request) => request.method === 'POST' ? preparation.promise : { ok: true, references: [] });
  f.render([user('alice'), user('bob')]);
  await settle();
  assert.equal(f.requests.filter((request) => request.method === 'POST').length, 1);
  f.render([]);
  preparation.resolve({ ok: true, reference: ref('late') });
  await settle();
  assert.equal(f.requests.some((request) => request.method === 'POST' && request.userId === 'bob'), false);
});

test('restored used reference ids remain pinned for retry even if a newer version exists', async () => {
  const f = fixture(() => ({ ok: true, references: [ref('newer')] }));
  f.render([user('alice', 'used-unknown-send')]);
  await settle();
  assert.equal(f.mentions[0].referenceId, 'used-unknown-send');
  assert.equal(f.requests.some((request) => request.method === 'POST'), false);
});

test('removing and reselecting during the same prefetch reuses that request without cancelling its result', async () => {
  const preparation = deferred();
  const f = fixture((request) => request.method === 'POST' ? preparation.promise : { ok: true, references: [] });
  const first = f.render([]).prepare('alice');
  f.render([user()]);
  f.render([]);
  const second = f.render().prepare('alice');
  f.render([user()]);
  preparation.resolve({ ok: true, reference: ref('new') });
  await Promise.all([first, second]);
  assert.equal(f.requests.filter((request) => request.method === 'POST').length, 1);
  assert.equal(f.mentions[0].referenceId, 'new');
  assert.equal(f.requests.filter((request) => request.method === 'DELETE').length, 0);
});

test('a restored used snapshot keeps its id and becomes ready for an idempotent retry', async () => {
  const f = fixture(() => ({ ok: true, references: [ref('used', 'alice', { used: true })] }));
  f.render([user('alice', 'used')]);
  await settle();
  assert.equal(f.render().blocked, false);
  assert.equal(f.mentions[0].referenceId, 'used');
  assert.equal(f.requests.some((request) => request.method === 'POST'), false);
});

test('explicit retry blocks the old ready snapshot until its new preparation is confirmed', async () => {
  const preparation = deferred();
  const f = fixture((request) => request.method === 'POST' ? preparation.promise : { ok: true, references: [ref('old')] });
  f.render([user('alice', 'old')]);
  await settle();
  const ready = f.render();
  assert.equal(ready.blocked, false);
  const pending = ready.prepare('alice');
  assert.equal(f.render().blocked, true);
  preparation.resolve({ ok: true, reference: ref('new') });
  await pending;
  assert.equal(f.render().blocked, false);
  assert.equal(f.mentions[0].referenceId, 'new');
});

test('multiple queued preparations stay blocked until each bound snapshot is ready', async () => {
  let references = [ref('a', 'alice', { status: 'preparing', used: true }), ref('b', 'bob', { status: 'queued', completed: 0, used: true })];
  const f = fixture(() => ({ ok: true, references }));
  f.render([user('alice', 'a'), user('bob', 'b')]);
  await settle();
  assert.equal(f.render().blocked, true);
  references = references.map((item) => ({ ...item, status: 'ready', completed: 1 }));
  await f.tick();
  await settle();
  assert.equal(f.render().blocked, false);
  assert.deepEqual(f.mentions.map((item) => item.referenceId), ['a', 'b']);
  assert.equal(f.requests.some((request) => request.method === 'POST'), false);
});

test('GET requests pinned ids and reads their exact status ahead of the latest user revision', async () => {
  const f = fixture(() => ({ ok: true, references: [ref('newer'), ref('used-older', 'alice', { used: true })] }));
  f.render([user('alice', 'used-older')]);
  await settle();
  const ready = f.render();
  assert.equal(ready.blocked, false);
  assert.equal(f.mentions[0].referenceId, 'used-older');
  assert.deepEqual(ready.references.map((item) => item.id), ['used-older']);
  assert.ok(f.requests[0].url.endsWith('?referenceIds=used-older'));
  assert.equal(f.requests.some((request) => request.method === 'POST'), false);
});

test('an actor-invisible cached snapshot blocks sending and only explicit retry replaces its pinned identity', async () => {
  let visible = true;
  const f = fixture((request) => request.method === 'POST'
    ? { ok: true, reference: ref('own-new') }
    : { ok: true, references: visible ? [ref('old')] : [ref('own-newer')], unavailableReferenceIds: visible ? [] : ['old'] });
  f.render([user('alice', 'old')]);
  await settle();
  assert.equal(f.render().blocked, false);
  visible = false;
  await f.tick();
  await settle();
  const unavailable = f.render();
  assert.equal(unavailable.blocked, true);
  assert.match(unavailable.error, /已失效|当前账号/);
  assert.equal(f.mentions[0].referenceId, 'old');
  assert.equal(unavailable.references[0].status, 'failed');
  assert.match(unavailable.references[0].error, /已失效|当前账号/);
  assert.equal(f.requests.some((request) => request.method === 'POST'), false);
  await unavailable.prepare('alice');
  const ready = f.render();
  assert.equal(f.mentions[0].referenceId, 'own-new');
  assert.equal(ready.blocked, false);
  assert.equal(ready.error, '');
  assert.equal(f.requests.some((request) => request.method === 'DELETE'), false);
});
