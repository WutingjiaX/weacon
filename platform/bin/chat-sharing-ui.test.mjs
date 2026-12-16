import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import ts from 'typescript';

const eventName = 'weacon:chat-sharing-changed';
const source = (file) => readFileSync(new URL(`../app/${file}`, import.meta.url), 'utf8');

// Exercise the real hooks/handlers, with deferred HTTP and a small React host.
function fixture(file, exportName, initialProps) {
  const slots = [], pendingEffects = [], calls = [], changed = [], errors = [], copied = [];
  const events = new EventTarget(), timers = new Map(), timeouts = new Map();
  let timerId = 0;
  let cursor = 0, output, props = initialProps;
  let now = Date.now();
  const equal = (a, b) => a && b && a.length === b.length && a.every((value, index) => Object.is(value, b[index]));
  const react = {
    useState(initial) {
      const at = cursor++;
      slots[at] ??= { value: initial };
      return [slots[at].value, (next) => { slots[at].value = typeof next === 'function' ? next(slots[at].value) : next; }];
    },
    useRef(initial) { const at = cursor++; return slots[at] ??= { current: initial }; },
    useCallback(fn, deps) {
      const at = cursor++;
      if (!slots[at] || !equal(slots[at].deps, deps)) slots[at] = { value: fn, deps };
      return slots[at].value;
    },
    useEffect(fn, deps) {
      const at = cursor++;
      if (slots[at] && equal(slots[at].deps, deps)) return;
      const previous = slots[at];
      slots[at] = { deps };
      pendingEffects.push(() => { previous?.cleanup?.(); slots[at].cleanup = fn(); });
    },
  };
  const jsx = (type, props) => ({ type, props });
  const antd = Object.fromEntries(['Alert', 'Button', 'Flex', 'Spin', 'Switch'].map((type) => [type, type]));
  antd.Typography = { Text: 'Text' };
  antd.App = { useApp: () => ({ message: { success() {}, error: (value) => errors.push(value) } }) };
  const window = {
    addEventListener: events.addEventListener.bind(events), removeEventListener: events.removeEventListener.bind(events),
    setInterval: (fn, ms) => { const id = ++timerId; timers.set(id, { fn, ms }); return id; },
    setTimeout: (fn, ms) => { const id = ++timerId; timeouts.set(id, { fn, due: now + ms }); return id; },
    clearTimeout: (id) => timeouts.delete(id),
    clearInterval: (id) => timers.delete(id), location: { origin: 'https://weacon.example' },
  };
  const fetch = (url, options = {}) => new Promise((resolve, reject) => calls.push({ url, options, resolve, reject }));
  const runStateExports = {};
  const runStateCode = ts.transpileModule(source('tasks-chat-run-state.ts'), { compilerOptions: {
    module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022,
  } }).outputText;
  new Function('exports', 'Date', runStateCode)(runStateExports, class extends Date { static now() { return now; } });
  const imports = {
    '../tasks-chat-run-state': runStateExports,
    react, antd, '@ant-design/icons': { CopyOutlined: 'CopyOutlined' },
    'react/jsx-runtime': { jsx, jsxs: jsx },
    '../lib/basePath': { withBase: (path) => `/weacon${path}` }, './basePath': { withBase: (path) => `/weacon${path}` },
    '../lib/chatSharingEvents': { CHAT_SHARING_CHANGED_EVENT: eventName }, './chatSharingEvents': { CHAT_SHARING_CHANGED_EVENT: eventName },
    '../tasks-navigation': { taskChatHref: (taskId, chatId) => `/tasks?task=${taskId}&chat=${chatId}` },
    '@/theme/tokens': { space: { 3: 12, 4: 16, 5: 20 } },
  };
  const exports = {};
  const code = ts.transpileModule(source(file), { compilerOptions: {
    module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX,
  } }).outputText;
  new Function('require', 'exports', 'fetch', 'window', 'navigator', code)(
    (id) => { assert.ok(imports[id], `Unexpected import ${id}`); return imports[id]; }, exports, fetch, window,
    { clipboard: { writeText: async (text) => { copied.push(text); } } },
  );
  const render = (next = props) => {
    props = next; cursor = 0;
    output = exports[exportName](props);
    while (pendingEffects.length) pendingEffects.shift()();
    return output;
  };
  const flush = async () => { for (let index = 0; index < 8; index++) await Promise.resolve(); return render(); };
  const find = (type, node = output) => {
    if (!node || typeof node !== 'object') return null;
    if (node.type === type) return node;
    return [node.props?.children].flat(5).filter((child) => child != null).map((child) => find(type, child)).find(Boolean) ?? null;
  };
  const answer = (index, body, status = 200) => calls[index].resolve({ ok: status < 400, json: async () => body });
  const sharingChanged = (chatId) => events.dispatchEvent(new CustomEvent(eventName, { detail: { chatId } }));
  render();
  return { render, flush, find, answer, calls, changed, errors, copied, sharingChanged, timers, timeouts,
    runtime: runStateExports,
    advance(ms) {
      now += ms;
      for (const [id, timeout] of [...timeouts]) if (timeout.due <= now) { timeouts.delete(id); timeout.fn(); }
    },
    get output() { return output; },
    unmount() { for (const slot of slots) slot?.cleanup?.(); },
  };
}

