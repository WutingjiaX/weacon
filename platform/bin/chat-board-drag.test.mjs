import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import ts from 'typescript';

function load(path, modules = {}, globals = {}) {
  const exports = {};
  const source = fs.readFileSync(new URL('../' + path, import.meta.url), 'utf8');
  new Function('exports', 'require', ...Object.keys(globals), ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText)(exports, (name) => modules[name] ?? {}, ...Object.values(globals));
  return exports;
}
const statuses = load('module/tasks/chat-status.ts');
const event = () => ({ prevented: 0, stopped: 0, preventDefault() { this.prevented++; }, stopPropagation() { this.stopped++; },
  dataTransfer: { setData() {}, effectAllowed: '', dropEffect: '' } });
function fixture(fetchImpl = async () => ({ ok: true, json: async () => ({ ok: true, chatId: 'chat', status: 'blocked' }) })) {
  const slots = [], effects = [], timers = new Map(), calls = [], errors = [], updated = [];
  let index = 0, refreshed = 0;
  const hooks = {
    useState(initial) { const i = index++; slots[i] ??= { value: initial }; return [slots[i].value, (next) => {
      slots[i].value = typeof next === 'function' ? next(slots[i].value) : next;
    }]; },
    useRef(initial) { const i = index++; slots[i] ??= { current: initial }; return slots[i]; },
    useEffect(fn) { const i = index++; if (!slots[i]) { slots[i] = {}; effects.push(() => { slots[i].cleanup = fn(); }); } },
  };
  const props = { items: [{ chat: { chat_id: 'chat', status: 'in_progress' }, task: { task_id: 'task' } }], readOnly: false,
    onStatusChanged: (...args) => updated.push(args), onRefresh: () => refreshed++ };
  let timerId = 0;
  const useDrag = load('app/lib/useChatBoardDrag.ts', {
    react: hooks, antd: { App: { useApp: () => ({ message: { error: (value) => errors.push(value) } }) } },
    '@/module/tasks/chat-status': statuses, './basePath': { withBase: (path) => '/weacon' + path },
  }, { fetch: async (...args) => { calls.push(args); return fetchImpl(...args); },
    setTimeout: (fn) => { timers.set(++timerId, fn); return timerId; }, clearTimeout: (id) => timers.delete(id) }).useChatBoardDrag;
  return { props, calls, errors, updated, refreshed: () => refreshed,
    render() { index = 0; const drag = useDrag(props); effects.splice(0).forEach((fn) => fn()); return drag; },
    flushTimers() { const pending = [...timers.values()]; timers.clear(); pending.forEach((fn) => fn()); },
    unmount() { slots.forEach((slot) => slot.cleanup?.()); } };
}

test('a drop writes only business status through the existing endpoint and waits for acknowledgement', async () => {
  let accept;
  const f = fixture(() => new Promise((resolve) => { accept = resolve; }));
  let drag = f.render();
  drag.start(event(), f.props.items[0]);
  drag.over(event(), 'blocked');
  assert.equal(f.render().dropStatus, 'blocked');
  const dropped = event();
  const pending = drag.drop(dropped, 'blocked');
  drag = f.render();
  assert.equal(drag.pendingId, 'chat');
  assert.equal(drag.canDrag(f.props.items[0]), false);
  assert.equal(f.updated.length, 0, 'the source card stays put while the request is pending');
  assert.deepEqual(f.calls.map(([url, init]) => [url, init.method, JSON.parse(init.body)]), [['/weacon/api/tasks/chat/chat', 'PATCH', { status: 'blocked' }]]);
  assert.equal(dropped.prevented, 1); assert.equal(dropped.stopped, 1);
  await drag.drop(event(), 'done');
  assert.equal(f.calls.length, 1, 'a pending drop cannot dispatch another update');
  accept({ ok: true, json: async () => ({ ok: true, chatId: 'chat', status: 'blocked' }) });
  await pending;
  assert.deepEqual(f.updated, [['chat', 'blocked']]);
  assert.equal(f.refreshed(), 1); assert.equal(f.render().pendingId, null);
});

test('same-column, external and unset drops do not write; legacy cards can acquire a valid status', async () => {
  const f = fixture(); let drag = f.render();
  await drag.drop(event(), 'done'); // No drag from this board, even if native data could be forged.
  drag.start(event(), f.props.items[0]);
  await drag.drop(event(), 'in_progress');
  await drag.drop(event(), 'unset');
  assert.equal(f.calls.length, 0);
  f.props.items[0].chat.status = null;
  drag = f.render(); drag.start(event(), f.props.items[0]);
  await drag.drop(event(), 'blocked');
  assert.deepEqual(f.updated, [['chat', 'blocked']]);
});

