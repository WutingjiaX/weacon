import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import ts from 'typescript';
import * as jsx from 'react/jsx-runtime';

function load(file, modules) {
  const source = fs.readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
  const compiled = ts.transpileModule(source, { compilerOptions: {
    module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX,
  } }).outputText;
  const exports = {};
  new Function('exports', 'require', compiled)(exports, (name) => {
    assert.ok(Object.hasOwn(modules, name), `unexpected dependency ${name}`);
    return modules[name];
  });
  return exports;
}

function routeFixture() {
  const created = [], treeReads = [];
  const state = { allowed: true, user: 'member', task: {
    task_id: 'task', agent_id: 'shared-box', owner_sso_id: 'creator', workspace_kind: 'task', worktree_status: 'ready',
  } };
  class AccessError extends Error { status = 403; }
  const registry = {
    getTaskForViewer: async () => state.task,
    createChat: async (input) => created.push(input),
    listTaskChatBoard: async (...args) => {
      treeReads.push(['board', ...args]);
      return { chats: [{ chat_id: 'root' }, { chat_id: 'child' }], roots: [{ chat_id: 'root', tree_has_children: true }] };
    },
    listTaskChatRoots: async (...args) => { treeReads.push(['roots', ...args]); return [{ chat_id: 'root', tree_has_children: true }]; },
    listTaskChatSubtree: async (...args) => {
      treeReads.push(['subtree', ...args]);
      return args[2] === 'root' ? [{ chat_id: 'root' }, { chat_id: 'child', tree_parent_chat_id: 'root' }] : null;
    },
    resolveTaskChatRoot: async (...args) => { treeReads.push(['path', ...args]); return args[2] === 'child' ? 'root' : null; },
  };
  const access = {
    DevboxAccessError: AccessError, DevboxSharingError: class extends Error {},
    requireDevboxUse: async () => { if (!state.allowed) throw new AccessError('denied'); },
  };
  const providers = { isChatProvider: (value) => ['codex', 'claude-code', 'traex', 'pi'].includes(value) };
  const analytics = { analyticsEventId: () => '', recordAnalyticsBestEffort: async () => {} };
  const createTaskChat = load('module/tasks/create-task-chat.ts', {
    'server-only': {}, '../agents/access': access, './registry': registry, './providers': providers,
    '../analytics/events': analytics,
    '../rds': { withWeaconTransaction: async (run) => run({ queryOne: async () => state.task }) },
  });
  const route = load('app/api/tasks/[taskId]/chats/route.ts', {
    'next/server': { NextResponse: { json: (body, options) => ({ body, status: options?.status ?? 200 }) } },
    'next/headers': { cookies: () => ({ get: () => state.user ? { value: state.user } : undefined }) },
    'node:crypto': { randomUUID: () => 'new-chat' },
    '@/module/auth': { parseSession: (ssoId) => ({ ssoId }), SESSION_COOKIE_NAME: 'session' },
    '@/module/tasks/registry': registry,
    '@/module/tasks/providers': providers,
    '@/module/agents/access': access,
    '@/module/tasks/create-task-chat': createTaskChat,
    '@/module/tasks/agent-chats': {},
    '@/module/agent-configs/files': { UserAgentConfigError: class extends Error {} },
  });
  return { ...route, state, created, treeReads };
}

const params = { params: { taskId: 'task' } };
const request = { json: async () => ({ provider: 'codex', title: '我的对话' }) };
const listRequest = (query = '') => new Request(`http://localhost/api/tasks/task/chats${query}`);

test('shared member creates their own chat inside another creator’s task and lists all owners', async () => {
  const f = routeFixture();
  assert.equal((await f.POST(request, params)).status, 200);
  assert.equal(f.created[0].ownerSsoId, 'member');
  assert.equal(f.created[0].taskId, 'task');
  assert.deepEqual((await f.GET(listRequest(), params)).body, {
    ok: true, chats: [{ chat_id: 'root' }, { chat_id: 'child' }],
  });
  assert.deepEqual(f.treeReads, [['board', 'member', 'task']]);
});

test('nonmembers or revoked shares receive 403 without listing or creating chats', async () => {
  const f = routeFixture();
  f.state.allowed = false;
  assert.equal((await f.POST(request, params)).status, 403);
  assert.equal((await f.GET(listRequest(), params)).status, 403);
  assert.equal(f.created.length + f.treeReads.length, 0);
});

