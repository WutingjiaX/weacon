import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import ts from 'typescript';

function load(file, modules = {}) {
  const exports = {};
  const source = readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
  const code = ts.transpileModule(source, { compilerOptions: {
    module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022,
  } }).outputText;
  new Function('exports', 'require', code)(exports, (name) => modules[name] ?? {});
  return exports;
}

function runtimeFixture(snapshot, available = true) {
  const queries = [];
  const registry = load('module/tasks/registry.ts', {
    '../rds/schema': { ensureAgentRuntimeSchema: async () => {}, ensureAgentRuntimeSnapshotSchema: async () => {
      if (!available) throw new Error('requires migration 063');
    } },
    './session-state-store.mjs': { createSessionStateStore: () => ({}) },
    '../rds': {
      queryOneWeaconRow: async (sql, args) => { queries.push({ sql, args }); return snapshot; },
      queryWeaconRows: async (sql, args) => { queries.push({ sql, args }); return []; },
    },
  });
  return { registry, queries };
}

test('Chat deep links use exactly the existing list lease projection', async () => {
  const f = runtimeFixture({ running: 1, run_state: 'running' });
  assert.deepEqual(await f.registry.getChatRuntimeSnapshot('shared-chat'), { running: true, run_state: 'running' });
  await f.registry.listChats('owner', 'task');
  const projection = (sql) => sql.slice(sql.indexOf('CASE\n', sql.indexOf('SELECT')), sql.indexOf('AS running') + 'AS running'.length)
    .replace(/\s+/g, ' ');
  // listChats has preceding CASEs for collaboration; compare the runtime CASE.
  const lease = (sql) => projection(sql.slice(sql.indexOf('CASE\n', sql.indexOf('AS collaborator_sso_id') >= 0 ? sql.indexOf('AS collaborator_sso_id') : 0)));
  assert.equal(lease(f.queries[0].sql), lease(f.queries[1].sql));
  assert.deepEqual(f.queries[0].args, ['shared-chat']);
  assert.match(f.queries[0].sql, /CURRENT_TIMESTAMP - INTERVAL 30 SECOND/);
});

test('snapshot preserves stale, idle and numeric SQL boolean meanings', async () => {
  for (const [row, expected] of [
    [{ running: 0, run_state: 'stale' }, { running: false, run_state: 'stale' }],
    [{ running: 0, run_state: 'idle' }, { running: false, run_state: 'idle' }],
    [null, { running: false, run_state: 'idle' }],
  ]) assert.deepEqual(await runtimeFixture(row).registry.getChatRuntimeSnapshot('chat'), expected);
});

test('pre-063 links retain their default without querying unavailable runtime columns', async () => {
  const f = runtimeFixture(null, false);
  assert.deepEqual(await f.registry.getChatRuntimeSnapshot('chat'), { running: false, run_state: 'idle' });
  assert.equal(f.queries.length, 0);
});

function routeFixture(runtime = { running: true, run_state: 'running' }, {
  loggedIn = true, authorized = true, actor = 'outside-team', kind = 'task-chat', treePath = null,
  provider = 'codex', sessionId = 'native-session', archivedAt = null,
} = {}) {
  let snapshotReads = 0;
  let pathReads = 0;
  const route = load('app/api/tasks/chat/[chatId]/route.ts', {
    'next/server': { NextResponse: { json: (body, options) => Response.json(body, options) } },
    'next/headers': { cookies: () => ({ get: () => loggedIn ? { value: 'session' } : undefined }) },
    '@/module/auth': { parseSession: () => ({ ssoId: actor }) },
    '@/module/local-chats/tree-path': { getLocalChatTreePath: async (owner, chatId) => {
      assert.equal(owner, 'owner'); assert.equal(chatId, 'chat'); pathReads++; return treePath;
    } },
    '@/module/tasks/registry': {
      getChatForViewer: async (viewer, chatId) => {
        assert.equal(viewer, actor); assert.equal(chatId, 'chat');
        return authorized ? { chat_id: 'chat', task_id: 'task', owner_sso_id: 'owner', provider, viewer_access: 'observer',
          chat_kind: kind,
          allow_shared_continue: true, session_id: sessionId, settings_json: { secret: 'private' } } : null;
      },
      getTaskForViewer: async () => ({ task_id: 'task', repos: [], agent_id: 'private-agent', description: 'private-description', archived_at: archivedAt }),
      getChatRuntimeSnapshot: async (chatId) => { assert.equal(chatId, 'chat'); snapshotReads++; return runtime; },
    },
  });
  return { get: () => route.GET(new Request('http://test/chat'), { params: { chatId: 'chat' } }),
    reads: () => snapshotReads, pathReads: () => pathReads };
}