test('read-only boards cannot start or accept drags, including permission changes during a drag', async () => {
  const f = fixture(); f.props.readOnly = true;
  let drag = f.render(); const start = event();
  drag.start(start, f.props.items[0]);
  assert.equal(start.prevented, 1);
  await drag.drop(event(), 'blocked');
  f.props.readOnly = false; drag = f.render(); drag.start(event(), f.props.items[0]);
  f.props.readOnly = true; drag = f.render(); await drag.drop(event(), 'blocked');
  assert.equal(f.calls.length, 0);
});

test('permission errors, network failures and malformed confirmations leave local state unchanged and refresh', async () => {
  for (const result of [async () => ({ ok: false, json: async () => ({ ok: false, error: '无权修改状态' }) }),
    async () => { throw new Error('网络中断'); }, async () => ({ ok: true, json: async () => ({ ok: true, chatId: 'another', status: 'blocked' }) })]) {
    const f = fixture(result); const drag = f.render();
    drag.start(event(), f.props.items[0]); await drag.drop(event(), 'blocked');
    assert.deepEqual(f.updated, []); assert.equal(f.props.items[0].chat.status, 'in_progress');
    assert.equal(f.errors.length, 1); assert.equal(f.refreshed(), 1);
    assert.equal(f.render().canDrag(f.props.items[0]), true);
  }
});

test('drag completion does not click through, and unmounted boards ignore late responses', async () => {
  let accept;
  const f = fixture(() => new Promise((resolve) => { accept = resolve; }));
  const drag = f.render(); drag.start(event(), f.props.items[0]);
  assert.equal(drag.allowClick(), false);
  const pending = drag.drop(event(), 'blocked');
  assert.equal(drag.allowClick(), false);
  f.flushTimers(); assert.equal(drag.allowClick(), true);
  f.unmount(); accept({ ok: true, json: async () => ({ ok: true, chatId: 'chat', status: 'blocked' }) }); await pending;
  assert.deepEqual(f.updated, []); assert.equal(f.refreshed(), 0);
});

test('late Task-list responses cannot overwrite a status refreshed after a drop', async () => {
  const source = fs.readFileSync(new URL('../app/tasks-view.tsx', import.meta.url), 'utf8');
  const file = ts.createSourceFile('view.tsx', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  let initializer;
  function visit(node) {
    if (ts.isVariableDeclaration(node) && node.name.getText(file) === 'refreshChats') initializer = node.initializer.arguments[1];
    ts.forEachChild(node, visit);
  }
  visit(file);
  const js = ts.transpileModule('const loadChats = ' + ts.createPrinter().printNode(ts.EmitHint.Unspecified, initializer, file), {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText;
  let current = {}, errors = {};
  const pending = [];
  const readChats = new Function('fetch', 'withBase', 'unused', 'newestFirst', 'chatRunStateArbiter', 'setChatsByTask', 'setChatLoadErrorsByTask', 'nextChatRuntimeObservation', 'setSidebarRootsByTask', 'setSidebarErrorsByTask', js + '\nreturn loadChats;')(
    () => new Promise((resolve) => pending.push(resolve)), (path) => path, { current: {} }, (chats) => chats, { reconcile: (chats) => chats },
    (fn) => { current = fn(current); }, (fn) => { errors = fn(errors); }, (() => { let order = 0; return () => ++order; })(), () => {}, () => {},
  );
  const { SerializedRefresh } = load('app/lib/serializedRefresh.ts');
  const refresh = new SerializedRefresh((signal) => readChats('task', signal));
  const beforeDrop = refresh.refresh();
  await new Promise((resolve) => setImmediate(resolve));
  current.task = [{ chat_id: 'chat', status: 'done' }];
  const afterDrop = refresh.refresh(true);
  const response = (status) => ({ ok: true, json: async () => ({ ok: true, chats: [{ chat_id: 'chat', status, created_at: '2026-10-19' }], roots: [] }) });
  pending[0](response('in_progress')); await beforeDrop;
  assert.equal(current.task[0].status, 'done', 'the superseded poll must not publish its pre-drop status');
  await new Promise((resolve) => setImmediate(resolve));
  pending[1](response('done')); await afterDrop;
  assert.equal(current.task[0].status, 'done'); assert.deepEqual(errors, {});
});
