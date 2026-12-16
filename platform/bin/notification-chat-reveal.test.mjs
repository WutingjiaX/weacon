import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import ts from 'typescript';

const source = (path) => fs.readFileSync(new URL('../' + path, import.meta.url), 'utf8');
function load(path, modules, Observer, window) {
  const exports = {};
  new Function('exports', 'require', 'MutationObserver', 'window', ts.transpileModule(source(path), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText)(exports, (name) => modules[name], Observer, window);
  return exports;
}

function fixture(reducedMotion = false) {
  const refs = [], dependencies = [], cleanups = [], observers = [];
  let cursor = 0, effectCursor = 0, effects = [];
  const react = {
    useSyncExternalStore: (_subscribe, snapshot) => snapshot(),
    useRef: (value) => refs[cursor++] ??= { current: value },
    useMemo(factory, deps) {
      const index = cursor++;
      if (!refs[index] || deps.some((dep, i) => !Object.is(dep, refs[index].deps[i]))) refs[index] = { value: factory(), deps };
      return refs[index].value;
    },
    useCallback: (callback, deps) => react.useMemo(() => callback, deps),
    useState(initial) {
      const slot = react.useRef(initial);
      return [slot.current, (value) => { slot.current = typeof value === 'function' ? value(slot.current) : value; }];
    },
    useEffect(effect, deps) {
      const index = effectCursor++;
      if (!deps || !dependencies[index] || deps.some((dep, i) => !Object.is(dep, dependencies[index][i]))) {
        effects.push(() => { cleanups[index]?.(); cleanups[index] = effect(); });
      }
      dependencies[index] = deps;
    },
  };
  class Observer {
    constructor(callback) { this.callback = callback; this.disconnected = false; observers.push(this); }
    observe(container) { this.container = container; }
    disconnect() { this.disconnected = true; }
  }
  const expansion = load('app/tasks-expansion-state.ts', { react });
  const reveal = load('app/tasks-chat-reveal.ts', { react, './tasks-expansion-state': expansion }, Observer, {
    matchMedia: query => ({ matches: reducedMotion && query === '(prefers-reduced-motion: reduce)' }),
  });
  const state = { collapsed: { target: true, other: true }, parents: {}, archives: { target: false, other: false } };
  const props = {
    selection: { taskId: null, chatId: null }, task: null, chat: null,
    setExpandedArchivedAgents: (update) => { state.archives = update(state.archives); },
    setCollapsedAgents: (update) => { state.collapsed = update(state.collapsed); },
    setExpandedSubagentParents: (update) => { state.parents = update(state.parents); },
  };
  const rows = [], scrolls = [];
  const container = {
    querySelectorAll: () => rows, scrollTop: 200, clientTop: 1, clientHeight: 400,
    getBoundingClientRect: () => ({ top: 50 }),
    scrollTo: (options) => scrolls.push({ id: 'tree', options }),
  };
  function render() {
    cursor = 0; effectCursor = 0; effects = [];
    const value = reveal.useTaskChatReveal(props);
    value.containerRef.current = container;
    effects.forEach((effect) => effect());
    return value;
  }
  return { ...reveal, expansion, props, state, observers, render, scrolls,
    addRow(id, visible = true, taskId = props.selection.taskId, active = true) {
      const row = { dataset: { taskChatId: id, taskId, active: String(active) }, getClientRects: () => visible ? [{}] : [],
        getBoundingClientRect: () => ({ top: 535, height: 32 }),
        scrollIntoView: (options) => scrolls.push({ id, options }) };
      rows.push(row);
      return row;
    } };
}

test('notification intent overrides only the target Task and survives delayed route/tree loading', () => {
  const f = fixture();
  f.expansion.collapseTasks(['task', 'other-task']);
  f.requestTaskChatReveal('task', 'child');
  assert.deepEqual(f.expansion.useTaskExpansionState(), { task: true, 'other-task': false });
  assert.equal(f.render().reveal, null, 'wait for notification routing to select the requested Chat');
  assert.equal(f.state.collapsed.target, true);
  f.props.selection = { taskId: 'task', chatId: 'child' };
  const request = f.render().reveal;
  assert.equal(request.chatId, 'child');
  assert.equal(f.scrolls.length, 0, 'wait for asynchronous rows');
  f.props.task = { agent_id: 'target' };
  f.props.chat = { parent_chat_id: 'parent' };
  f.render();
  assert.deepEqual(f.state.collapsed, { target: false, other: true });
  assert.deepEqual(f.state.parents, { parent: true });
  f.addRow('unrelated');
  const target = f.addRow('child', false);
  const observer = f.observers.at(-1);
  observer.callback();
  assert.equal(f.scrolls.length, 0, 'hidden rows must not complete the reveal');
  target.getClientRects = () => [{}];
  observer.callback();
  assert.deepEqual(f.scrolls, [{ id: 'child', options: { block: 'nearest', inline: 'nearest' } }]);
  assert.equal(observer.disconnected, true);
  f.render();
  assert.equal(f.scrolls.length, 1, 'polling does not repeatedly reposition the list');
  f.requestTaskChatReveal('task', 'child');
  assert.notEqual(f.render().reveal, request, 'same-URL notification clicks create a new reveal');
  assert.equal(f.scrolls.length, 2);
});

test('a lineage card selects its own Task and reveals the archived Chat after metadata arrives', () => {
  const f = fixture();
  const file = ts.createSourceFile('tasks-view.tsx', source('app/tasks-view.tsx'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  let handler;
  function visit(node) {
    if (ts.isVariableDeclaration(node) && node.name.getText(file) === 'openLineageChat') handler = node.initializer.arguments[0];
    ts.forEachChild(node, visit);
  }
  visit(file);
  const js = ts.transpileModule('const click = ' + handler.getText(file), {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const click = new Function('requestTaskChatReveal', 'selectChatRoute', js + '\nreturn click;')(
    f.requestTaskChatReveal, (taskId, chatId, source) => {
      assert.equal(source, 'lineage');
      f.props.selection = { taskId, chatId };
    },
  );
  f.props.selection = { taskId: 'source', chatId: 'old' };
  f.expansion.collapseTasks(['source', 'archive']);
  const node = { taskId: 'archive', chatId: 'deep', taskName: 'Archive' };
  click(node);
  assert.deepEqual(f.props.selection, { taskId: 'archive', chatId: 'deep' });
  assert.deepEqual(f.render().reveal, { taskId: 'archive', chatId: 'deep', expandChatList: true, center: true });
  assert.deepEqual(f.expansion.useTaskExpansionState(), { source: false, archive: true });
  f.props.task = { agent_id: 'target', archived_at: '2026-12-10' };
  f.render();
  assert.deepEqual(f.state.archives, { target: true, other: false });
  assert.deepEqual(f.state.collapsed, { target: false, other: true });
  const mapped = f.addRow('deep', true, 'source', false);
  f.observers.at(-1).callback();
  assert.equal(f.scrolls.length, 0, 'the initiator Task must not consume a reveal for the actual Task');
  mapped.dataset.active = 'true';
  f.observers.at(-1).callback();
  assert.equal(f.scrolls.length, 0, 'stale active flags in a different Task cannot match');
  const actual = f.addRow('deep', true, 'archive', false);
  f.observers.at(-1).callback();
  assert.equal(f.scrolls.length, 0, 'wait for the selected row');
  actual.dataset.active = 'true';
  f.observers.at(-1).callback();
  assert.deepEqual(f.scrolls, [{ id: 'tree', options: { top: 500, behavior: 'smooth' } }]);
  f.state.archives.target = false;
  f.render();
  assert.equal(f.state.archives.target, false);
  click(node);
  f.render();
  assert.equal(f.state.archives.target, true);
  assert.equal(f.scrolls.length, 2);
});

test('a centered reveal moves even a visible row to the middle once and respects reduced motion', () => {
  for (const reduced of [false, true]) {
    const f = fixture(reduced);
    f.props.selection = { taskId: 'task', chatId: 'visible' };
    const row = f.addRow('visible');
    row.getBoundingClientRect = () => ({ top: 155, height: 32 });
    f.requestTaskChatReveal('task', 'visible', { center: true });
    f.render();
    f.render();
    assert.deepEqual(f.scrolls, [{ id: 'tree', options: { top: 120, behavior: reduced ? 'instant' : 'smooth' } }]);
  }
});

test('a late mobile picker scrolls on open without waiting for polling or replaying the animation', () => {
  const f = fixture();
  f.props.selection = { taskId: 'task', chatId: 'child' };
  f.requestTaskChatReveal('task', 'child', { center: true });
  const picker = f.render();
  f.addRow('child');
  picker.scrollToPendingChat();
  picker.scrollToPendingChat();
  f.observers.at(-1).callback();
  assert.equal(f.observers.at(-1).disconnected, true);
  assert.deepEqual(f.scrolls, [{ id: 'tree', options: { top: 500, behavior: 'smooth' } }]);
});

test('a reload restores an archived Chat from canonical metadata once, without a click request', () => {
  const f = fixture();
  delete f.state.archives.target;
  delete f.state.collapsed.target;
  f.props.selection = { taskId: 'archive', chatId: 'old' };
  assert.equal(f.render().reveal, null);
  f.props.task = { agent_id: 'target', archived_at: '2026-12-10' };
  const request = f.render().reveal;
  assert.deepEqual(request, { taskId: 'archive', chatId: 'old', expandChatList: true });
  assert.equal(f.state.archives.target, true);
  assert.equal(f.state.collapsed.target, false);
  assert.equal(f.expansion.useTaskExpansionState().archive, true);
  f.addRow('old');
  f.observers.at(-1).callback();
  assert.equal(f.scrolls.length, 1);
  f.state.archives.target = false;
  f.state.collapsed.target = true;
  f.expansion.collapseTasks(['archive']);
  f.props.task = { ...f.props.task };
  f.props.chat = { parent_chat_id: 'parent' };
  assert.equal(f.render().reveal, request);
  assert.equal(f.state.archives.target, false);
  assert.equal(f.state.collapsed.target, true);
  assert.equal(f.expansion.useTaskExpansionState().archive, false);
  assert.equal(f.scrolls.length, 1);
});

test('the actual notification click requests a reveal before navigating with the compatible URL', () => {
  const file = ts.createSourceFile('bell.tsx', source('app/components/NotificationBell.tsx'),
    ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  let handler;
  function visit(node) {
    if (ts.isVariableDeclaration(node) && node.name.getText(file) === 'onItemClick') handler = node.initializer.arguments[0];
    ts.forEachChild(node, visit);
  }
  visit(file);
  const js = ts.transpileModule('const click = ' + ts.createPrinter().printNode(ts.EmitHint.Unspecified, handler, file), {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const calls = [];
  const click = new Function('markRead', 'message', 'setOpen', 'requestTaskChatReveal', 'router', 'taskChatHref', js + '\nreturn click;')(
    async (ids) => calls.push(['read', ids]), {}, (open) => calls.push(['open', open]),
    (...args) => calls.push(['reveal', ...args]), { push: (url) => calls.push(['push', url]) },
    (task, chat) => `/tasks?task=${task}&chat=${chat}`,
  );
  click({ id: 1, task_id: 'task', chat_id: 'chat', read_at: null });
  assert.deepEqual(calls, [['read', [1]], ['open', false], ['reveal', 'task', 'chat'], ['push', '/tasks?task=task&chat=chat']]);
  calls.length = 0;
  click({ id: 1, task_id: 'task', chat_id: 'chat', read_at: 'already-read' });
  assert.deepEqual(calls, [['open', false], ['reveal', 'task', 'chat'], ['push', '/tasks?task=task&chat=chat']]);
});

const localPath = { agentId: 'target', folderId: 'folder', taskId: 'task', chatId: 'local' };
function localFixture() {
  const f = fixture();
  f.props.selection = { taskId: 'task', chatId: 'local' };
  f.props.chat = { chat_kind: 'local-chat' };
  return f;
}

test('direct local links wait for the matching path, reveal the device and scroll once after mounting', () => {
  const f = localFixture();
  assert.equal(f.render().localReveal, null);
  f.props.localTreePath = { ...localPath, chatId: 'previous-chat' };
  assert.equal(f.render().localReveal, null, 'stale context cannot open the previous device');
  f.props.localTreePath = localPath;
  const reveal = f.render().localReveal;
  assert.deepEqual(reveal, localPath);
  assert.equal(f.state.collapsed.target, false);
  assert.equal(f.state.collapsed.other, true);
  f.props.localTreePath = { ...localPath };
  assert.equal(f.render().localReveal, reveal, 'metadata polling preserves request identity');
  f.addRow('local');
  f.observers.at(-1).callback();
  assert.equal(f.scrolls.length, 1);
  assert.equal(f.render().localReveal, null, 'successful scroll consumes the request');
  f.state.collapsed.target = true;
  f.props.localTreePath = { ...localPath };
  f.render();
  assert.equal(f.state.collapsed.target, true, 'polling respects manual collapse');
  assert.equal(f.scrolls.length, 1);
});

test('cancelled local reveal stays cancelled until a new selection or explicit navigation', () => {
  const f = localFixture();
  f.props.localTreePath = { ...localPath, archived: false };
  f.render().dismissLocalReveal();
  assert.equal(f.render().localReveal, null);
  assert.equal(f.observers.at(-1).disconnected, true);
  f.props.localTreePath = { ...localPath };
  assert.equal(f.render().localReveal, null, 'a response without the optional archive flag must respect manual collapse');
  f.props.selection = { taskId: null, chatId: null };
  f.render();
  f.props.selection = { taskId: 'task', chatId: 'local' };
  assert.deepEqual(f.render().localReveal, localPath, 'browser back starts a fresh reveal');
  f.render().dismissLocalReveal(); f.render();
  f.requestTaskChatReveal('task', 'local');
  assert.deepEqual(f.render().localReveal, localPath, 'same-URL notification starts a fresh reveal');
});

test('switching local targets disconnects the pending old scroll and ignores late metadata', () => {
  const f = localFixture();
  f.props.localTreePath = localPath;
  f.render();
  const oldObserver = f.observers.at(-1);
  f.props.selection = { taskId: 'other-task', chatId: 'other-chat' };
  assert.equal(f.render().localReveal, null);
  assert.equal(oldObserver.disconnected, true);
  f.props.localTreePath = { ...localPath, taskId: 'other-task', chatId: 'other-chat' };
  assert.equal(f.render().localReveal.chatId, 'other-chat');
  f.addRow('local');
  f.observers.at(-1).callback();
  assert.equal(f.scrolls.length, 0);
  f.addRow('other-chat');
  f.observers.at(-1).callback();
  assert.equal(f.scrolls[0].id, 'other-chat');
});


test('archived local links open the common archive footer only for their device and respect cancellation', () => {
  const f = localFixture();
  f.props.localTreePath = { ...localPath, archived: true };
  f.render();
  assert.deepEqual(f.state.archives, { target: true, other: false });
  assert.deepEqual(f.state.collapsed, { target: false, other: true });
  f.render().dismissLocalReveal();
  f.state.archives.target = false;
  f.render();
  f.props.localTreePath = { ...localPath, archived: true };
  f.render();
  assert.equal(f.state.archives.target, false, 'metadata polling cannot reopen a manually closed archive');
  f.requestTaskChatReveal('task', 'local');
  f.render();
  assert.equal(f.state.archives.target, true, 'an explicit link may reveal archives again');
});
