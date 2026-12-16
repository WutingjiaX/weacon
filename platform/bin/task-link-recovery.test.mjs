import assert from 'node:assert/strict';
import test from 'node:test';
import ts from 'typescript';
import { compile, gate, read } from './polling-fixture.mjs';

const page = ts.createSourceFile('tasks-view.tsx', read('app/tasks-view.tsx'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const expressions = new Map();
function visit(node) {
  if (ts.isVariableDeclaration(node) && node.initializer) expressions.set(node.name.getText(page), node.initializer.getText(page));
  ts.forEachChild(node, visit);
}
visit(page);

function fixture(fetch) {
  const scope = {
    loading: false, selection: { taskId: 'archive', chatId: null }, deepLinkContext: null,
    tasksByAgent: {}, archivedTasksByAgent: {}, expandedArchivedAgents: {}, collapsedAgents: { box: true },
    expandedTasks: {}, taskLoadErrorsById: {},
    fetch, withBase: (url) => url, useMemo: (fn) => fn(),
    useKeyedPollingRefresh: (_keys, load) => load,
  };
  for (const name of ['TasksByAgent', 'ArchivedTasksByAgent', 'ExpandedArchivedAgents', 'CollapsedAgents', 'TaskLoadErrorsById']) {
    const key = name[0].toLowerCase() + name.slice(1);
    scope[`set${name}`] = (update) => { scope[key] = update(scope[key]); };
  }
  const evaluate = (name) => compile(`exports.value = ${expressions.get(name)};`, {}, scope).value;
  const render = () => {
    scope.loadedTasks = evaluate('loadedTasks');
    scope.missingTaskIds = evaluate('missingTaskIds');
    scope.localRightPanelTask = evaluate('localRightPanelTask');
    return evaluate('refreshMissingTask');
  };
  return { scope, evaluate, render };
}
const archivedTask = { task_id: 'archive', agent_id: 'box', workspace_kind: 'task', archived_at: '2026-11-16', repos: [] };
const response = (task = archivedTask) => ({ ok: true, json: async () => ({ ok: true, task }) });

test('a fresh archived board URL restores its Task, reveals its archive and starts Chat loading', async () => {
  const urls = [];
  const f = fixture(async (url) => { urls.push(url); return response(); });
  const load = f.render();
  assert.equal(f.scope.localRightPanelTask, null);
  assert.deepEqual(f.scope.missingTaskIds, ['archive']);
  await load('archive', new AbortController().signal);
  f.render();
  assert.deepEqual(urls, ['/api/tasks/archive'], 'only the exact Task is requested');
  assert.equal(f.scope.localRightPanelTask, archivedTask);
  assert.deepEqual(f.scope.missingTaskIds, []);
  assert.equal(f.scope.expandedArchivedAgents.box, true);
  assert.equal(f.scope.collapsedAgents.box, false);
  assert.equal(f.evaluate('showTaskWorkspace'), true);
  assert.deepEqual(f.evaluate('expandedTaskIds'), ['archive']);
});

test('recovery waits for normal lists and skips an already resolved canonical Chat Task', () => {
  const f = fixture(() => assert.fail('no request'));
  f.scope.loading = true;
  f.render(); assert.deepEqual(f.scope.missingTaskIds, []);
  f.scope.loading = false;
  f.scope.selection.chatId = 'chat';
  f.render(); assert.deepEqual(f.scope.missingTaskIds, [], 'wait for the Chat instead of requesting a potentially private Task');
  f.scope.deepLinkContext = { task: { task_id: 'old' }, chat: { chat_id: 'previous' } };
  f.render(); assert.deepEqual(f.scope.missingTaskIds, [], 'previous Chat metadata cannot authorize a Task lookup');
  f.scope.deepLinkContext = { task: archivedTask, chat: { chat_id: 'chat' } };
  f.render(); assert.deepEqual(f.scope.missingTaskIds, []);
  f.scope.deepLinkContext = { task: { task_id: 'related-source' }, chat: { chat_id: 'chat' } };
  f.render(); assert.deepEqual(f.scope.missingTaskIds, ['archive'], 'a related Chat still needs its parent Task to render');
});

test('a late aborted Task response cannot expand an archive or replace the current selection', async () => {
  const slow = gate();
  const f = fixture(() => slow.promise);
  const abort = new AbortController();
  const pending = f.render()('archive', abort.signal);
  abort.abort();
  f.scope.selection = { taskId: 'another', chatId: null };
  slow.resolve(response());
  await pending;
  f.render();
  assert.deepEqual(f.scope.archivedTasksByAgent, {});
  assert.deepEqual(f.scope.expandedArchivedAgents, {});
  assert.deepEqual(f.scope.taskLoadErrorsById, {});
  assert.deepEqual(f.scope.missingTaskIds, ['another']);
});

test('failed Task lookup exposes an error and a successful retry restores the board', async () => {
  let fail = true;
  const f = fixture(async () => fail ? { ok: false, json: async () => ({ ok: false, error: '无权访问' }) } : response());
  await f.render()('archive', new AbortController().signal);
  assert.equal(f.scope.taskLoadErrorsById.archive, '无权访问');
  assert.deepEqual(f.scope.archivedTasksByAgent, {});
  fail = false;
  await f.render()('archive', new AbortController().signal);
  f.render();
  assert.equal(f.scope.taskLoadErrorsById.archive, undefined);
  assert.equal(f.scope.localRightPanelTask, archivedTask);
});

test('Task lookup permits shared DevBox readers while rejecting logged-out, denied and missing Tasks', async () => {
  const file = ts.createSourceFile('route.ts', read('app/api/tasks/[taskId]/route.ts'), ts.ScriptTarget.Latest, true);
  const handler = file.statements.find((node) => ts.isFunctionDeclaration(node) && node.name.text === 'GET').getText(file);
  class AccessError extends Error { status = 403; }
  const scope = {
    identityOr401: () => ({ ssoId: 'shared-member' }),
    getTaskForViewer: async () => archivedTask,
    requireDevboxUse: async (id, user) => { assert.equal(id, 'box'); assert.equal(user.ssoId, 'shared-member'); },
    getTaskForManager: () => assert.fail('reads must not require management authority'),
    DevboxAccessError: AccessError, DevboxSharingError: class extends Error {},
    NextResponse: { json: (body, options) => Response.json(body, options) },
  };
  const get = () => compile(`${handler}; exports.get = GET;`, {}, scope).get(new Request('http://test'), { params: { taskId: 'archive' } });
  assert.equal((await (await get()).json()).task.task_id, 'archive');
  scope.requireDevboxUse = async () => { throw new AccessError('denied'); };
  assert.equal((await get()).status, 403);
  scope.getTaskForViewer = async () => null;
  assert.equal((await get()).status, 404);
  scope.identityOr401 = () => null;
  assert.equal((await get()).status, 401);
});