test('sidebar list, branch and path use authorized scopes without invoking the full Chat list', async () => {
  const f = routeFixture();
  const roots = await f.GET(listRequest('?view=roots'), params);
  assert.deepEqual(roots.body.chats.map((chat) => chat.chat_id), ['root']);
  const subtree = await f.GET(listRequest('?view=subtree&rootChatId=root'), params);
  assert.deepEqual(subtree.body.chats.map((chat) => chat.chat_id), ['root', 'child']);
  assert.equal((await f.GET(listRequest('?view=path&chatId=child'), params)).body.rootChatId, 'root');
  assert.equal((await f.GET(listRequest('?view=subtree&rootChatId=child'), params)).status, 404);
  assert.equal((await f.GET(listRequest('?view=path'), params)).status, 400);
  f.state.allowed = false;
  assert.equal((await f.GET(listRequest('?view=roots'), params)).status, 403);
  assert.equal((await f.GET(listRequest('?view=subtree&rootChatId=root'), params)).status, 403);
  assert.equal((await f.GET(listRequest('?view=path&chatId=child'), params)).status, 403);
  assert.deepEqual(f.treeReads, [
    ['roots', 'member', 'task'], ['subtree', 'member', 'task', 'root'],
    ['path', 'member', 'task', 'child'], ['subtree', 'member', 'task', 'child'],
  ]);
});

test('board response includes sidebar roots in the same authorized request', async () => {
  const f = routeFixture();
  const board = await f.GET(listRequest('?view=board'), params);
  assert.equal(board.status, 200);
  assert.deepEqual(board.body, {
    ok: true, chats: [{ chat_id: 'root' }, { chat_id: 'child' }], roots: [{ chat_id: 'root', tree_has_children: true }],
  });
  f.state.allowed = false;
  assert.equal((await f.GET(listRequest('?view=board'), params)).status, 403);
  assert.deepEqual(f.treeReads, [['board', 'member', 'task']]);
});

test('unauthenticated, missing, unready, archived and feature tasks reject creation', async () => {
  for (const [change, status] of [
    [(state) => { state.user = null; }, 401],
    [(state) => { state.task = null; }, 404],
    [(state) => { state.task.worktree_status = 'creating'; }, 409],
    [(state) => { state.task.archived_at = 'today'; }, 409],
    [(state) => { state.task.workspace_kind = 'feature'; }, 409],
  ]) {
    const f = routeFixture(); change(f.state);
    assert.equal((await f.POST(request, params)).status, status);
    assert.equal(f.created.length, 0);
  }
});

function listFixture(shared = true, owners = ['alice', 'bob']) {
  const states = [], refs = [], effects = [], dependencies = [], cleanups = [];
  let cursor = 0, refCursor = 0, effectCursor = 0;
  const useEffect = (effect, deps) => {
    const index = effectCursor++;
    if (!dependencies[index] || deps.some((dep, i) => dep !== dependencies[index][i])) effects.push(() => {
      cleanups[index]?.();
      cleanups[index] = effect();
    });
    dependencies[index] = deps;
  };
  const { TaskChatList } = load('app/components/TaskChatList.tsx', {
    'react/jsx-runtime': jsx,
    react: { Fragment: jsx.Fragment, useState: (initial) => {
      const index = cursor++; states[index] ??= initial;
      return [states[index], (update) => { states[index] = update(states[index]); }];
    }, useEffect, useLayoutEffect: useEffect, useRef: (current) => (refs[refCursor++] ??= { current }) },
    antd: { Avatar: 'avatar', Button: 'button', Spin: 'spinner', Typography: { Text: 'text' } },
    '@ant-design/icons': { UserOutlined: 'user-icon' },
    '../lib/taskChatSidebarTree': load('app/lib/taskChatSidebarTree.ts', {}),
    './TaskTreeToggle': { TaskTreeToggle: 'tree-toggle' },
    './TreeExpandButton': { TreeExpandIcon: 'caret' },
    './TaskTreeRow.module.css': { default: { children: 'children' } },
  });
  const chats = owners.flatMap((owner) => Array.from({ length: 10 }, (_, i) => ({
    chat_id: `${owner}-${i}`, owner_sso_id: owner, owner_name: owner, owner_avatar: `${owner}.png`,
  })));
  const props = { chats, visibleChats: chats, shared, fallbackOwner: 'alice',
    renderChat: (chat) => jsx.jsx('chat', { id: chat.chat_id }, chat.chat_id) };
  function render() {
    cursor = 0; refCursor = 0; effectCursor = 0; const nodes = [];
    function visit(node) {
      if (Array.isArray(node)) { node.forEach(visit); return; }
      if (!node || typeof node !== 'object') return;
      nodes.push(node); visit(node.props?.children);
    }
    visit(TaskChatList(props));
    if (effects.length) { effects.splice(0).forEach((effect) => effect()); return render(); }
    return nodes;
  }
  return { render, props, unmount: () => cleanups.forEach((cleanup) => cleanup?.()) };
}