test('only the owner of a visible local Chat receives its tree path; history stays read-only', async () => {
  const treePath = { agentId: 'agent', folderId: 'folder', taskId: 'task', chatId: 'chat' };
  for (const [actor, kind, path, expected] of [
    ['owner', 'local-chat', treePath, treePath], ['outside-team', 'local-chat', treePath, undefined],
    ['owner', 'local-chat', null, undefined], ['owner', 'task-chat', treePath, undefined],
  ]) {
    const f = routeFixture(undefined, { actor, kind, treePath: path });
    const response = await f.get();
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.deepEqual(body.localTreePath, expected);
    assert.equal(f.pathReads(), Number(actor === 'owner' && kind === 'local-chat'));
    if (kind === 'local-chat') assert.equal(body.readOnly, true);
  }
});

test('authorized cross-team sharing GET returns live runtime without leaking private settings', async () => {
  for (const runtime of [{ running: true, run_state: 'running' }, { running: false, run_state: 'stale' }, { running: false, run_state: 'idle' }]) {
    const f = routeFixture(runtime);
    const response = await f.get();
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.readOnly, false);
    assert.equal(body.chat.running, runtime.running);
    assert.equal(body.chat.run_state, runtime.run_state);
    assert.equal(body.chat.session_id, 'native-session');
    assert.doesNotMatch(JSON.stringify(body), /private-description|settings_json|secret/);
    assert.equal(body.task.agent_id, 'private-agent');
    assert.equal(f.reads(), 1);
  }
});

test('Chat metadata exposes the current native session for all five providers, including unstarted chats', async () => {
  for (const provider of ['claude-code', 'codex', 'traex', 'pi', 'dsh']) {
    for (const sessionId of [null, `${provider}-native-id`]) {
      const response = await routeFixture(undefined, { provider, sessionId }).get();
      const body = await response.json();
      assert.equal(body.chat.provider, provider);
      assert.equal(body.chat.session_id, sessionId);
      assert.notEqual(body.chat.session_id, body.chat.chat_id);
    }
  }
});

test('archived Chat deep links remain readable and read-only for owners and shared viewers', async () => {
  for (const actor of ['owner', 'outside-team']) {
    const response = await routeFixture(undefined, { actor, archivedAt: '2026-11-16' }).get();
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.chat.session_id, 'native-session');
    assert.equal(body.task.archived_at, '2026-11-16');
    assert.equal(body.readOnly, true, 'shared continuation cannot override archival');
  }
});

test('runtime snapshot is read only after existing Chat authentication and authorization', async () => {
  for (const [options, status] of [[{ loggedIn: false }, 401], [{ authorized: false }, 404]]) {
    const f = routeFixture(undefined, options);
    assert.equal((await f.get()).status, status);
    assert.equal(f.reads(), 0);
  }
});

function panelEffect(file, marker, scope) {
  const source = readFileSync(new URL(`../app/${file}`, import.meta.url), 'utf8');
  const ast = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  let callback;
  function walk(node) {
    if (ts.isCallExpression(node) && node.expression.getText(ast) === 'useEffect'
      && node.arguments[0]?.getText(ast).includes(marker)) callback = node.arguments[0].getText(ast);
    ts.forEachChild(node, walk);
  }
  walk(ast);
  assert.ok(callback, `missing ${marker} effect`);
  const exports = {};
  const compiled = ts.transpileModule(`exports.run = ${callback};`, { compilerOptions: {
    target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS,
  } }).outputText;
  new Function('exports', ...Object.keys(scope), compiled)(exports, ...Object.values(scope));
  return exports.run;
}

