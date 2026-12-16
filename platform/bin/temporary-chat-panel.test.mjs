import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import ts from 'typescript';

// Run the actual panel's hooks and event handlers with deterministic HTTP responses.
function fixture({ snapshot, pending = null, ensureChatRequestId }) {
  const slots = [], effects = [], requests = [], clearedDrafts = [], clearedQueues = [], timers = new Set();
  const stored = new Map(pending ? [['weacon:temporary-chat-reset:main-1', JSON.stringify(pending)]] : []);
  let cursor = 0, tree, uuid = 0, post, get;
  const consumed = [];
  const onEnsureChatConsumed = id => {
    consumed.push(id);
    if (ensureChatRequestId === id) ensureChatRequestId = undefined;
  };
  const same = (a, b) => a && b && a.length === b.length && a.every((value, i) => Object.is(value, b[i]));
  const react = {
    useRef(initial) { const i = cursor++; slots[i] ??= { current: initial }; return slots[i]; },
    useState(initial) {
      const i = cursor++; slots[i] ??= { value: typeof initial === 'function' ? initial() : initial };
      return [slots[i].value, (value) => { slots[i].value = typeof value === 'function' ? value(slots[i].value) : value; }];
    },
    useCallback(fn, deps) {
      const i = cursor++;
      if (!slots[i] || !same(slots[i].deps, deps)) slots[i] = { deps, value: fn };
      return slots[i].value;
    },
    useEffect(fn, deps) {
      const i = cursor++;
      if (slots[i] && same(slots[i].deps, deps)) return;
      const previous = slots[i]; slots[i] = { deps, effect: fn };
      effects.push(() => { previous?.cleanup?.(); slots[i].cleanup = fn(); });
    },
  };
  const jsx = (type, props) => ({ type, props });
  const modules = {
    react, 'react/jsx-runtime': { jsx, jsxs: jsx },
    antd: { Alert: 'alert', Button: 'button', Empty: 'empty', Flex: 'flex', Select: 'select', Spin: 'spin', Typography: { Text: 'text' } },
    '@ant-design/icons': { PlusOutlined: 'plus', ReloadOutlined: 'reload' },
    '@/theme/ThemeProvider': { useTheme: () => ({ mode: 'light' }) },
    '@/theme/tokens': { getSemantic: () => ({}), space: { 2: 8, 3: 12, 5: 20 } },
    '../lib/basePath': { withBase: (value) => `/weacon${value}` },
    '../tasks-claude-chat-panel': { __esModule: true, default: 'claude-panel' },
    '../tasks-app-server-chat-panel': { __esModule: true, default: 'codex-panel' },
    '../tasks-chat-composer-state': { clearChatComposerDraft: (...value) => clearedDrafts.push(value) },
    './ChatMessageQueue': { clearLegacyChatMessageQueue: (value) => clearedQueues.push(value) },
  };
  const source = readFileSync(new URL('../app/components/TaskTemporaryChatPanel.tsx', import.meta.url), 'utf8');
  const code = ts.transpileModule(source, { compilerOptions: {
    module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true,
  } }).outputText;
  const exports = {};
  const response = (value, status = 200) => ({ status, ok: status < 400, json: async () => value });
  const fetch = async (url, options) => {
    requests.push({ url, ...options, body: options?.body ? JSON.parse(options.body) : undefined });
    return options?.method === 'POST' ? post(requests.at(-1), response) : get ? get(response) : response(snapshot);
  };
  const browserWindow = {
    sessionStorage: { getItem: (key) => stored.get(key) ?? null, setItem: (key, value) => stored.set(key, value), removeItem: (key) => stored.delete(key) },
    setInterval: (fn) => { timers.add(fn); return fn; }, clearInterval: (fn) => timers.delete(fn),
    addEventListener() {}, removeEventListener() {},
  };
  new Function('exports', 'require', 'window', 'fetch', 'crypto', code)(exports, (name) => modules[name] ?? {}, browserWindow, fetch,
    { randomUUID: () => `reset-${++uuid}` });
  const nodes = (node, type) => !node || typeof node !== 'object' ? [] : [
    ...(node.type === type ? [node] : []), ...[node.props?.children].flat(Infinity).flatMap((child) => nodes(child, type)),
  ];
  const render = () => { cursor = 0; tree = exports.TaskTemporaryChatPanel({ mainChatId: 'main-1', ensureChatRequestId, onEnsureChatConsumed }); while (effects.length) effects.shift()(); };
  return {
    requests, stored, clearedDrafts, clearedQueues, consumed,
    get panels() { return [...nodes(tree, 'claude-panel'), ...nodes(tree, 'codex-panel')]; },
    get pendingText() { return nodes(tree, 'empty').map((node) => node.props.description).join(''); },
    get errors() { return nodes(tree, 'alert').map((node) => node.props.message); },
    get newButton() { return nodes(tree, 'button').find((node) => node.props.children?.includes('对话') || node.props.children === '重试新建'); },
    get providerSelect() { return nodes(tree, 'select')[0]; },
    setPost(fn) { post = fn; },
    setGet(fn) { get = fn; },
    setSnapshot(value) { snapshot = value; },
    open(id = `open-${++uuid}`) { ensureChatRequestId = id; },
    unmount() { for (const slot of slots) slot?.cleanup?.(); },
    replayEffects() {
      for (const slot of slots) slot?.cleanup?.();
      for (const slot of slots) if (slot?.effect) slot.cleanup = slot.effect();
    },
    clickNew() {
      const button = nodes(tree, 'button').find((node) => node.props.children?.includes('对话') || node.props.children === '重试新建');
      assert.equal(button.props.disabled, false, 'the reset action must be enabled');
      button.props.onClick();
    },
    tick() { for (const timer of timers) timer(); },
    async settle() { for (let i = 0; i < 16; i++) { render(); await Promise.resolve(); } },
  };
}