function sharing(initial = {}) {
  const changed = [];
  const props = { taskId: 'task', chatId: 'a', onChanged: (...args) => changed.push(args), ...initial };
  const view = fixture('components/ChatSharing.tsx', 'ChatSharing', props);
  return { ...view, changed, props };
}

test('only an owner may toggle; readonly handler does not dispatch PATCH', async () => {
  const view = sharing();
  view.answer(0, { ok: true, canManage: false, allowSharedContinue: true });
  await view.flush();
  const toggle = view.find('Switch');
  assert.equal(toggle.props.disabled, true);
  assert.equal(toggle.props.checked, true);
  toggle.props.onChange(false);
  await view.flush();
  assert.equal(view.calls.length, 1);
});

test('owner updates the selected Chat and reports the server response', async () => {
  const view = sharing();
  view.answer(0, { ok: true, canManage: true, allowSharedContinue: false });
  await view.flush();
  view.find('Switch').props.onChange(true);
  assert.equal(view.calls[1].options.method, 'PATCH');
  assert.equal(view.calls[1].url, '/weacon/api/tasks/chat/a/sharing');
  assert.deepEqual(JSON.parse(view.calls[1].options.body), { allowSharedContinue: true });
  view.answer(1, { ok: true, canManage: true, allowSharedContinue: true });
  await view.flush();
  assert.equal(view.find('Switch').props.checked, true);
  assert.deepEqual(view.changed, [['a', true]]);
});

test('switching Chat aborts its GET and ignores a late save for the previous Chat', async () => {
  const view = sharing();
  view.answer(0, { ok: true, canManage: true, allowSharedContinue: false });
  await view.flush();
  view.find('Switch').props.onChange(true);
  view.render({ ...view.props, chatId: 'b' });
  assert.equal(view.calls[0].options.signal.aborted, true);
  assert.equal(view.calls[2].url, '/weacon/api/tasks/chat/b/sharing');
  view.answer(2, { ok: true, canManage: false, allowSharedContinue: false });
  view.answer(1, { ok: true, canManage: true, allowSharedContinue: true });
  await view.flush();
  assert.equal(view.find('Switch').props.checked, false);
  assert.equal(view.find('Switch').props.disabled, true);
  assert.deepEqual(view.changed, []);
});

test('SSE change refreshes the visible sharing switch only for the selected Chat', async () => {
  const view = sharing();
  view.answer(0, { ok: true, canManage: false, allowSharedContinue: false });
  await view.flush();
  view.sharingChanged('other'); await view.flush();
  assert.equal(view.calls.length, 1);
  view.sharingChanged('a'); await view.flush();
  assert.equal(view.calls.length, 2);
  view.answer(1, { ok: true, canManage: false, allowSharedContinue: true });
  await view.flush();
  assert.equal(view.find('Switch').props.checked, true);
});

test('copy uses the selected Chat canonical deep link and platform base path', async () => {
  const view = sharing();
  view.answer(0, { ok: true, canManage: true, allowSharedContinue: false });
  await view.flush();
  view.find('Button').props.onClick();
  await view.flush();
  assert.deepEqual(view.copied, ['https://weacon.example/weacon/tasks?task=task&chat=a']);
});