test('each user shows eight chats; expand, collapse and avatars stay independent', () => {
  const f = listFixture();
  let nodes = f.render();
  assert.equal(nodes.filter((n) => n.type === 'chat').length, 16);
  assert.deepEqual(nodes.filter((n) => n.type === 'avatar').map((n) => n.props.src), ['alice.png', 'bob.png']);
  nodes.find((n) => n.type === 'tree-toggle' && n.props.label === '查看其余 2 条对话').props.onToggle();
  nodes = f.render();
  assert.equal(nodes.filter((n) => n.type === 'chat').length, 18);
  nodes.find((n) => n.type === 'button' && n.props['aria-expanded'] === true).props.onClick();
  nodes = f.render();
  assert.equal(nodes.filter((n) => n.type === 'chat').length, 8);
  nodes.find((n) => n.type === 'button' && n.props['aria-expanded'] === false).props.onClick();
  nodes = f.render();
  nodes.find((n) => n.type === 'tree-toggle' && n.props.expanded).props.onToggle();
  assert.equal(f.render().filter((n) => n.type === 'chat').length, 16);
});

test('single-user or unshared tasks keep a flat eight-chat list', () => {
  for (const f of [listFixture(false), listFixture(true, ['alice'])]) {
    const nodes = f.render();
    assert.equal(nodes.filter((n) => n.type === 'chat').length, 8);
    assert.equal(nodes.filter((n) => n.type === 'avatar').length, 0);
  }
});

test('subagents nest under visible parents and keep their position when a parent is missing', () => {
  const f = listFixture(false);
  f.props.chats = f.props.visibleChats = [
    { chat_id: 'parent' },
    { chat_id: 'child', parent_chat_id: 'parent' },
    { chat_id: 'grandchild', parent_chat_id: 'child' },
    { chat_id: 'orphan', parent_chat_id: 'missing' },
    { chat_id: 'sibling' },
  ];
  const nodes = f.render();
  assert.deepEqual(nodes.filter((node) => node.type === 'chat').map((node) => node.props.id),
    ['parent', 'child', 'grandchild', 'orphan', 'sibling']);
  const branches = nodes.filter((node) => node.props.className === 'children');
  assert.equal(branches.length, 2);
  assert.equal(branches[0].props.children[0].key, 'child');
  assert.equal(branches[1].props.children[0].key, 'grandchild');
});

test('a shared Task keeps cross-owner descendants with their root and reveals the root owner group', () => {
  const f = listFixture();
  const root = { chat_id: 'root', owner_sso_id: 'alice', owner_name: 'Alice', tree_parent_chat_id: null };
  const child = { chat_id: 'child', owner_sso_id: 'bob', owner_name: 'Bob', tree_parent_chat_id: 'root' };
  const other = { chat_id: 'other', owner_sso_id: 'bob', owner_name: 'Bob', tree_parent_chat_id: null };
  f.props.chats = [child, root, other];
  f.props.visibleChats = [root, child, other];
  const chatIds = (nodes) => nodes.filter((node) => node.type === 'chat').map((node) => node.props.id);
  let nodes = f.render();
  assert.deepEqual(chatIds(nodes), ['root', 'child', 'other']);
  assert.ok(nodes.some((node) => node.props.className === 'children' && node.props.children[0]?.key === 'child'));
  nodes.filter((node) => node.type === 'button' && node.props['aria-expanded'] === true)[0].props.onClick();
  assert.deepEqual(chatIds(f.render()), ['other']);
  f.props.reveal = { taskId: 'task', chatId: 'child' };
  assert.deepEqual(chatIds(f.render()), ['root', 'child', 'other']);
});

