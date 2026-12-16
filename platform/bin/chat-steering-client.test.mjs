import * as chatMentions from '../app/lib/chatMentions.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import crypto from 'node:crypto';
import test from 'node:test';
import ts from 'typescript';
import * as submitHelpers from '../app/lib/composerSubmitIntent.mjs';
import { acceptUserMessage } from '../app/lib/acceptedUserMessages.mjs';

const compiled = ts.transpileModule(fs.readFileSync(new URL('../app/components/useChatSteering.ts', import.meta.url), 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText;

function fixture({ storage = new Map(), post = async () => ({ delivery: 'accepted' }), running = true, queueLength = 0 } = {}) {
  const slots = [];
  let cursor = 0;
  let effects = [];
  const timers = new Map();
  const calls = [];
  let cleared = 0;
  let normalSent = 0;
  let capability = { supported: true, canSteer: true, runId: 'run-one' };
  let queryResult = { delivery: 'pending' };
  const same = (a, b) => a && b && a.length === b.length && a.every((value, index) => Object.is(value, b[index]));
  const react = {
    useRef(value) { const index = cursor++; return slots[index] ??= { current: value }; },
    useState(initial) {
      const index = cursor++;
      if (!(index in slots)) slots[index] = initial;
      return [slots[index], (value) => { slots[index] = typeof value === 'function' ? value(slots[index]) : value; }];
    },
    useCallback(fn, deps) {
      const index = cursor++;
      if (!slots[index] || !same(slots[index].deps, deps)) slots[index] = { value: fn, deps };
      return slots[index].value;
    },
    useEffect(fn, deps) {
      const index = cursor++;
      if (slots[index] && same(slots[index].deps, deps)) return;
      effects.push(() => { slots[index]?.cleanup?.(); slots[index] = { deps, cleanup: fn() }; });
    },
  };
  const storageListeners = new Set();
  const window = {
    localStorage: {
      get length() { return storage.size; }, key: (index) => [...storage.keys()][index] ?? null,
      getItem: (key) => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, value),
      removeItem: (key) => storage.delete(key),
    },
    addEventListener: (type, handler) => { if (type === 'storage') storageListeners.add(handler); },
    removeEventListener: (type, handler) => { if (type === 'storage') storageListeners.delete(handler); },
    setInterval: (fn) => { const id = Symbol(); timers.set(id, fn); return id; },
    clearInterval: (id) => timers.delete(id),
  };
  const fetch = async (url, init) => {
    calls.push({ url, ...init });
    let body;
    let status = 200;
    if (init?.method) body = await post(JSON.parse(init.body));
    else if (url.includes('messageId=')) { body = queryResult; status = body.delivery === 'rejected' ? 409 : 200; }
    else body = { steering: capability };
    return { ok: status < 400, status, json: async () => body };
  };
  const exports = {};
  new Function('exports', 'require', 'window', 'fetch', 'crypto', compiled)(exports, (name) => {
    if (name.endsWith('/chatMentions.mjs')) return chatMentions;
    if (name === 'react') return react;
    if (name.endsWith('/basePath')) return { withBase: (path) => path };
    if (name.endsWith('/composerSubmitIntent.mjs')) return submitHelpers;
    throw new Error(name);
  }, window, fetch, crypto);
  const messages = [];
  let acceptedEvents = [];
  const options = {
    chatId: 'chat', running, queueLength, blocked: false,
    draft: { text: 'original', resources: [{ resourceId: 'image' }], mentions: [] },
    events: [], clearDraft: () => { cleared++; }, normalSend: async () => { normalSent++; },
    refreshQueue: async () => {}, notify: (text) => messages.push(text),
    onAccepted: (receipt) => { acceptedEvents = acceptUserMessage(acceptedEvents, receipt, acceptedEvents.length); },
  };
  const render = () => {
    cursor = 0;
    effects = [];
    const hook = exports.useChatSteering(options);
    for (const effect of effects) effect();
    return hook;
  };
  render();
  return { render, options, calls, messages, storage,
    acceptedEvents: () => acceptedEvents,
    syncStorage: () => { for (const key of [...storage.keys()]) for (const listener of storageListeners) listener({ key }); },
    setCapability: (value) => { capability = value; },
    setQuery: (value) => { queryResult = value; }, cleared: () => cleared, normalSent: () => normalSent,
    tick: async () => { for (const timer of timers.values()) await timer(); await new Promise((resolve) => setImmediate(resolve)); },
  };
}
function gate() { let resolve; const promise = new Promise((done) => { resolve = done; }); return { promise, resolve }; }
const mutations = (f) => f.calls.filter((call) => call.method);

function legacyReceiptStorage(delivery = 'unknown', format = 'keys') {
  const draft = { text: 'original', resources: [{ resourceId: 'image' }],
    mentions: [{ kind: 'chat', chatId: 'other', token: '@chat:other' }] };
  const receipt = { ...draft, messageId: 'legacy-message', runId: 'run-one', delivery, fingerprint: JSON.stringify(draft) };
  const key = 'weacon:chat-steering:v1:chat';
  return { receipt, storage: new Map(format === 'array'
    ? [[key, JSON.stringify([receipt])]]
    : [[`${key}:message:${receipt.messageId}:${delivery}`, JSON.stringify(receipt)]]) };
}

for (const delivery of ['pending', 'unknown']) {
  for (const format of ['array', 'keys']) {
    test(`cleaning a legacy ${delivery} draft preserves its delivery lock after reload (${format})`, async () => {
      const { storage, receipt } = legacyReceiptStorage(delivery, format);
      const f = fixture({ storage });
      // The shared composer restores the same text/images with stale mentions removed.
      assert.equal(f.render().currentDraftUncertain, true);
      await f.render().submit();
      assert.equal(mutations(f).length, 0);
      assert.equal(f.render().receipts[0].messageId, receipt.messageId);
      assert.equal(f.render().receipts[0].fingerprint, receipt.fingerprint);
      f.setQuery({ delivery: 'accepted' });
      await f.tick();
      assert.equal(f.cleared(), 1);
      assert.equal(f.render().busy, false);
      assert.equal(mutations(f).length, 0);
      assert.ok(f.calls.some((call) => call.url.includes(`messageId=${receipt.messageId}`)));
    });
  }
}

test('cross-tab acceptance clears the cleaned legacy draft without rewriting its receipt identity', async () => {
  const { storage, receipt } = legacyReceiptStorage();
  const first = fixture({ storage });
  assert.equal(first.render().busy, true);
  const second = fixture({ storage });
  second.options.events = [{ stage: 'message-accepted', payload: { messageId: receipt.messageId } }];
  second.render();
  first.syncStorage();
  assert.equal(first.cleared(), 1);
  assert.equal(first.render().currentDraftUncertain, false);
  assert.equal(first.render().receipts[0].fingerprint, receipt.fingerprint);
  assert.equal(mutations(first).length + mutations(second).length, 0);
});

test('legacy fingerprint normalization still distinguishes edited text, images and collaboration', async () => {
  for (const change of [
    { text: 'edited' }, { resources: [{ resourceId: 'new-image' }] }, { collaborationTarget: { userId: 'peer' } },
    { mentions: [{ kind: 'chat', chatId: 'other' }] },
  ]) {
    const { storage } = legacyReceiptStorage();
    const f = fixture({ storage });
    f.options.draft = { ...f.options.draft, ...change };
    assert.equal(f.render().currentDraftUncertain, false);
    f.setQuery({ delivery: 'accepted' });
    await f.tick();
    assert.equal(f.cleared(), 0);
  }
});

test('self references preserve the draft and create no steering request', async () => {
  const f = fixture();
  f.options.draft.text = '@chat:chat';
  f.options.draft.mentions = [{ kind: 'chat', chatId: 'chat', token: '@chat:chat' }];
  await f.render().submit();
  assert.equal(mutations(f).length, 0);
  assert.equal(f.cleared(), 0);
  assert.match(f.messages.at(-1), /引用自身/);
});

test('steering sends literal self tokens in logs unchanged without reference metadata', async () => {
  const f = fixture();
  f.options.draft.text = '检查日志：`@chat:chat`';
  await f.render().submit();
  assert.equal(mutations(f).length, 1);
  assert.equal(JSON.parse(mutations(f)[0].body).text, f.options.draft.text);
  assert.deepEqual(JSON.parse(mutations(f)[0].body).mentions, []);
});

test('steering keeps active reference tokens and excludes stale metadata', async () => {
  const f = fixture();
  f.options.draft.text = '参考 @chat:other';
  f.options.draft.mentions = [
    { kind: 'chat', chatId: 'other', token: '@chat:other' },
    { kind: 'chat', chatId: 'chat', token: '@chat:chat' },
  ];
  await f.render().submit();
  assert.deepEqual(JSON.parse(mutations(f)[0].body).mentions, [f.options.draft.mentions[0]]);
});

test('accepted direct input is sent once with the active run and clears only its own draft', async () => {
  const f = fixture();
  const hook = f.render();
  await Promise.all([hook.submit(), hook.submit()]);
  assert.equal(mutations(f).length, 1);
  const payload = JSON.parse(mutations(f)[0].body);
  assert.equal(payload.steer, true);
  assert.equal(payload.expectedRunId, 'run-one');
  assert.deepEqual(payload.resourceIds, ['image']);
  assert.equal(f.cleared(), 1);
  assert.equal(f.render().receipts[0].delivery, 'accepted');
});

test('HTTP acceptance projects an immediate user message and restores it without native events or another POST', async () => {
  const f = fixture();
  f.options.draft.mentions = [{ name: 'reference', token: '@reference' }];
  await f.render().submit();
  assert.equal(f.acceptedEvents().length, 1);
  assert.equal(f.acceptedEvents()[0].payload.text, 'original');
  assert.deepEqual(f.acceptedEvents()[0].payload.resources, [{ resourceId: 'image' }]);
  assert.deepEqual(f.acceptedEvents()[0].payload.mentions, f.options.draft.mentions);
  assert.ok(f.acceptedEvents()[0].createdAt);
  const restored = fixture({ storage: f.storage });
  assert.equal(restored.acceptedEvents().length, 1);
  assert.equal(mutations(restored).length, 0);
});

test('native acknowledgement hides the status but retains accepted content and resources for refresh handoff', async () => {
  const f = fixture();
  await f.render().submit();
  const id = f.render().receipts[0].messageId;
  f.options.events = [{ stage: 'progress', payload: { event: {
    method: 'item/completed', params: { item: { type: 'userMessage', id, text: 'original' } },
  } } }];
  f.render();
  assert.equal(f.render().receipts.length, 0);
  const restored = fixture({ storage: f.storage });
  assert.equal(restored.render().receipts.length, 0);
  assert.equal(restored.acceptedEvents()[0].payload.text, 'original');
  assert.deepEqual(restored.acceptedEvents()[0].payload.resources, [{ resourceId: 'image' }]);
  assert.equal(mutations(restored).length, 0);
});

test('native clientId retires accepted and uncertain receipts without resending after reload', async () => {
  for (const delivery of ['accepted', 'pending', 'unknown']) {
    const f = fixture({ post: async () => ({ delivery }) });
    await f.render().submit();
    const id = f.render().receipts[0].messageId;
    f.options.events = [{ stage: 'progress', payload: { event: {
      method: 'item/completed', params: { item: { type: 'userMessage', id: 'native-item', clientId: id, text: 'original' } },
    } } }];
    f.render();
    assert.equal(f.render().receipts.length, 0, delivery);
    assert.equal(f.render().currentDraftUncertain, false);
    assert.equal(f.cleared(), 1);
    assert.equal(mutations(f).length, 1);
    const restored = fixture({ storage: f.storage });
    assert.equal(restored.render().receipts.length, 0);
    assert.equal(restored.acceptedEvents()[0].payload.messageId, id);
    assert.deepEqual(restored.acceptedEvents()[0].payload.resources, [{ resourceId: 'image' }]);
    assert.equal(mutations(restored).length, 0);
  }
});

test('typing during submission preserves the newer text and attachments', async () => {
  const pending = gate();
  const f = fixture({ post: () => pending.promise });
  const submitting = f.render().submit();
  await new Promise((resolve) => setImmediate(resolve));
  f.options.draft = { text: 'newer draft', resources: [{ resourceId: 'new-image' }], mentions: [] };
  f.render();
  pending.resolve({ delivery: 'accepted' });
  await submitting;
  assert.equal(f.cleared(), 0);
});

test('an ambiguous HTTP transport never resends and rejection queried on HTTP 409 releases the composer', async () => {
  const f = fixture({ post: async () => { throw new Error('response lost'); } });
  await f.render().submit();
  assert.equal(f.render().busy, true);
  await f.render().submit();
  assert.equal(mutations(f).length, 1);
  const id = f.render().receipts[0].messageId;
  f.setQuery({ delivery: 'rejected', error: 'not written' });
  await f.tick();
  assert.equal(f.render().busy, false);
  assert.equal(f.cleared(), 0);
  assert.ok(f.calls.some((call) => call.url.includes(`messageId=${id}`)));
});

test('refresh restores pending request identity and resolves without another POST', async () => {
  const first = fixture({ post: async () => ({ delivery: 'pending' }) });
  await first.render().submit();
  const restored = fixture({ storage: first.storage });
  restored.setQuery({ delivery: 'accepted' });
  await restored.tick();
  assert.equal(restored.render().busy, false);
  assert.equal(mutations(restored).length, 0);
  assert.equal(restored.cleared(), 1);
});

test('queue insertion uses the same delivery lifecycle and does not clear the draft', async () => {
  const f = fixture();
  await f.render().submit({ id: 'queue-id', text: 'queued', resources: [], mentions: [] });
  assert.equal(mutations(f)[0].method, 'PATCH');
  const body = JSON.parse(mutations(f)[0].body);
  assert.deepEqual(body, { id: 'queue-id', operation: 'steer', expectedRunId: 'run-one', requestId: f.render().receipts[0].messageId });
  assert.notEqual(body.requestId, 'queue-id');
  assert.equal(f.cleared(), 0);
});

test('an idle shortcut sends normally only when no older queued messages exist', async () => {
  const idle = fixture({ running: false });
  await idle.render().submit();
  assert.equal(idle.normalSent(), 1);
  const queued = fixture({ running: false, queueLength: 1 });
  await queued.render().submit();
  assert.equal(queued.normalSent(), 0);
  assert.equal(mutations(queued).length, 0);
});

test('unresolved inputs lock only their exact draft; other drafts and queue items remain usable', async () => {
  const f = fixture({ post: async () => ({ delivery: 'unknown' }) });
  const original = f.options.draft;
  await f.render().submit();
  assert.equal(f.render().currentDraftUncertain, true);
  f.options.draft = { text: 'different request', resources: [], mentions: [] };
  assert.equal(f.render().busy, false);
  await f.render().submit();
  assert.equal(mutations(f).length, 2);
  assert.equal(f.render().receipts.length, 2);
  f.options.draft = original;
  assert.equal(f.render().busy, true);
  await f.render().submit();
  assert.equal(mutations(f).length, 2, 'restoring the original content cannot create a new UUID');
  const queued = { id: 'queue-other', text: 'queued', resources: [], mentions: [] };
  await f.render().submit(queued);
  assert.equal(mutations(f).length, 3);
  await f.render().submit(queued);
  assert.equal(mutations(f).length, 3, 'the same unresolved queue ID is never submitted twice');
});

test('the sampled run cannot silently switch during a capability refresh', async () => {
  const f = fixture();
  await f.tick();
  const sampled = f.render();
  f.setCapability({ supported: true, canSteer: true, runId: 'new-run' });
  await sampled.submit();
  assert.equal(mutations(f).length, 0);
  assert.ok(f.messages.some((text) => text.includes('轮次已变化')));
});

test('idle collaboration still sends normally while running collaboration and commands never steer', async () => {
  const idle = fixture({ running: false });
  idle.options.draft.collaborationTarget = { userId: 'peer' };
  await idle.render().submit();
  assert.equal(idle.normalSent(), 1);
  const running = fixture();
  running.options.draft.collaborationTarget = { userId: 'peer' };
  await running.render().submit();
  running.options.draft = { text: '/compact', resources: [], mentions: [] };
  await running.render().submit();
  assert.equal(mutations(running).length, 0);
});

test('accepted receipts from other tabs merge by ID and dismissed receipts stay hidden on replay and reload', async () => {
  const f = fixture();
  await f.render().submit();
  const ownId = f.render().receipts[0].messageId;
  f.options.events = [
    { stage: 'message-accepted', payload: { chatId: 'chat', messageId: 'other-tab', text: 'other tab text' } },
    { stage: 'message-accepted', payload: { chatId: 'chat', messageId: ownId, text: 'original' } },
  ];
  f.render();
  assert.equal(f.render().receipts.length, 2, 'a later existing receipt cannot overwrite an earlier new receipt');
  f.render().dismiss('other-tab');
  f.options.events = [...f.options.events];
  f.render();
  assert.deepEqual(f.render().receipts.map((item) => item.messageId), [ownId]);
  const restored = fixture({ storage: f.storage });
  restored.options.events = f.options.events;
  restored.render();
  assert.deepEqual(restored.render().receipts.map((item) => item.messageId), [ownId]);
});

test('late native message mapping and exact native history IDs retire accepted receipts', async () => {
  const f = fixture();
  await f.render().submit();
  const id = f.render().receipts[0].messageId;
  f.options.events = [
    { stage: 'message-accepted', payload: { messageId: id, nativeMessageId: 'native-history-uuid' } },
    { stage: 'started', payload: { native: true, nativeMessageId: 'native-history-uuid' } },
  ];
  f.render();
  assert.equal(f.render().receipts.length, 0);
});


test('independent receipt keys preserve pending messages from concurrently opened tabs before storage events arrive', async () => {
  const storage = new Map();
  const first = fixture({ storage, post: async () => ({ delivery: 'unknown' }) });
  const second = fixture({ storage, post: async () => ({ delivery: 'pending' }) });
  await first.render().submit();
  const firstId = first.render().receipts[0].messageId;
  second.options.draft = { text: 'second tab', resources: [], mentions: [] };
  await second.render().submit();
  const restored = fixture({ storage });
  assert.equal(restored.render().receipts.length, 2);
  assert.ok(restored.render().receipts.some((item) => item.messageId === firstId));
  assert.equal(restored.render().currentDraftUncertain, true);
  await restored.render().submit();
  assert.equal(mutations(restored).length, 0);
  first.syncStorage();
  assert.equal(first.render().receipts.length, 2);
});

test('storage synchronization clears only the matching draft and delayed unknown cannot undo acceptance', async () => {
  const storage = new Map();
  const first = fixture({ storage, post: async () => ({ delivery: 'unknown' }) });
  await first.render().submit();
  const id = first.render().receipts[0].messageId;
  const staleKey = [...storage.keys()].find((key) => key.endsWith(':unknown'));
  const stale = JSON.parse(storage.get(staleKey));
  const second = fixture({ storage });
  second.options.events = [{ stage: 'message-accepted', payload: { chatId: 'chat', messageId: id } }];
  second.render();
  first.syncStorage();
  assert.equal(first.render().currentDraftUncertain, false);
  assert.equal(first.cleared(), 1);
  storage.set(staleKey, JSON.stringify({ ...stale, error: 'late timeout' }));
  first.syncStorage();
  assert.equal(first.render().receipts[0].delivery, 'accepted');
  first.render().dismiss(id);
  second.syncStorage();
  assert.equal(second.render().receipts.length, 0);
  const reloaded = fixture({ storage });
  assert.equal(reloaded.render().receipts.length, 0);
});

test('legacy array migrates without dropping pending entries and merges with per-message receipts', async () => {
  const legacyKey = 'weacon:chat-steering:v1:chat';
  const legacy = { messageId: 'legacy-id', text: 'legacy', resources: [], mentions: [], delivery: 'unknown', fingerprint: 'legacy-fingerprint' };
  const storage = new Map([[legacyKey, JSON.stringify([legacy])]]);
  const first = fixture({ storage });
  assert.equal(first.render().receipts[0].messageId, 'legacy-id');
  assert.equal(storage.has(legacyKey), true, 'legacy source remains safe for concurrent older tabs');
  assert.ok([...storage.keys()].some((key) => key.includes(':message:legacy-id:unknown')));
  await first.render().submit();
  // An older tab writes the legacy representation during a rolling frontend update.
  storage.set(legacyKey, JSON.stringify([legacy]));
  first.syncStorage();
  assert.equal(first.render().receipts.length, 2);
  assert.equal(fixture({ storage }).render().receipts.length, 2);
});

test('exact native history resolves an unknown receipt after acknowledgement loss and triggers durable reconciliation', async () => {
  const f = fixture({ post: async () => ({ delivery: 'unknown' }) });
  await f.render().submit();
  const id = f.render().receipts[0].messageId;
  f.options.events = [{ stage: 'started', payload: { native: true, nativeMessageId: id, text: 'original' } }];
  f.render();
  assert.equal(f.render().currentDraftUncertain, false);
  assert.equal(f.render().receipts.length, 0);
  assert.equal(f.cleared(), 1);
  assert.ok(f.calls.some((call) => call.url.includes(`messageId=${id}`)));
  f.setQuery({ delivery: 'unknown', error: 'late Agent status' });
  await f.tick();
  assert.equal(f.render().receipts.length, 0);
  assert.equal(fixture({ storage: f.storage }).render().receipts.length, 0);
});

test('matching text, assistant IDs and turn IDs cannot confirm an uncertain message', async () => {
  const f = fixture({ post: async () => ({ delivery: 'unknown' }) });
  await f.render().submit();
  const id = f.render().receipts[0].messageId;
  f.options.events = [
    { stage: 'started', payload: { native: true, nativeMessageId: 'different-id', text: 'original' } },
    { stage: 'progress', payload: { event: { type: 'assistant', uuid: id } } },
    { stage: 'progress', payload: { event: { type: 'turn/completed', params: { turn: { id } } } } },
  ];
  f.render();
  assert.equal(f.render().currentDraftUncertain, true);
  assert.equal(f.cleared(), 0);
});


test('rejected queue insertion retries with a new delivery ID but unknown locks the source queue ID', async () => {
  let delivery = 'rejected';
  const f = fixture({ post: async () => ({ delivery }) });
  const queued = { id: 'source-queue', text: 'queued message', resources: [], mentions: [] };
  await f.render().submit(queued);
  const firstId = JSON.parse(mutations(f)[0].body).requestId;
  delivery = 'unknown';
  await f.render().submit(queued);
  const secondId = JSON.parse(mutations(f)[1].body).requestId;
  assert.notEqual(firstId, secondId);
  assert.deepEqual(f.render().uncertainQueueIds, ['source-queue']);
  await f.render().submit(queued);
  assert.equal(mutations(f).length, 2);
  await f.tick();
  assert.ok(f.calls.some((call) => call.url.includes(`messageId=${secondId}`)));
});


test('a delayed HTTP timeout cannot unlock an uncleared draft after another tab acknowledged it', async () => {
  const pending = gate();
  const storage = new Map();
  const first = fixture({ storage, post: async () => pending.promise });
  const request = first.render().submit();
  await new Promise((resolve) => setImmediate(resolve));
  const id = first.render().receipts[0].messageId;
  const second = fixture({ storage });
  second.options.events = [{ stage: 'message-accepted', payload: { messageId: id } }];
  second.render();
  // No storage event has arrived in the first tab yet.
  pending.resolve({ delivery: 'unknown' });
  await request;
  assert.equal(first.render().currentDraftUncertain, false);
  assert.equal(first.cleared(), 1);
});

test('cross-tab acceptance preserves edited drafts and terminal cleanup retains only its receipt key', async () => {
  const storage = new Map();
  const first = fixture({ storage, post: async () => ({ delivery: 'unknown' }) });
  await first.render().submit();
  const id = first.render().receipts[0].messageId;
  first.options.draft = { text: 'new draft', resources: [], mentions: [] };
  first.render();
  const second = fixture({ storage });
  second.options.events = [{ stage: 'message-accepted', payload: { messageId: id } }];
  second.render();
  first.syncStorage();
  assert.equal(first.cleared(), 0);
  first.render().dismiss(id);
  const keys = [...storage.keys()].filter((key) => key.includes(`:message:${id}:`));
  assert.equal(keys.length, 1);
  assert.ok(keys[0].endsWith(':accepted:dismissed'));
  assert.equal(JSON.parse(storage.get(keys[0])).text, '');
});

for (const queued of [false, true]) {
  test(`Codex slash prompt can steer from ${queued ? 'queue' : 'composer'}`, async () => {
    const f = fixture();
    f.options.allowSlashPrompts = true;
    f.options.draft.text = '/xdev-fullstack:fullstack-prepare';
    await f.render().submit(queued ? { ...f.options.draft, id: 'queue-id' } : undefined);
    assert.equal(mutations(f).length, 1);
    assert.equal(f.messages.length, 0);
    assert.equal(f.render().receipts[0].delivery, 'accepted');
  });
}
test('Codex platform commands still cannot steer', async () => {
  const f = fixture();
  f.options.allowSlashPrompts = true;
  f.options.draft.text = '/compact';
  await f.render().submit();
  assert.equal(mutations(f).length, 0);
  assert.equal(f.messages.length, 1);
});