const ready = (overrides = {}) => ({ ok: true, mainChat: { chatId: 'main-1', provider: 'claude-code' }, chat: { chat_id: 'old-chat', provider: 'claude-code', session_id: 'old-session' },
  generation: 2, state: 'ready', readOnly: false, supportedProviders: ['claude-code', 'codex'], task: { taskId: 'task-1', name: 'Task', repos: ['repo'], agentId: 'agent' }, ...overrides });

for (const provider of ['claude-code', 'codex', 'traex', 'pi', 'dsh']) {
  test(`${provider} uses the main Chat's physical Task for its composer and replacement cleanup`, async () => {
    const task = { taskId: 'physical-task-b', name: 'Task B', repos: ['repo-b'], agentId: 'agent-b' };
    const mainChat = { chatId: 'main-1', provider };
    const snapshot = ready({ task, mainChat, supportedProviders: [provider], chat: { chat_id: 'old-chat', provider } });
    const panel = fixture({ snapshot });
    await panel.settle();
    assert.equal(panel.panels[0].props.taskId, task.taskId, 'cwd and draft hooks must use the server-resolved Task');
    assert.deepEqual(panel.panels[0].props.repos, task.repos);
    panel.setPost(async (request, response) => {
      const next = { ...snapshot, generation: 3, resetRequestId: request.body.requestId, chat: { chat_id: 'new-chat', provider } };
      panel.setSnapshot(next);
      return response(next);
    });
    panel.clickNew();
    await panel.settle();
    assert.equal(panel.panels[0].props.taskId, task.taskId);
    assert.ok(panel.clearedDrafts.length > 0);
    assert.ok(panel.clearedDrafts.every(([taskId, chatId]) => taskId === task.taskId && chatId === 'old-chat'),
      'replacement must never clear drafts under the source tree Task');
  });
}