test('only mounted expanded roots poll and changing callback identities does not restart them', () => {
  const f = listFixture();
  const calls = [];
  f.props.expandedRoots = { 'alice-0': true, 'bob-9': true };
  f.props.onStartSubtreePolling = (id) => calls.push(['start', id]);
  f.props.onStopSubtreePolling = (id) => calls.push(['stop', id]);
  let nodes = f.render();
  assert.deepEqual(calls, [['start', 'alice-0']]);
  f.props.onStartSubtreePolling = (id) => calls.push(['start new', id]);
  f.render();
  assert.deepEqual(calls, [['start', 'alice-0']]);

  nodes.filter((node) => node.type === 'tree-toggle')[1].props.onToggle();
  nodes = f.render();
  assert.deepEqual(calls.at(-1), ['start new', 'bob-9']);
  nodes.filter((node) => node.type === 'tree-toggle')[1].props.onToggle();
  nodes = f.render();
  assert.deepEqual(calls.at(-1), ['stop', 'bob-9']);
  nodes.filter((node) => node.type === 'button' && node.props['aria-expanded'] === true)[0].props.onClick();
  nodes = f.render();
  assert.deepEqual(calls.at(-1), ['stop', 'alice-0']);
  nodes.find((node) => node.type === 'button' && node.props['aria-expanded'] === false).props.onClick();
  f.render();
  assert.deepEqual(calls.at(-1), ['start new', 'alice-0']);
  f.unmount();
  assert.deepEqual(calls.at(-1), ['stop', 'alice-0']);
});

test('a loaded call chain occupies one slot in the root pagination window', () => {
  const f = listFixture(false);
  const roots = Array.from({ length: 9 }, (_, index) => ({ chat_id: `root-${index}`, tree_parent_chat_id: null }));
  const descendants = [
    { chat_id: 'child', parent_chat_id: null, tree_parent_chat_id: 'root-0' },
    { chat_id: 'grandchild', parent_chat_id: null, tree_parent_chat_id: 'child' },
  ];
  f.props.chats = f.props.visibleChats = [roots[0], ...descendants, ...roots.slice(1)];
  const chatIds = (nodes) => nodes.filter((node) => node.type === 'chat').map((node) => node.props.id);
  let nodes = f.render();
  assert.deepEqual(chatIds(nodes), f.props.chats.slice(0, -1).map((chat) => chat.chat_id));
  const showMore = nodes.find((node) => node.type === 'tree-toggle' && node.props.label === '查看其余 1 条对话');
  assert.ok(showMore);
  showMore.props.onToggle();
  nodes = f.render();
  assert.deepEqual(chatIds(nodes), f.props.chats.map((chat) => chat.chat_id));
});

test('lineage reveals an older root and descendants only in the target group, once per click', () => {
  const f = listFixture();
  const chatIds = () => f.render().filter((n) => n.type === 'chat').map((n) => n.props.id);
  f.render().filter((n) => n.type === 'button' && n.props['aria-expanded'] === true)[1].props.onClick();
  f.props.reveal = { taskId: 'task', chatId: 'child', expandChatList: true };
  assert.equal(chatIds().length, 8, 'wait for the requested subtree');
  f.props.chats = f.props.visibleChats = [...f.props.chats,
    { chat_id: 'child', owner_sso_id: 'alice', tree_parent_chat_id: 'bob-9' }];
  assert.ok(chatIds().includes('child'));
  assert.ok(!chatIds().includes('alice-9'), 'other owner stays paginated');
  f.render().find((n) => n.type === 'tree-toggle' && n.props.expanded).props.onToggle();
  f.props.chats = f.props.visibleChats = f.props.chats.map((row) => ({ ...row }));
  assert.ok(!chatIds().includes('child'), 'manual collapse survives polling');
  f.props.reveal = { ...f.props.reveal };
  assert.ok(chatIds().includes('child'), 'same URL can be revealed again');
});

test('lineage expands a flat list only if the requested root is outside the window', () => {
  const f = listFixture(false);
  f.props.reveal = { taskId: 'task', chatId: 'alice-0', expandChatList: true };
  assert.equal(f.render().filter((n) => n.type === 'chat').length, 8);
  f.props.reveal = { ...f.props.reveal, chatId: 'bob-9' };
  assert.ok(f.render().some((n) => n.type === 'chat' && n.props.id === 'bob-9'));
});

