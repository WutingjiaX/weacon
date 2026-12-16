import assert from 'node:assert/strict';
import test from 'node:test';
import ts from 'typescript';
import { compile, flush, gate, hookFixture, load, read } from './polling-fixture.mjs';

const { SerializedRefresh } = load('app/lib/serializedRefresh.ts');

test('slow polls share one request; concurrent post-mutation refreshes queue one fresh read', async () => {
  const first = gate(), calls = [];
  const resource = new SerializedRefresh(async () => {
    calls.push(calls.length + 1);
    if (calls.length === 1) await first.promise;
    return calls.length;
  });
  const pending = resource.refresh();
  assert.equal(resource.refresh(), pending);
  await flush();
  const fresh = resource.refresh(true);
  assert.equal(resource.refresh(true), fresh);
  await flush();
  assert.deepEqual(calls, [1]);
  first.resolve();
  assert.equal(await pending, 1);
  assert.equal(await fresh, 2);
  assert.deepEqual(calls, [1, 2]);
});

test('a failed old poll does not swallow a queued refresh; disposal aborts and prevents follow-up reads', async () => {
  const first = gate(); let count = 0;
  const resource = new SerializedRefresh(async () => {
    if (++count === 1) return first.promise;
    return 'fresh';
  });
  const pending = resource.refresh();
  await flush();
  const fresh = resource.refresh(true);
  first.reject(new Error('transient'));
  await assert.rejects(pending, /transient/);
  assert.equal(await fresh, 'fresh');
  const stop = gate(); let signal;
  const stopped = new SerializedRefresh(async (current) => { signal = current; await stop.promise; });
  const old = stopped.refresh();
  const queued = stopped.refresh(true);
  await flush(); stopped.dispose();
  assert.equal(signal.aborted, true);
  stop.resolve(); await Promise.all([old, queued]);
  assert.equal(await stopped.refresh(), undefined);
});

test('adding a Task fetches only the new chats; reordering and new callbacks preserve existing timers', async () => {
  const f = hookFixture(), calls = [];
  const render = (keys) => f.render(() => f.polling.useKeyedPollingRefresh(keys, async (key) => { calls.push(key); }));
  render(['task-a']); await flush();
  const originalTimer = [...f.timers.keys()][0];
  render(['task-a', 'task-b']); await flush();
  assert.deepEqual(calls, ['task-a', 'task-b']);
  assert.ok(f.timers.has(originalTimer));
  render(['task-b', 'task-a', 'task-a']); await flush();
  assert.deepEqual(calls, ['task-a', 'task-b']);
  await f.tick();
  assert.deepEqual(calls, ['task-a', 'task-b', 'task-a', 'task-b']);
  render(['task-b']); await flush();
  assert.equal(f.timers.size, 1);
  await f.tick();
  assert.equal(calls.at(-1), 'task-b');
  f.unmount(); assert.equal(f.timers.size, 0);
});

test('changing resource identity aborts the old request and prevents late writes; unmounted refresh is inert', async () => {
  const f = hookFixture(), slow = gate(), written = [], calls = [];
  const render = (keys) => f.render(() => f.polling.useKeyedPollingRefresh(keys, async (key, signal) => {
    calls.push(key);
    if (key === 'old') await slow.promise;
    if (!signal.aborted) written.push(key);
  }));
  render(['old']); await flush();
  const refresh = render(['new']); await flush();
  slow.resolve(); await flush();
  assert.deepEqual(written, ['new']);
  f.unmount(); await refresh('new');
  assert.deepEqual(calls, ['old', 'new']);
});