test('an uncertain reset retains its UUID, blocks the old composer and retries idempotently', async () => {
  const panel = fixture({ snapshot: ready() });
  panel.setPost(async () => { throw new TypeError('Failed to fetch'); });
  await panel.settle();
  assert.equal(panel.panels[0].props.chatId, 'old-chat');
  panel.clickNew();
  await panel.settle();
  assert.equal(panel.panels.length, 0, 'an uncertain POST must not reactivate the old queue');
  assert.match(panel.pendingText, /结果待确认/);
  const firstRequest = panel.requests.find((request) => request.method === 'POST');
  assert.match(firstRequest.url, /^\/weacon\/api\/tasks\/chat\/main-1\/temporary-chat$/);
  panel.setPost(async (request, response) => {
    const next = ready({ generation: 3, resetRequestId: request.body.requestId, chat: { chat_id: 'new-chat', provider: 'codex' } });
    panel.setSnapshot(next); return response(next);
  });
  panel.clickNew();
  await panel.settle();
  const attempts = panel.requests.filter((request) => request.method === 'POST');
  assert.deepEqual(attempts[1].body, attempts[0].body);
  assert.equal(panel.panels[0].props.chatId, 'new-chat');
  assert.equal(panel.panels[0].props.presentation, 'sidebar');
  assert.equal(panel.stored.size, 0);
  assert.ok(panel.clearedDrafts.some(([task, chat]) => task === 'task-1' && chat === 'old-chat'));
  assert.ok(panel.clearedQueues.includes('old-chat'));
});

test('refresh resumes an interrupted reset and recognizes another window completing it', async () => {
  const pending = { requestId: 'same-request', expectedGeneration: 2, provider: 'claude-code', previousChatId: 'old-chat' };
  const panel = fixture({ snapshot: ready({ state: 'resetting', resetRequestId: 'same-request', pendingProvider: 'claude-code' }), pending });
  await panel.settle();
  assert.equal(panel.panels.length, 0);
  panel.setSnapshot(ready({ generation: 3, resetRequestId: 'same-request', chat: { chat_id: 'new-chat', provider: 'claude-code' } }));
  panel.tick();
  await panel.settle();
  assert.equal(panel.panels[0].props.chatId, 'new-chat');
  assert.equal(panel.stored.size, 0);
  assert.equal(panel.requests.filter((request) => request.method === 'POST').length, 0, 'polling must not replay a reset');
});

test('a concurrent reset conflict refreshes the slot without replaying the old request', async () => {
  const panel = fixture({ snapshot: ready() });
  await panel.settle();
  panel.setPost(async (_, response) => {
    panel.setSnapshot(ready({ generation: 3, chat: { chat_id: 'other-window-chat', provider: 'codex' } }));
    return response({ ok: false, error: 'generation changed' }, 409);
  });
  panel.clickNew();
  await panel.settle();
  assert.equal(panel.panels[0].props.chatId, 'other-window-chat');
  assert.equal(panel.stored.size, 0);
  assert.equal(panel.requests.filter((request) => request.method === 'POST').length, 1);
});

test('an interrupted resetting slot can retry its original request instead of staying disabled', async () => {
  const panel = fixture({ snapshot: ready({ state: 'resetting', resetRequestId: 'interrupted-reset', pendingProvider: 'codex' }) });
  await panel.settle();
  panel.setPost(async (request, response) => {
    assert.equal(request.body.requestId, 'interrupted-reset');
    assert.equal(request.body.provider, undefined);
    const next = ready({ generation: 3, resetRequestId: request.body.requestId, chat: { chat_id: 'resumed-chat', provider: 'codex' } });
    panel.setSnapshot(next); return response(next);
  });
  panel.clickNew();
  await panel.settle();
  assert.equal(panel.panels[0].props.chatId, 'resumed-chat');
});