for (const panel of ['tasks-claude-chat-panel.tsx', 'tasks-app-server-chat-panel.tsx']) {
  test(`${panel}: an initially running snapshot restores an already pending question`, async () => {
    const pending = { requestId: 'question', type: 'ask-user-question', questions: [{ question: '继续吗？' }] };
    const events = [];
    const effect = panelEffect(panel, 'const body = interaction.snapshot', {
      interaction: { snapshot: { ok: true, active: true, pending } }, readOnly: false,
      running: true, awaitingUser: false, receivedOrder: { current: 1 },
      setEvents: (update) => { events.splice(0, events.length, ...update(events)); },
      mergeEvents: (previous, incoming) => [...previous, ...incoming],
    });
    effect();
    assert.equal(events[0].stage, 'interaction-request');
    assert.equal(events[0].payload.interaction.requestId, pending.requestId);
  });

  test(`${panel}: polled running-to-idle reconciles native history after a missed terminal SSE`, () => {
    let refreshes = 0, running;
    const previousInitialRunning = { current: true }, floor = { current: 0 };
    const effect = panelEffect(panel, 'const finishedSinceLastSync', {
      initialRunning: false, initialRunState: 'idle', previousInitialRunning,
      setRunning: (value) => { running = value; }, setStale() {}, setStopping() {}, setResponseReady() {}, setBackgroundTasks() {},
      historyReconcileFloor: floor, receivedOrder: { current: 42 },
      setHistoryRefreshVersion: (update) => { refreshes = update(refreshes); },
    });
    effect();
    assert.equal(running, false);
    assert.equal(previousInitialRunning.current, false);
    assert.equal(floor.current, 42);
    assert.equal(refreshes, 1);
  });
}