function taskListLoader(fetch, states) {
  const source = read('app/tasks-view.tsx');
  const sf = ts.createSourceFile('tasks-view.tsx', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  let callback;
  function visit(node) {
    if (ts.isVariableDeclaration(node) && node.name.getText(sf) === 'refreshTasks') callback = node.initializer.arguments[1].getText(sf);
    ts.forEachChild(node, visit);
  }
  visit(sf); assert.ok(callback);
  const globals = {
    fetch, withBase: (path) => path, sortAgents: (rows) => rows, newestFirst: (rows) => rows,
    nextChatRuntimeObservation: () => 1,
    isSameData: (a, b) => JSON.stringify(a) === JSON.stringify(b),
    ...Object.fromEntries(['Agents', 'TasksByAgent', 'RunningChatLocations'].map((name) => [
      `set${name}`, (update) => { states[name] = update(states[name]); },
    ])),
    setLoading: (value) => { states.loading = value; }, message: { error: (error) => states.errors.push(error) },
  };
  return compile(`exports.load = ${callback};`, {}, globals).load;
}

test('the page lists five DevBoxes with a single task batch and preserves tasks belonging to other creators', async () => {
  const calls = [], states = { Agents: [], TasksByAgent: {}, RunningChatLocations: [], errors: [] };
  const agents = ['a', 'b', 'c', 'd', 'shared'].map((agent_id) => ({ agent_id }));
  const loader = taskListLoader(async (url) => {
    calls.push(url);
    const body = url === '/api/agents' ? { agents }
      : url === '/api/tasks/running-chats' ? { chats: [] }
      : { tasks: [{ agent_id: 'shared', task_id: 'other-creator', owner_sso_id: 'colleague' }] };
    return { ok: true, json: async () => ({ ok: true, ...body }) };
  }, states);
  await loader('tasks', new AbortController().signal);
  assert.equal(calls.length, 3);
  assert.equal(new URL(calls[2], 'http://localhost').searchParams.get('agentIds'), 'a,b,c,d,shared');
  assert.equal(states.TasksByAgent.shared[0].task_id, 'other-creator');
  assert.deepEqual(states.TasksByAgent.a, []);
  assert.equal(states.loading, false);
});

test('failed task batches retain the previous successful tree and expose an error', async () => {
  const previous = { a: [{ task_id: 'keep' }] };
  const states = { Agents: [], TasksByAgent: previous, RunningChatLocations: [], errors: [] };
  const loader = taskListLoader(async (url) => ({ ok: !url.startsWith('/api/tasks?'), json: async () => (
    url === '/api/agents' ? { ok: true, agents: [{ agent_id: 'a' }] }
      : url === '/api/tasks/running-chats' ? { ok: true, chats: [] } : { ok: false, error: 'transient' }
  ) }), states);
  await loader('tasks', new AbortController().signal);
  assert.equal(states.TasksByAgent, previous);
  assert.deepEqual(states.errors, ['transient']);
});

test('requirement trees wait for metadata, then load only visible current-team associations', () => {
  const source = read('app/tasks-view.tsx');
  const sf = ts.createSourceFile('tasks-view.tsx', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  let callback;
  function visit(node) {
    if (ts.isVariableDeclaration(node) && node.name.getText(sf) === 'requirementKeys') callback = node.initializer.arguments[0].getText(sf);
    ts.forEachChild(node, visit);
  }
  visit(sf); assert.ok(callback);
  const scope = {
    teamId: 1, requirements: [], expandedTasks: { visible: true }, selection: { taskId: null },
    loadedTasks: [
      { task_id: 'visible', requirement_team_id: 1, requirement_id: 2 },
      { task_id: 'collapsed', requirement_team_id: 1, requirement_id: 3 },
    ],
  };
  const keys = () => compile(`exports.keys = (${callback})();`, {}, scope).keys;
  assert.deepEqual(keys(), []);
  scope.requirements = [{ id: 2 }, { id: 3 }];
  assert.deepEqual(keys(), ['[1,2]']);
  scope.teamId = 4;
  assert.deepEqual(keys(), []);
});

test('expanded and selected archived Tasks load chats and resolve the board and Chat panel', async () => {
  const source = read('app/tasks-view.tsx');
  const sf = ts.createSourceFile('tasks-view.tsx', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const expressions = new Map();
  function visit(node) {
    if (ts.isVariableDeclaration(node) && node.initializer) expressions.set(node.name.getText(sf), node.initializer.getText(sf));
    ts.forEachChild(node, visit);
  }
  visit(sf);
  const archived = { task_id: 'archived', agent_id: 'a', archived_at: '2026-11-16' };
  const scope = {
    tasksByAgent: { a: [{ task_id: 'active' }] },
    archivedTasksByAgent: { a: [archived, { task_id: 'closed-archive' }] },
    expandedTasks: { active: true, archived: true }, selection: { taskId: 'archived', chatId: null },
    useMemo: (fn) => fn(), deepLinkContext: null,
  };
  const evaluate = (name) => compile(`exports.value = ${expressions.get(name)};`, {}, scope).value;
  scope.loadedTasks = evaluate('loadedTasks');
  const keys = evaluate('expandedTaskIds');
  assert.deepEqual(keys, ['active', 'archived']);
  scope.expandedTasks = {};
  assert.deepEqual(evaluate('expandedTaskIds'), ['archived'], 'selection keeps the archive loading even if collapsed');
  scope.localRightPanelTask = evaluate('localRightPanelTask');
  scope.rightPanelTask = evaluate('rightPanelTask');
  assert.equal(scope.rightPanelTask, archived, 'the archived board resolves without a Chat deep link');

  const calls = [], states = { chats: {}, roots: {}, errors: {} };
  scope.expandedTaskIds = keys;
  const boardTaskId = evaluate('boardTaskId');
  scope.boardTaskId = boardTaskId;
  const loader = compile(`exports.load = ${expressions.get('refreshChats')};`, {}, {
    boardTaskId, useKeyedPollingRefresh: (taskIds, load) => {
      assert.deepEqual(taskIds, ['archived']);
      return load;
    },
    nextChatRuntimeObservation: () => 1, newestFirst: (rows) => rows, withBase: (url) => url,
    fetch: async (url) => {
      calls.push(url);
      return { ok: true, json: async () => ({ ok: true,
        chats: [{ chat_id: 'history', running: false }, { chat_id: 'child', running: false }],
        roots: [{ chat_id: 'history', tree_parent_chat_id: null, tree_has_children: true }],
      }) };
    },
    chatRunStateArbiter: { reconcile: (rows) => rows },
    setChatsByTask: (update) => { states.chats = update(states.chats); },
    setChatLoadErrorsByTask: (update) => { states.errors = update(states.errors); },
    setSidebarRootsByTask: (update) => { states.roots = update(states.roots); },
    setSidebarErrorsByTask: (update) => { states.errors = update(states.errors); },
  }).load;
  await loader('archived', new AbortController().signal);
  assert.deepEqual(calls, ['/api/tasks/archived/chats?view=board']);
  assert.deepEqual(states.chats.archived.map((chat) => chat.chat_id), ['history', 'child']);
  assert.deepEqual(states.roots.archived.map((chat) => [chat.chat_id, chat.tree_has_children]), [['history', true]]);
  const sidebar = compile(`exports.load = ${expressions.get('refreshSidebarChats')};`, {}, {
    sidebarTaskIds: evaluate('sidebarTaskIds'), useKeyedPollingRefresh: (taskIds, load) => {
      assert.deepEqual(taskIds, ['active'], 'the selected board supplies sidebar roots in the same request');
      return load;
    },
    readSidebarChats: async (taskId, query) => {
      calls.push(`/api/tasks/${taskId}/chats?${query}`);
      return [{ chat_id: 'root', tree_has_children: true }];
    },
    chatRunStateArbiter: { reconcile: (rows) => rows },
    setSidebarRootsByTask: (update) => { states.roots = update(states.roots); },
    setSidebarErrorsByTask: (update) => { states.errors = update(states.errors); },
  }).load;
  await sidebar('active', new AbortController().signal);
  assert.deepEqual(calls, ['/api/tasks/archived/chats?view=board', '/api/tasks/active/chats?view=roots']);
  assert.deepEqual(states.roots.active, [{ chat_id: 'root', tree_has_children: true }]);
  scope.selection.chatId = 'history';
  assert.equal(evaluate('boardTaskId'), null, 'opening a Chat stops the full board poll');
  scope.chatsForTask = (task) => states.chats[task.task_id] ?? [];
  assert.equal(evaluate('activeChatRow').chat_id, 'history', 'the loaded archived Chat can open its history panel');
});

test('a deep link requests one root subtree and opens the complete path to the selected descendant', async () => {
  const file = ts.createSourceFile('tasks-view.tsx', read('app/tasks-view.tsx'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  let effect;
  function visit(node) {
    if (ts.isCallExpression(node) && node.expression.getText(file) === 'useEffect'
      && node.arguments[0]?.getText(file).includes("view: 'path'")) effect = node.arguments[0].getText(file);
    ts.forEachChild(node, visit);
  }
  visit(file);
  assert.ok(effect);
  const branch = gate();
  const calls = [];
  let expanded = {};
  const reveal = compile(`exports.reveal = ${effect};`, {}, {
    ...load('app/lib/taskChatSidebarTree.ts'),
    sidebarSelectionTaskId: 'task', selection: { chatId: 'grandchild' }, sidebarRootsLoaded: true,
    isSelectedSidebarRoot: false, isLocalSidebarSelection: false, selectedSidebarBranch: undefined,
    withBase: (path) => path,
    fetch: async (path) => {
      calls.push(path);
      return { ok: true, json: async () => ({ ok: true, rootChatId: 'root' }) };
    },
    loadSubtree: async (taskId, rootId) => {
      calls.push([taskId, rootId]);
      return branch.promise;
    },
    setExpandedSubagentParents: (update) => { expanded = update(expanded); },
  }).reveal;
  const cleanup = reveal();
  await flush();
  assert.deepEqual(calls, ['/api/tasks/task/chats?view=path&chatId=grandchild', ['task', 'root']]);
  assert.deepEqual(expanded, { root: true }, 'the root is open while loading, so a failure can show retry');
  branch.resolve([
    { chat_id: 'root', tree_parent_chat_id: null },
    { chat_id: 'child', tree_parent_chat_id: 'root' },
    { chat_id: 'grandchild', tree_parent_chat_id: 'child' },
  ]);
  await flush();
  assert.deepEqual(expanded, { root: true, child: true });
  assert.equal(calls.length, 2);
  cleanup();
});

test('the sidebar previews a branch after the first confirmation and waits for the second before deleting', async () => {
  const file = ts.createSourceFile('tasks-view.tsx', read('app/tasks-view.tsx'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  let callback;
  function visit(node) {
    if (ts.isVariableDeclaration(node) && node.name.getText(file) === 'deleteChat') {
      callback = node.initializer.arguments[0].getText(file);
    }
    ts.forEachChild(node, visit);
  }
  visit(file);
  const dialogs = [], calls = [], changes = [];
  const { confirmChatTreeDeletion } = load('app/lib/chatTreeDeletion.ts', { './basePath': { withBase: (path) => path } }, {
    fetch: async (url, options = {}) => {
      calls.push([url, options.method ?? 'GET', options.body]);
      return { ok: true, json: async () => options.method ? { ok: true, deletedChatIds: ['child', 'root'] }
        : { ok: true, count: 2, confirmation: 'confirmed-scope' } };
    },
  });
  const deleteChat = compile(`exports.deleteChat = ${callback};`, {}, {
    currentChatNavigation: { current: { selection: { chatId: 'child' }, selectTaskRoute: (taskId) => changes.push(taskId) } },
    confirmChatTreeDeletion,
    modal: { confirm: (dialog) => dialogs.push(dialog) }, message: { success: () => {}, error: assert.fail },
    setChatsByTask: () => {}, setSidebarRootsByTask: () => {},
    refreshSidebarAfterMutation: async (...args) => { changes.push(args); },
  }).deleteChat;
  deleteChat('task', { chat_id: 'root', title: 'Root' });
  assert.deepEqual(calls, []);
  await dialogs[0].onOk();
  assert.deepEqual(calls, [['/api/tasks/chat/root/deletion', 'GET', undefined]]);
  assert.match(dialogs[1].title, /2 条/);
  await dialogs[1].onOk();
  assert.deepEqual(calls[1], ['/api/tasks/chat/root', 'DELETE', JSON.stringify({ confirmation: 'confirmed-scope' })]);
  assert.deepEqual(changes, ['task', ['task', 'root', true, true]]);
});

test('requirement Chat deletion applies partially deleted descendants without clearing a surviving selection', async () => {
  const file = ts.createSourceFile('requirements-view.tsx', read('app/requirements-view.tsx'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  let callback, removeDeletedTaskChats;
  function visit(node) {
    if (ts.isVariableDeclaration(node) && node.name.getText(file) === 'deleteFeatureChat') {
      callback = node.initializer.arguments[0].getText(file);
    }
    if (ts.isFunctionDeclaration(node) && node.name?.getText(file) === 'removeDeletedTaskChats') removeDeletedTaskChats = node.getText(file);
    ts.forEachChild(node, visit);
  }
  visit(file);
  const makeTask = (...ids) => ({ chats: ids.map((chat_id) => ({ chat_id })) });
  const tasksByRequirementRef = { current: {
    1: { status: 'ready', tasks: [makeTask('root', 'child', 'leaf')] },
    2: { status: 'ready', tasks: [makeTask('leaf', 'unchanged')] },
  } };
  let selectedFeatureChat = { chatId: 'root', task: tasksByRequirementRef.current[1].tasks[0] };
  let selectedResourceChat = { chatId: 'leaf', task: tasksByRequirementRef.current[2].tasks[0] };
  const dialogs = [], calls = [], changes = [], errors = [];
  const withBase = (path) => `/weacon${path}`;
  const { confirmChatTreeDeletion } = load('app/lib/chatTreeDeletion.ts', { './basePath': { withBase } }, {
    fetch: async (url, { method = 'GET', body } = {}) => {
      calls.push([url, method, body]);
      return method === 'DELETE' ? { ok: false, json: async () => ({ ok: false, deletedChatIds: ['child', 'leaf'], error: '删除未完成' }) }
        : { ok: true, json: async () => ({ ok: true, count: 3, confirmation: 'confirmed-scope' }) };
    },
  });
  const deleteFeatureChat = compile(`${removeDeletedTaskChats}\nexports.deleteFeatureChat = ${callback};`, {}, {
    confirmChatTreeDeletion, withBase, teamId: 5, currentTeamRef: { current: 5 }, tasksByRequirementRef,
    window: { location: { pathname: '/weacon/requirements', search: '?requirement=2&chat=root&resourceChat=leaf&view=work' } },
    setTasksByRequirement: () => {},
    setSelectedFeatureChat: (next) => { selectedFeatureChat = next(selectedFeatureChat); },
    setSelectedResourceChat: (next) => { selectedResourceChat = next(selectedResourceChat); },
    loadRequirementTasks: async (id, force) => changes.push(['refresh', id, force]),
    router: { replace: (url) => changes.push(['route', url]) },
    modal: { confirm: (dialog) => dialogs.push(dialog) }, message: { success: assert.fail, error: (error) => errors.push(error) },
  }).deleteFeatureChat;
  deleteFeatureChat(1, 'root', null);
  await dialogs[0].onOk();
  assert.deepEqual(calls, [['/weacon/api/tasks/chat/root/deletion', 'GET', undefined]]);
  await dialogs[1].onOk();
  assert.deepEqual(calls[1], ['/weacon/api/tasks/chat/root', 'DELETE', JSON.stringify({ confirmation: 'confirmed-scope' })]);
  assert.deepEqual(tasksByRequirementRef.current[1].tasks, [makeTask('root')]);
  assert.deepEqual(tasksByRequirementRef.current[2].tasks, [makeTask('unchanged')]);
  assert.deepEqual(selectedFeatureChat, { chatId: 'root', task: makeTask('root') });
  assert.equal(selectedResourceChat, null);
  assert.deepEqual(changes, [['route', '/requirements?requirement=2&chat=root&view=work'], ['refresh', 1, true], ['refresh', 2, true]]);
  assert.deepEqual(errors, ['删除未完成']);
});

test('a confirmed deletion reports success only when every reviewed Chat and the requested root are returned', async () => {
  for (const deletedChatIds of [['child'], ['child', 'other']]) {
    const dialogs = [], errors = [], deleted = [];
    const { confirmChatTreeDeletion } = load('app/lib/chatTreeDeletion.ts', { './basePath': { withBase: (path) => path } }, {
      fetch: async (_url, options = {}) => ({ ok: true, json: async () => options.method
        ? { ok: true, deletedChatIds } : { ok: true, count: 2, confirmation: 'confirmed-scope' } }),
    });
    confirmChatTreeDeletion({ chatId: 'root', title: null,
      modal: { confirm: (dialog) => dialogs.push(dialog) }, message: { success: assert.fail, error: (error) => errors.push(error) },
      onDeleted: (ids) => deleted.push(...ids),
    });
    await dialogs[0].onOk();
    await dialogs[1].onOk();
    assert.deepEqual(deleted, deletedChatIds);
    assert.deepEqual(errors, ['删除结果未确认，请刷新后核对对话']);
  }
});