test('cleanup conflicts keep the logical request until a later retry succeeds', async () => {
  const panel = fixture({ snapshot: ready() });
  await panel.settle();
  panel.setPost(async (request, response) => {
    panel.setSnapshot(ready({ state: 'cleanup_failed', resetRequestId: request.body.requestId, pendingProvider: request.body.provider }));
    return response({ ok: false, error: 'stop not confirmed' }, 409);
  });
  panel.clickNew();
  await panel.settle();
  assert.equal(panel.panels.length, 0);
  const original = panel.requests.find((request) => request.method === 'POST').body;
  panel.setPost(async (request, response) => {
    assert.deepEqual(request.body, original);
    const next = ready({ generation: 3, resetRequestId: request.body.requestId, chat: { chat_id: 'recovered-chat', provider: 'claude-code' } });
    panel.setSnapshot(next); return response(next);
  });
  panel.clickNew();
  await panel.settle();
  assert.equal(panel.panels[0].props.chatId, 'recovered-chat');
});

test('a definite pre-reservation conflict restores the unchanged slot for a fresh attempt', async () => {
  const panel = fixture({ snapshot: ready() });
  await panel.settle();
  panel.setPost(async (_, response) => response({ ok: false, error: 'provider is no longer available' }, 409));
  panel.clickNew();
  await panel.settle();
  assert.equal(panel.panels[0].props.chatId, 'old-chat');
  assert.equal(panel.stored.size, 0);
  assert.deepEqual(panel.clearedDrafts, [], 'rejecting a new slot must preserve the original composer draft');
});

test('a parsed HTTP preflight failure clears pending only after GET proves no reservation', async () => {
  const panel = fixture({ snapshot: ready() });
  await panel.settle();
  panel.setPost(async (_, response) => response({ ok: false, error: 'Agent capability probe failed' }, 503));
  panel.clickNew();
  await panel.settle();
  assert.equal(panel.panels[0].props.chatId, 'old-chat');
  assert.equal(panel.stored.size, 0);
  assert.ok(panel.errors.includes('Agent capability probe failed'));
});

test('pending cleanup remains retryable after available providers disappear and reports the failure', async () => {
  const panel = fixture({ snapshot: ready({ state: 'cleanup_failed', supportedProviders: [], resetRequestId: 'pending-reset', pendingProvider: 'codex' }) });
  await panel.settle();
  panel.setPost(async (_, response) => response({ ok: false, error: 'Install Codex before retrying cleanup' }, 409));
  panel.clickNew();
  await panel.settle();
  assert.ok(panel.errors.includes('Install Codex before retrying cleanup'));
  assert.equal(panel.panels.length, 0);
  assert.equal(panel.stored.size, 1);
});

for (const provider of ['claude-code', 'codex']) {
  test(`${provider} becomes read-only when the workspace is archived or being deleted`, async () => {
    const chat = { chat_id: 'old-chat', provider };
    const panel = fixture({ snapshot: ready({ chat }) });
    await panel.settle();
    assert.equal(panel.panels[0].props.readOnly, false);
    panel.setSnapshot(ready({ chat, readOnly: true }));
    panel.tick();
    await panel.settle();
    assert.equal(panel.panels[0].props.readOnly, true);
    assert.equal(panel.providerSelect, undefined);
    assert.equal(panel.newButton.props.disabled, true);
    panel.newButton.props.onClick();
    await panel.settle();
    assert.equal(panel.requests.filter((request) => request.method === 'POST').length, 0);
  });
}

test('a read-only workspace never revives an uncertain reset composer', async () => {
  const pending = { requestId: 'uncertain-reset', expectedGeneration: 2, provider: 'claude-code', previousChatId: 'old-chat' };
  const panel = fixture({ snapshot: ready({ readOnly: true }), pending });
  await panel.settle();
  assert.equal(panel.panels.length, 0);
  assert.equal(panel.newButton.props.disabled, true);
  assert.equal(panel.providerSelect, undefined);
  assert.equal(panel.stored.size, 1);
});

test('the empty slot inherits the main provider without submitting an Agent choice', async () => {
  const panel = fixture({ snapshot: ready({ chat: null, mainChat: { chatId: 'main-1', provider: 'codex' } }) });
  await panel.settle();
  assert.equal(panel.providerSelect, undefined);
  panel.setPost(async (request, response) => {
    assert.deepEqual(Object.keys(request.body).sort(), ['expectedGeneration', 'requestId']);
    const next = ready({ generation: 3, mainChat: { chatId: 'main-1', provider: 'codex' }, chat: { chat_id: 'codex-temporary', provider: 'codex' } });
    panel.setSnapshot(next); return response(next);
  });
  panel.clickNew();
  await panel.settle();
  assert.equal(panel.panels[0].props.chatId, 'codex-temporary');
});

