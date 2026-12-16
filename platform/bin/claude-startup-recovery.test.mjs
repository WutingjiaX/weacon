import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import ts from 'typescript';
import { nativeSteeringMessageIds } from '../app/lib/composerSubmitIntent.mjs';

function load(file, modules, window) {
  const code = ts.transpileModule(fs.readFileSync(new URL(`../${file}`, import.meta.url), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const exports = {};
  new Function('exports', 'require', 'window', code)(exports, (name) => modules[name] ?? {}, window);
  return exports;
}
const empty = () => ({ input: '', resources: [], mentions: [], collaborationTarget: null });
const original = () => ({ input: '原始提示词\n保留换行', resources: [{ resourceId: 'image' }],
  mentions: [{ kind: 'chat', token: '@会话', chatId: 'referenced' }], collaborationTarget: null });
const failure = (payload = {}) => ({ stage: 'chat-failed', actionId: 'request',
  payload: { inputNotDelivered: true, sessionExists: false, error: 'spawn claude ENOENT', ...payload } });
const queued = () => ({ id: 'queued', text: original().input, resources: original().resources,
  mentions: original().mentions, collaborationTarget: null, status: 'failed', restoreOnFailure: true });
const flush = () => new Promise((resolve) => setImmediate(resolve));

function fixture({ storage = new Map(), remove, provider } = {}) {
  const slots = [];
  let cursor = 0, effects = [];
  const same = (a, b) => a?.length === b?.length && a.every((item, i) => Object.is(item, b[i]));
  const react = {
    useRef(value) { const i = cursor++; return slots[i] ??= { current: value }; },
    useCallback(fn, deps) {
      const i = cursor++;
      if (!slots[i] || !same(slots[i].deps, deps)) slots[i] = { fn, deps };
      return slots[i].fn;
    },
    useEffect(fn, deps) {
      const i = cursor++;
      if (!slots[i] || !same(slots[i].deps, deps)) effects.push(() => { slots[i] = { deps }; fn(); });
    },
  };
  const window = { localStorage: { getItem: (key) => storage.get(key) ?? null,
    setItem: (key, value) => storage.set(key, value), removeItem: (key) => storage.delete(key) } };
  const state = load('app/tasks-chat-composer-state.ts', { react }, window);
  const shared = load('app/components/useChatStartupRecovery.ts', {
    react, '../tasks-chat-composer-state': state,
    '../lib/composerSubmitIntent.mjs': { nativeSteeringMessageIds },
  }, window);
  const { useClaudeStartupRecovery } = load('app/components/useClaudeStartupRecovery.ts', { './useChatStartupRecovery': shared }, window);
  const applied = [], notices = [], removed = [];
  let options = { taskId: 'task', chatId: 'chat', enabled: true, provider, events: [], items: [], draft: empty(),
    remove: async (id, recovery) => { removed.push(id); return remove ? remove(id, recovery) : options.items.find((item) => item.id === id); },
    apply: (draft) => { applied.push(draft); options = { ...options, draft }; },
    notify: (text) => notices.push(text) };
  const render = (changes = {}) => {
    options = { ...options, ...changes }; cursor = 0; effects = [];
    const hook = useClaudeStartupRecovery(options);
    for (const effect of effects) effect();
    return hook;
  };
  return { render, storage, applied, notices, removed };
}

test('direct spawn failure restores exact text, attachments and mentions once, including after reload', async () => {
  const storage = new Map();
  fixture({ storage }).render().remember('request', original());
  const reloaded = fixture({ storage });
  assert.equal(reloaded.render({ events: [failure()] }).missingSession('request'), true);
  await flush();
  assert.deepEqual(reloaded.applied, [original()]);
  assert.match(reloaded.notices[0], /已回填到输入框，请稍后重试/);
  reloaded.render(); await flush();
  assert.equal(reloaded.applied.length, 1);
  assert.equal(storage.has('weacon:claude-pending-input:task:chat'), false);
});

test('Antigravity authentication failure restores text, attachments and mentions after reload in its own namespace', async () => {
  const storage = new Map();
  fixture({ storage, provider: 'antigravity' }).render().remember('request', original());
  assert.equal(storage.has('weacon:antigravity-pending-input:task:chat'), true);
  const claude = fixture({ storage }); claude.render({ events: [failure()] }); await flush();
  assert.deepEqual(claude.applied, [], 'Claude must not consume the Antigravity receipt');
  const reloaded = fixture({ storage, provider: 'antigravity' });
  reloaded.render({ events: [failure({ error: 'Authentication required' })] }); await flush();
  assert.deepEqual(reloaded.applied, [original()]);
  assert.match(reloaded.notices[0], /^Antigravity/);
  reloaded.render(); await flush(); assert.equal(reloaded.applied.length, 1);
  assert.equal(storage.has('weacon:antigravity-pending-input:task:chat'), false);
});

test('Antigravity model failure, interrupted preparation and unknown delivery cannot auto-restore', async () => {
  for (const payload of [{ inputNotDelivered: false }, { inputNotDelivered: undefined }, { interrupted: true }]) {
    const f = fixture({ provider: 'antigravity' });
    f.render().remember('request', original());
    f.render({ events: [failure(payload)] }); await flush();
    assert.deepEqual(f.applied, []); assert.deepEqual(f.notices, []);
  }
});

test('polling recovers an undelivered queue item only after the safe cancellation receipt', async () => {
  let release;
  const item = queued();
  const f = fixture({ remove: () => new Promise((resolve) => { release = resolve; }) });
  f.render({ items: [item] });
  assert.deepEqual(f.applied, []);
  release(item); await flush();
  assert.deepEqual(f.applied, [original()]);
  assert.deepEqual(f.removed, ['queued']);
});

test('model failure, stop, unknown delivery and other senders cannot auto-restore', async () => {
  for (const payload of [{ inputNotDelivered: undefined }, { interrupted: true }]) {
    const f = fixture();
    f.render().remember('request', original());
    f.render({ events: [failure(payload)] }); await flush();
    assert.deepEqual(f.applied, []);
    assert.deepEqual(f.notices, []);
  }
  for (const item of [{ ...queued(), restoreOnFailure: false }, { ...queued(), status: 'dispatch_unknown' }]) {
    const f = fixture(); f.render({ items: [item] }); await flush();
    assert.deepEqual(f.removed, []);
    assert.deepEqual(f.applied, []);
  }
});

test('a new draft retains the failed queue entry; typing during cancellation preserves both texts', async () => {
  const item = queued();
  const f = fixture();
  f.render({ items: [item], draft: { ...empty(), input: '新草稿' } }); await flush();
  assert.deepEqual(f.removed, []);
  assert.deepEqual(f.applied, []);
  f.render({ draft: empty() }); await flush();
  assert.deepEqual(f.applied, [original()]);

  let release;
  const racing = fixture({ remove: () => new Promise((resolve) => { release = resolve; }) });
  racing.render({ items: [item] });
  racing.render({ draft: { ...empty(), input: '发送失败期间的新草稿' } });
  release(item); await flush();
  assert.equal(racing.applied[0].input, `发送失败期间的新草稿\n\n${original().input}`);
});

test('late queue recovery is persisted to its original Chat after navigation', async () => {
  let release;
  const item = queued();
  const f = fixture({ remove: () => new Promise((resolve) => { release = resolve; }) });
  f.render({ items: [item] });
  f.render({ chatId: 'other-chat', items: [], draft: { ...empty(), input: '另一个会话' } });
  release(item); await flush();
  assert.deepEqual(f.applied, []);
  assert.deepEqual(JSON.parse(f.storage.get('weacon:chat-composer-draft:v1:task:chat')), original());
  assert.deepEqual(f.notices, []);
});

test('a stale queue cancellation rejection keeps the composer unchanged', async () => {
  const f = fixture({ remove: async () => { throw new Error('消息状态已变化'); } });
  f.render({ items: [queued()] }); await flush();
  assert.deepEqual(f.applied, []);
  assert.match(f.notices[0], /消息状态已变化/);
});

test('readonly or unhydrated composers do not consume recovery entries', async () => {
  const f = fixture();
  f.render({ enabled: false, items: [queued()] }); await flush();
  assert.deepEqual(f.removed, []);
  assert.deepEqual(f.applied, []);
});

test('normal native history confirmation cleans cached direct submissions', async () => {
  const f = fixture();
  f.render().remember('request', original());
  f.render({ events: [{ stage: 'started', payload: { native: true, messageId: 'request' } }] });
  await flush();
  assert.equal(f.storage.has('weacon:claude-pending-input:task:chat'), false);
  assert.deepEqual(f.applied, []);
});

test('a pending failed direct input is retained when another direct submission starts', async () => {
  const f = fixture();
  f.render().remember('request', original());
  f.render({ events: [failure()], draft: { ...empty(), input: '新请求' } }).remember('next-request', { ...empty(), input: '新请求' });
  f.render({ draft: empty() }); await flush();
  assert.deepEqual(f.applied, [original()]);
  assert.equal(JSON.parse(f.storage.get('weacon:claude-pending-input:task:chat'))[0].id, 'next-request');
});

test('a lost cancellation response can recover through the cached item after reload', async () => {
  const storage = new Map();
  const item = { ...queued(), actionId: 'request' };
  const f = fixture({ storage, remove: async () => { throw new Error('network lost'); } });
  f.render({ items: [item], events: [failure()] }); await flush();
  assert.deepEqual(f.applied, []);
  let claimed;
  const reloaded = fixture({ storage, remove: async (_id, recovery) => { claimed = recovery; return recovery; } });
  reloaded.render({ events: [failure()] }); await flush();
  assert.deepEqual(claimed, item);
  assert.deepEqual(reloaded.applied, [original()]);
});

test('queue API enables auto-recovery only for the original web sender with usable resources', async () => {
  for (const overrides of [{}, { submittedBySsoId: 'other' }, { messageSource: 'cli' }, { origin: 'user-bot' },
    { inputNotDelivered: false }, { status: 'dispatch_unknown' }, { completed_at: '2026-11-30' }, { resourcesUnavailable: true }]) {
    const row = { action_id: 'action', message_id: 'message', chat_id: 'chat', owner_sso_id: 'owner', status: 'failed',
      completed_at: null, prompt_text: 'prompt', payload_json: { text: 'prompt', mentions: [], resourceIds: [],
        submittedBySsoId: 'owner', messageSource: 'web', origin: 'user', inputNotDelivered: true, ...overrides }, ...overrides };
    const route = load('app/api/tasks/chat/[chatId]/queue/route.ts', {
      'next/server': { NextResponse: { json: (body) => body } },
      'next/headers': { cookies: () => ({ get: () => ({ value: 'session' }) }) },
      '@/module/auth': { parseSession: () => ({ ssoId: 'owner' }) },
      '@/module/tasks/chat-request-identity': { chatRequestIdentity: (_request, read) => read() },
      '@/module/tasks/registry': { getChatForOperator: async () => ({ owner_sso_id: 'owner' }) },
      '@/module/tasks/chat-message-queue': { listChatMessageQueue: async () => [row] },
      '@/module/tasks/resources': { resolveReadyResources: async () => {
        if (overrides.resourcesUnavailable) throw new Error('missing');
        return [];
      } },
    }, {});
    const response = await route.GET(new Request('http://test/queue'), { params: { chatId: 'chat' } });
    assert.equal(response.items[0].restoreOnFailure, Object.keys(overrides).length === 0, JSON.stringify(overrides));
  }
});