test('the newer runtime source drives both panels independently from canonical permissions', () => {
  const source = readFileSync(new URL('../app/tasks-view.tsx', import.meta.url), 'utf8');
  const ast = ts.createSourceFile('tasks-view.tsx', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  let expression, runtimeExpression, taskIdExpression, taskExpression, managesExpression;
  function walk(node) {
    if (ts.isVariableDeclaration(node) && node.name.getText(ast) === 'managesChatTask') managesExpression = node.initializer.getText(ast);
    if (ts.isVariableDeclaration(node) && node.name.getText(ast) === 'activeChat') expression = node.initializer.getText(ast);
    if (ts.isVariableDeclaration(node) && node.name.getText(ast) === 'activeChatRuntime') runtimeExpression = node.initializer.getText(ast);
    if (ts.isVariableDeclaration(node) && node.name.getText(ast) === 'activeChatTaskId') taskIdExpression = node.initializer.getText(ast);
    if (ts.isVariableDeclaration(node) && node.name.getText(ast) === 'activeChatTask') taskExpression = node.initializer.getText(ast);
    ts.forEachChild(node, walk);
  }
  walk(ast);
  assert.ok(expression);
  const names = ['rightPanelTask', 'activeChatRow', 'localRightPanelTask', 'managesActiveTask', 'activeChatLinkAccess', 'activeChatAllowsSharedContinue', 'activeChatInitiatedByViewer', 'activeChatOperableFromLink', 'teamSpace', 'selectChatRuntime'];
  const compiled = ts.transpileModule(`const loadedTasks = rightPanelTask ? [rightPanelTask] : [];
    const activeChatTaskId = ${taskIdExpression}; const activeChatTask = ${taskExpression};
    const agents = localRightPanelTask ? [{ ...localRightPanelTask, access_role: 'owner' }] : [];
    const managesChatTask = ${managesExpression}; const activeChatRuntime = ${runtimeExpression}; const result = ${expression}; return result;`, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  const select = new Function(...names, compiled);
  const { selectChatRuntime } = load('app/tasks-chat-run-state.ts');
  for (const state of ['running', 'stale', 'idle']) {
    const result = select({ task_id: 'task', repos: [] }, { chat_id: 'chat', provider: 'codex', run_state: state === 'idle' ? 'running' : 'idle' },
      { agent_id: 'agent' }, false, { chat: { run_state: state, runtimeObservedOrder: 2 }, readOnly: false }, true, false, true, { user: { id: 'guest' } }, selectChatRuntime);
    assert.equal(result.initialRunState, state);
    assert.equal(result.initialRunning, state !== 'idle');
  }
  const freshTree = { chat_id: 'chat', provider: 'codex', running: false, run_state: 'idle', runtimeObservedOrder: 3 };
  const oldCanonical = { chat: { run_state: 'running', runtimeObservedOrder: 1 }, readOnly: true };
  const treeResult = select({ task_id: 'task', repos: [] }, freshTree, { agent_id: 'agent' }, false, oldCanonical, false, false, false,
    { user: { id: 'guest' } }, selectChatRuntime);
  assert.equal(treeResult.initialRunning, false);
  assert.equal(treeResult.initialRunState, 'idle');
  assert.equal(treeResult.readOnly, true, 'runtime freshness never replaces canonical permissions');
  const openedBeforeInitialization = select({ task_id: 'task', repos: [] }, { ...freshTree, session_id: null }, { agent_id: 'agent' }, true,
    { chat: { ...oldCanonical.chat, session_id: 'native-session' }, readOnly: false }, false, false, false,
    { user: { id: 'owner' } }, selectChatRuntime);
  assert.equal(openedBeforeInitialization.sessionId, 'native-session');
  for (const [task, access] of [
    [{ task_id: 'task', repos: [], archived_at: '2026-11-16' }, null],
    [{ task_id: 'task', repos: [] }, { readOnly: true, chat: freshTree }],
  ]) {
    const archivedResult = select(task, freshTree, task, true, access, true, true, true,
      { user: { id: 'owner' } }, selectChatRuntime);
    assert.equal(archivedResult.readOnly, true, 'the owner also sees archived history in read-only mode');
  }
  for (const archivedAt of [null, '2026-11-16']) {
    const parent = { task_id: 'parent', repos: [], archived_at: archivedAt ? null : '2026-11-16' };
    const sourceTask = { task_id: 'source', name: 'Source Task', agent_id: 'source-box', repos: [{ name: 'source-repo' }], archived_at: archivedAt };
    const chat = { ...freshTree, task_id: 'source' };
    const result = select(parent, chat, parent, true, { task: sourceTask, chat, readOnly: Boolean(archivedAt) },
      true, true, true, { user: { id: 'owner' } }, selectChatRuntime);
    assert.equal(result.taskId, 'source');
    assert.equal(result.agentId, 'source-box');
    assert.equal(result.taskName, 'Source Task');
    assert.deepEqual(result.repos, ['source-repo']);
    assert.equal(result.readOnly, Boolean(archivedAt), 'source archival, not parent archival, controls continuation');
  }
  const unknownSource = select({ task_id: 'parent', repos: [], archived_at: '2026-11-16' },
    { ...freshTree, session_task_id: 'unknown' }, null, true, null, true, true, true,
    { user: { id: 'owner' } }, selectChatRuntime);
  assert.equal(unknownSource.readOnly, true, 'unknown source permissions remain read-only until resolved');
  assert.match(source, /recordChatLinkRunState\(chatId, running\)/);
  for (const panel of ['ClaudeChatPanel', 'AppServerChatPanel']) {
    assert.match(source, new RegExp(`<${panel}[\\s\\S]*?initialRunning=\\{activeChat.initialRunning\\}[\\s\\S]*?initialRunState=\\{activeChat.initialRunState\\}`));
  }
});