for (const [provider, providerName] of [['codex', 'Codex'], ['traex', 'TraeX'], ['pi', 'Pi'], ['dsh', 'DeepSeek Harness']]) {
  test(`${provider} renders the matching app-server provider`, async () => {
    const panel = fixture({ snapshot: ready({ mainChat: { chatId: 'main-1', provider }, chat: { chat_id: 'temporary', provider } }) });
    await panel.settle();
    assert.equal(panel.panels[0].props.providerName, providerName);
  });
}

test('an unsupported main provider disables creation instead of falling back', async () => {
  const panel = fixture({ snapshot: ready({ chat: null, mainChat: { chatId: 'main-1', provider: 'dsh' } }) });
  await panel.settle();
  assert.equal(panel.newButton.props.disabled, true);
  assert.equal(panel.providerSelect, undefined);
});

function createOnPost(panel) {
  panel.setPost(async (request, response) => {
    const next = ready({ generation: request.body.expectedGeneration + 1, resetRequestId: request.body.requestId,
      chat: { chat_id: 'auto-created', provider: 'claude-code' } });
    panel.setSnapshot(next);
    return response(next);
  });
}

test('the header shortcut creates an empty slot once and reopens the existing conversation', async () => {
  const panel = fixture({ snapshot: ready({ chat: null }), ensureChatRequestId: 'first-open' });
  createOnPost(panel);
  await panel.settle();
  assert.equal(panel.panels[0].props.chatId, 'auto-created');
  assert.equal(panel.requests.filter(request => request.method === 'POST').length, 1);
  assert.deepEqual(panel.consumed, ['first-open']);
  panel.open('second-open');
  await panel.settle();
  assert.equal(panel.panels[0].props.chatId, 'auto-created');
  assert.equal(panel.requests.filter(request => request.method === 'POST').length, 1);
  assert.deepEqual(panel.consumed, ['first-open', 'second-open']);
});

test('the shortcut refreshes before deciding to create, preserving another window\'s chat', async () => {
  const panel = fixture({ snapshot: ready({ chat: null }) });
  await panel.settle();
  panel.setSnapshot(ready({ generation: 3, chat: { chat_id: 'other-window', provider: 'codex' } }));
  panel.open();
  await panel.settle();
  assert.equal(panel.requests.filter(request => request.method === 'POST').length, 0);
  assert.equal(panel.panels[0].props.chatId, 'other-window');
});

for (const [name, snapshot, pending] of [
  ['existing', ready()],
  ['read-only', ready({ chat: null, readOnly: true })],
  ['unsupported', ready({ chat: null, supportedProviders: [] })],
  ['resetting', ready({ chat: null, state: 'resetting', resetRequestId: 'in-progress' })],
  ['cleanup failed', ready({ chat: null, state: 'cleanup_failed', resetRequestId: 'failed' })],
  ['uncertain request', ready({ chat: null }), { requestId: 'unknown-result', expectedGeneration: 2 }],
]) {
  test(`the shortcut never resets an ${name} slot automatically`, async () => {
    const panel = fixture({ snapshot, pending, ensureChatRequestId: 'open' });
    await panel.settle();
    assert.equal(panel.requests.filter(request => request.method === 'POST').length, 0);
    assert.deepEqual(panel.consumed, ['open']);
  });
}

test('a failed automatic create does not retry on polling; manual retry retains its UUID', async () => {
  const panel = fixture({ snapshot: ready({ chat: null }), ensureChatRequestId: 'open' });
  panel.setPost(async () => { throw new TypeError('Network disconnected'); });
  await panel.settle();
  panel.tick(); await panel.settle();
  assert.equal(panel.requests.filter(request => request.method === 'POST').length, 1);
  assert.ok(panel.errors.includes('Network disconnected'));
  const original = panel.requests.find(request => request.method === 'POST').body;
  createOnPost(panel);
  panel.clickNew(); await panel.settle();
  assert.deepEqual(panel.requests.filter(request => request.method === 'POST')[1].body, original);
});