test('notification reveal opens the target owner but pagination changes only through its button', () => {
  const f = listFixture();
  let nodes = f.render();
  // Collapse Bob and request an older chat outside his eight-chat window.
  nodes.filter((n) => n.type === 'button' && n.props['aria-expanded'] === true)[1].props.onClick();
  f.props.reveal = { taskId: 'task', chatId: 'bob-9' };
  nodes = f.render();
  assert.ok(nodes.some((n) => n.type === 'chat' && n.props.id === 'bob-0'), 'target owner is visible');
  assert.ok(!nodes.some((n) => n.type === 'chat' && n.props.id === 'bob-9'));
  assert.equal(nodes.filter((n) => n.type === 'chat').length, 16, 'both owners keep eight-chat windows');
  nodes.filter((n) => n.type === 'tree-toggle' && n.props.label === '查看其余 2 条对话')[1].props.onToggle();
  assert.equal(f.render().filter((n) => n.type === 'chat').length, 18, 'button expands only Bob');
  f.props.reveal = { taskId: 'task', chatId: 'bob-0' };
  nodes = f.render();
  assert.equal(nodes.filter((n) => n.type === 'chat').length, 18, 'navigation preserves manual expansion');
  nodes.find((n) => n.type === 'tree-toggle' && n.props.expanded).props.onToggle();
  assert.equal(f.render().filter((n) => n.type === 'chat').length, 16, 'manual collapse remains available');
  f.props.reveal = { ...f.props.reveal };
  assert.equal(f.render().filter((n) => n.type === 'chat').length, 16, 'repeated notification preserves manual collapse');
  const request = f.props.reveal;
  f.props.reveal = null;
  f.render();
  f.props.reveal = request;
  assert.equal(f.render().filter((n) => n.type === 'chat').length, 16, 'returning to notification chat stays collapsed');
});

test('flat lists stay at eight after notification clicks, delayed loading, polling and remounts', () => {
  for (const chatId of ['alice-0', 'bob-9']) {
    const f = listFixture(false);
    const chats = f.props.chats;
    f.props.chats = []; f.props.visibleChats = [];
    f.props.reveal = { taskId: 'task', chatId };
    f.render();
    f.props.chats = chats; f.props.visibleChats = chats;
    assert.equal(f.render().filter((n) => n.type === 'chat').length, 8, 'delayed data stays collapsed');
    f.props.reveal = { ...f.props.reveal };
    assert.equal(f.render().filter((n) => n.type === 'chat').length, 8, 'repeated click stays collapsed');
    f.props.chats = chats.map((chat) => ({ ...chat }));
    f.props.visibleChats = f.props.chats;
    assert.equal(f.render().filter((n) => n.type === 'chat').length, 8, 'polling stays collapsed');
    const remounted = listFixture(false);
    remounted.props.reveal = f.props.reveal;
    let nodes = remounted.render();
    assert.equal(nodes.filter((n) => n.type === 'chat').length, 8, 'reopening Task stays collapsed');
    nodes.find((n) => n.type === 'tree-toggle' && n.props.label === '查看其余 12 条对话').props.onToggle();
    nodes = remounted.render();
    assert.equal(nodes.filter((n) => n.type === 'chat').length, 20, 'explicit button still expands');
    nodes.find((n) => n.type === 'tree-toggle' && n.props.expanded).props.onToggle();
    assert.equal(remounted.render().filter((n) => n.type === 'chat').length, 8, 'button still collapses');
  }
});

test('task deletion cascades every creator’s chat only after the owned task was deleted', async () => {
  for (const deleted of [false, true]) {
    const calls = [];
    const transaction = {
      query: async () => [],
      execute: async (sql, args) => {
        calls.push({ sql, args });
        return { affectedRows: sql.startsWith('DELETE FROM weacon_tasks ') && deleted ? 1 : 0 };
      },
    };
    const registry = load('module/tasks/registry.ts', {
      'server-only': {},
      '../rds': { withWeaconTransaction: async (fn) => fn(transaction) },
      '../rds/schema': { temporaryChatSchemaAvailable: async () => false, chatTemporarySchemaAvailable: async () => false,
        agentChatSchemaAvailable: async () => false, desktopTerminalSchemaAvailable: async () => false },
      './providers': {},
      './session-state-store.mjs': { createSessionStateStore: () => ({}) },
    './chat-fork-store': {}, './chat-message-attributions': { deleteChatMessageMetadata: async () => {} },
      './user-session-reference-store': { scheduleUserSessionReferenceCleanup: async (scope, tx) => { assert.equal(tx, transaction); assert.deepEqual(scope, { targetTaskId: 'task', sourceTaskId: 'task' }); } },
    });
    assert.equal(await registry.deleteTask('creator', 'task'), deleted);
    const cascade = calls.filter(({ sql }) => sql.startsWith('DELETE FROM weacon_task_chats '));
    assert.equal(cascade.length, deleted ? 1 : 0);
    if (deleted) assert.deepEqual(cascade[0], { sql: 'DELETE FROM weacon_task_chats WHERE task_id = ?', args: ['task'] });
  }
});