const contextBody = (chatId, enabled, runState = 'idle') => ({ ok: true, chat: { chat_id: chatId, task_id: 'task', allow_shared_continue: enabled, running: runState === 'running', run_state: runState }, task: { task_id: 'task' }, readOnly: !enabled });
const context = () => fixture('lib/useChatLinkContext.ts', 'useChatLinkContext', { taskId: 'task', chatId: 'a' });

test('related Chat metadata retains the actual source Task and its archival permissions', async () => {
  for (const archived_at of [null, '2026-11-16']) {
    const view = context();
    const body = contextBody('a', true);
    body.chat.task_id = 'other-task';
    body.task = { task_id: 'other-task', archived_at };
    body.readOnly = Boolean(archived_at);
    view.answer(0, body); await view.flush();
    assert.equal(view.output[0].task.task_id, 'other-task');
    assert.equal(view.output[0].readOnly, Boolean(archived_at));
    view.unmount();
  }
});

test('mismatched Chat or source Task metadata cannot replace the selected Chat context', async () => {
  for (const mismatch of ['chat', 'task']) {
    const view = context();
    const body = contextBody('a', true);
    if (mismatch === 'chat') body.chat.chat_id = 'b';
    else body.task.task_id = 'other-task';
    view.answer(0, body); await view.flush();
    assert.equal(view.output[0], null);
    view.unmount();
  }
});

test('SSE refresh invalidates an older GET so it cannot restore revoked access', async () => {
  const view = context();
  view.sharingChanged('a');
  assert.equal(view.calls[0].options.signal.aborted, true);
  view.answer(1, contextBody('a', false));
  await view.flush();
  assert.equal(view.output[0].readOnly, true);
  view.answer(0, contextBody('a', true));
  await view.flush();
  assert.equal(view.output[0].readOnly, true);
  view.unmount();
});

test('readonly observers discover sharing enabled by polling, then disable immediately on SSE refresh', async () => {
  const view = context();
  view.answer(0, contextBody('a', false)); await view.flush();
  assert.equal(view.output[0].readOnly, true);
  const [timer] = view.timers.values();
  assert.equal(timer.ms, 5000);
  timer.fn();
  view.answer(1, contextBody('a', true)); await view.flush();
  assert.equal(view.output[0].readOnly, false);
  view.sharingChanged('a');
  view.answer(2, contextBody('a', false)); await view.flush();
  assert.equal(view.output[0].readOnly, true);
  view.unmount();
});

test('sharing access refresh preserves the current live run state', async () => {
  const view = context();
  view.answer(0, contextBody('a', true)); await view.flush();
  view.output[2]('a', true);
  await view.flush();
  view.sharingChanged('a');
  view.answer(1, contextBody('a', false)); await view.flush();
  assert.equal(view.output[0].readOnly, true);
  assert.equal(view.output[0].chat.running, true);
  assert.equal(view.output[0].chat.run_state, 'running');
  view.unmount();
});

test('polling coalesces a slow in-flight GET and switching Chat prevents stale commits', async () => {
  const view = context();
  const [timer] = view.timers.values();
  timer.fn(); timer.fn();
  assert.equal(view.calls.length, 1);
  view.render({ taskId: 'task', chatId: 'b' });
  assert.equal(view.calls[0].options.signal.aborted, true);
  view.answer(1, contextBody('b', false)); await view.flush();
  view.answer(0, contextBody('a', true)); await view.flush();
  assert.equal(view.output[0].chat.chat_id, 'b');
  assert.equal(view.output[0].readOnly, true);
  view.unmount();
  assert.equal(view.timers.size, 0);
});