test('a failed latest read never creates from stale state or replays on the next poll', async () => {
  const panel = fixture({ snapshot: ready({ chat: null }) });
  await panel.settle();
  panel.setGet(async () => { throw new TypeError('Read failed'); });
  panel.open(); await panel.settle();
  assert.ok(panel.errors.includes('Read failed'));
  panel.setGet(undefined); panel.tick(); await panel.settle();
  assert.equal(panel.requests.filter(request => request.method === 'POST').length, 0);
});

test('an unmounted old main chat cannot create when its deferred read completes', async () => {
  const panel = fixture({ snapshot: ready({ chat: null }), ensureChatRequestId: 'open' });
  let release;
  panel.setGet(response => new Promise(resolve => { release = () => resolve(response(ready({ chat: null }))); }));
  await panel.settle();
  panel.unmount(); release();
  for (let i = 0; i < 16; i++) await Promise.resolve();
  assert.equal(panel.requests.filter(request => request.method === 'POST').length, 0);
  assert.deepEqual(panel.consumed, []);
});

test('Strict Mode effect replay still creates once using the new mounted read', async () => {
  const panel = fixture({ snapshot: ready({ chat: null }), ensureChatRequestId: 'open' });
  const releases = [];
  panel.setGet(response => new Promise(resolve => releases.push(() => resolve(response(ready({ chat: null }))))));
  createOnPost(panel);
  await panel.settle();
  panel.replayEffects();
  assert.equal(releases.length, 2);
  panel.setGet(undefined);
  for (const release of releases) release();
  await panel.settle();
  assert.equal(panel.requests.filter(request => request.method === 'POST').length, 1);
  assert.equal(panel.panels[0].props.chatId, 'auto-created');
});

test('rapid shortcut clicks coalesce the read and create only once for the latest request', async () => {
  const panel = fixture({ snapshot: ready({ chat: null }), ensureChatRequestId: 'first' });
  let release;
  panel.setGet(response => new Promise(resolve => { release = () => resolve(response(ready({ chat: null }))); }));
  createOnPost(panel);
  await panel.settle();
  panel.open('latest'); await panel.settle();
  assert.equal(panel.requests.length, 1);
  panel.setGet(undefined); release(); await panel.settle();
  assert.equal(panel.requests.filter(request => request.method === 'POST').length, 1);
  assert.deepEqual(panel.consumed, ['latest']);
});

test('a concurrent creator winning the reservation is preserved without automatically retrying', async () => {
  const panel = fixture({ snapshot: ready({ chat: null }), ensureChatRequestId: 'open' });
  panel.setPost(async (_, response) => {
    panel.setSnapshot(ready({ generation: 3, chat: { chat_id: 'winner', provider: 'codex' } }));
    return response({ ok: false, error: 'generation changed' }, 409);
  });
  await panel.settle();
  assert.equal(panel.panels[0].props.chatId, 'winner');
  assert.equal(panel.requests.filter(request => request.method === 'POST').length, 1);
});

test('a manual reset invalidates an in-flight read without blocking subsequent refreshes', async () => {
  const panel = fixture({ snapshot: ready() });
  await panel.settle();
  let release;
  panel.setGet(response => new Promise(resolve => { release = () => resolve(response(ready())); }));
  panel.tick(); await panel.settle();
  panel.setGet(undefined); createOnPost(panel);
  panel.clickNew(); await panel.settle();
  release(); await panel.settle();
  panel.setSnapshot(ready({ generation: 4, chat: { chat_id: 'later-chat', provider: 'codex' } }));
  panel.tick(); await panel.settle();
  assert.equal(panel.panels[0].props.chatId, 'later-chat');
});