test('sharing tab persists and legacy panel preferences remain compatible', () => {
  const exports = {}, storage = new Map();
  const code = ts.transpileModule(source('lib/rightPanelPreferences.ts'), { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText;
  new Function('exports', 'window', code)(exports, { localStorage: { getItem: (key) => storage.get(key), setItem: (key, value) => storage.set(key, value) } });
  exports.persistRightPanelTab('sharing');
  assert.equal(exports.readRightPanelTab(), 'sharing');
  exports.persistRightPanelTab('hooks');
  assert.equal(exports.readRightPanelTab(), 'script');
  assert.match(source('components/TaskRightPanel.tsx'), /chatId \? \[\{ key: 'sharing', label: '分享' \}\]/);
});

test('tasks use canonical Chat access before cached sharing flags and keep Shell permission separate', () => {
  const tasks = source('tasks-view.tsx');
  assert.match(tasks, /activeChatLinkAccess\s*\? activeChatLinkAccess\.readOnly/);
  assert.match(tasks, /activeChatAllowsSharedContinue = activeChatLinkAccess\s*\? activeChatLinkAccess\.chat\.allow_shared_continue === true\s*:/);
  assert.match(tasks, /<TaskRightPanel[\s\S]*?readOnly=\{!managesActiveTask\}/);
  for (const file of ['tasks-claude-chat-panel.tsx', 'tasks-app-server-chat-panel.tsx']) {
    assert.match(source(file), /raw\.stage === 'sharing-changed'[\s\S]*?notifyChatSharingChanged\(chatId\)/);
  }
});


test('a fresh shared deep link starts from the running or stale Agent lease snapshot', async () => {
  for (const runState of ['running', 'stale']) {
    const view = context();
    view.answer(0, contextBody('a', true, runState)); await view.flush();
    assert.equal(view.output[0].chat.run_state, runState);
    assert.equal(view.output[0].chat.running, runState === 'running');
    view.unmount();
  }
});

test('metadata polling discovers missed started and terminal events', async () => {
  const view = context();
  view.answer(0, contextBody('a', true)); await view.flush();
  const [timer] = view.timers.values();
  timer.fn(); view.answer(1, contextBody('a', true, 'running')); await view.flush();
  assert.equal(view.output[0].chat.run_state, 'running');
  timer.fn(); view.answer(2, contextBody('a', true, 'idle')); await view.flush();
  assert.equal(view.output[0].chat.run_state, 'idle');
  view.unmount();
});

test('HTTP already in flight cannot roll back a newer live started or terminal event', async () => {
  for (const running of [true, false]) {
    const view = context();
    view.output[2]('a', running); await view.flush();
    view.answer(0, contextBody('a', true, running ? 'idle' : 'running')); await view.flush();
    assert.equal(view.output[0].chat.running, running);
    assert.equal(view.output[0].chat.run_state, running ? 'running' : 'idle');
    view.unmount();
  }
});

test('Agent heartbeat lag preserves live state but a lost terminal eventually reconciles', async () => {
  const view = context();
  view.answer(0, contextBody('a', true, 'idle')); await view.flush();
  view.output[2]('a', true); await view.flush();
  const [timer] = view.timers.values();
  timer.fn(); view.answer(1, contextBody('a', true, 'idle')); await view.flush();
  assert.equal(view.output[0].chat.run_state, 'running');
  view.advance(16_000);
  timer.fn(); view.answer(2, contextBody('a', true, 'idle')); await view.flush();
  assert.equal(view.output[0].chat.run_state, 'idle');
  view.unmount();
});

test('a confirming heartbeat ends the grace so the next missed terminal is restored promptly', async () => {
  const view = context();
  view.answer(0, contextBody('a', true)); await view.flush();
  view.output[2]('a', true); await view.flush();
  const [timer] = view.timers.values();
  timer.fn(); view.answer(1, contextBody('a', true, 'running')); await view.flush();
  timer.fn(); view.answer(2, contextBody('a', true, 'idle')); await view.flush();
  assert.equal(view.output[0].chat.run_state, 'idle');
  view.unmount();
});


test('a hung metadata GET expires and a newer owned tree can end a cached running state', async () => {
  const view = context();
  view.answer(0, contextBody('a', false, 'running')); await view.flush();
  const [timer] = view.timers.values();
  timer.fn(); // The metadata GET is left unresolved, even after its abort.
  const tree = { chat_id: 'a', running: false, run_state: 'idle', runtimeObservedOrder: view.runtime.nextChatRuntimeObservation() };
  assert.equal(view.runtime.selectChatRuntime(view.output[0].chat, tree).run_state, 'idle');
  assert.equal(view.output[0].readOnly, true);
  view.advance(10_001); await view.flush();
  assert.equal(view.calls[1].options.signal.aborted, true);
  timer.fn();
  assert.equal(view.calls.length, 3, 'timeout releases the refresh lock even if fetch ignores abort');
  view.answer(2, contextBody('a', false, 'idle')); await view.flush();
  view.answer(1, contextBody('a', true, 'running')); await view.flush();
  assert.equal(view.output[0].chat.run_state, 'idle', 'a timed-out response cannot revive the old runtime');
  assert.equal(view.output[0].readOnly, true, 'a timed-out response cannot reopen revoked access');
  view.unmount();
  assert.equal(view.timeouts.size, 0);
});

test('failed canonical polling cannot suppress newer Task-tree observations or override access', async () => {
  const view = context();
  view.answer(0, contextBody('a', false, 'running')); await view.flush();
  const [timer] = view.timers.values();
  for (let index = 1; index <= 3; index++) {
    timer.fn(); view.calls[index].reject(new Error('metadata unavailable')); await view.flush();
  }
  const tree = { chat_id: 'a', running: false, run_state: 'idle', runtimeObservedOrder: view.runtime.nextChatRuntimeObservation() };
  assert.equal(view.runtime.selectChatRuntime(view.output[0].chat, tree), tree);
  assert.equal(view.output[0].readOnly, true);
  view.unmount();
});

test('source order prefers a fresh external snapshot over an older tree, even when the tree completes later', async () => {
  const view = context();
  const olderTree = { chat_id: 'a', running: false, run_state: 'idle', runtimeObservedOrder: 0 };
  view.answer(0, contextBody('a', true, 'running')); await view.flush();
  assert.equal(view.runtime.selectChatRuntime(view.output[0].chat, olderTree).run_state, 'running');
  view.output[2]('a', false); await view.flush();
  assert.equal(view.runtime.selectChatRuntime(view.output[0].chat, { ...olderTree, run_state: 'running' }).run_state, 'idle');
  view.unmount();
});

test('changing Chat and unmounting aborts its GET and removes every deadline', async () => {
  const view = context();
  assert.equal(view.timeouts.size, 1);
  view.render({ taskId: 'task', chatId: 'b' });
  assert.equal(view.calls[0].options.signal.aborted, true);
  assert.equal(view.timeouts.size, 1, 'only the new Chat deadline remains');
  view.advance(10_001); await view.flush();
  const [timer] = view.timers.values(); timer.fn();
  assert.equal(view.calls.length, 3);
  assert.match(view.calls[2].url, /\/b$/);
  view.unmount();
  assert.equal(view.timeouts.size, 0);
  assert.equal(view.timers.size, 0);
  assert.equal(view.calls[2].options.signal.aborted, true);
  view.answer(0, contextBody('a', true, 'running')); await view.flush();
  assert.notEqual(view.output[0]?.chat.chat_id, 'a');
});


test('a legacy metadata response without runtime fields cannot shadow a real tree snapshot', async () => {
  const view = context();
  const body = contextBody('a', false);
  delete body.chat.running; delete body.chat.run_state;
  view.answer(0, body); await view.flush();
  assert.equal(view.output[0].chat.runtimeObservedOrder, 0);
  const tree = { chat_id: 'a', running: true, run_state: 'running' };
  assert.equal(view.runtime.selectChatRuntime(view.output[0].chat, tree), tree);
  assert.equal(view.output[0].readOnly, true);
  view.unmount();
});

test('a superseded GET finalizer cannot clear the newer request deadline', async () => {
  const view = context();
  view.sharingChanged('a');
  assert.equal(view.calls[0].options.signal.aborted, true);
  assert.equal(view.timeouts.size, 1);
  view.answer(0, contextBody('a', true, 'running')); await view.flush();
  assert.equal(view.timeouts.size, 1, 'the active GET still owns its own deadline');
  assert.equal(view.calls[1].options.signal.aborted, false);
  view.advance(10_001); await view.flush();
  assert.equal(view.calls[1].options.signal.aborted, true);
  const [timer] = view.timers.values(); timer.fn();
  assert.equal(view.calls.length, 3);
  view.answer(2, contextBody('a', false, 'idle')); await view.flush();
  assert.equal(view.output[0].readOnly, true);
  view.unmount();
});
