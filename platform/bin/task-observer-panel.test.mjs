import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import ts from 'typescript';

function load(file, modules) {
  const exports = {};
  const code = ts.transpileModule(readFileSync(new URL('../' + file, import.meta.url), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
  }).outputText;
  new Function('exports', 'require', code)(exports, (name) => {
    if (name === 'server-only') return {};
    assert.ok(Object.hasOwn(modules, name), `unexpected import ${name}`);
    return modules[name];
  });
  return exports;
}
const task = { task_id: 'task-a', agent_id: 'agent-a', repos: [{ name: 'repo' }] };

test('shared worktree reads pin realpath boundary and reject absolute/escaping operations before dispatch', async () => {
  const calls = [];
  const { readWorktree } = load('module/tasks/read-worktree.ts', {
    'node:path': path,
    '../agents/registry': { dispatchAction: async (agent, action) => {
      calls.push({ agent, action });
      return { ok: true, body: { ok: true, result: { kind: 'file', content: 'hello', size: 5 } } };
    } },
  });
  const req = (params) => new Request('http://test/files?' + new URLSearchParams(params));
  const response = await readWorktree(task, req({ operation: 'read', path: 'repo/a.ts' }));
  assert.equal(response.status, 200);
  assert.equal((await response.json()).readOnly, true);
  assert.deepEqual(calls[0], { agent: 'agent-a', action: { type: 'file-read', payload: {
    cursor: undefined, path: '~/.weacon/tasks/task-a/worktree/repo/a.ts', allowedRoot: '~/.weacon/tasks/task-a/worktree',
  } } });
  for (const params of [{ operation: 'read-absolute', absolutePath: '/etc/passwd' }, { path: '../task-b' }, { path: '/etc/passwd' }, { path: 'repo\\a' }, { operation: 'search-status', actionId: 'other-task' }]) {
    assert.ok((await readWorktree(task, req(params))).status >= 400);
  }
  assert.equal(calls.length, 1);
});

test('observer script and hook reads work but every execution mutation remains owner scoped', async () => {
  const calls = [];
  const modules = {
    '../agents/registry': { dispatchAction: async (_agent, action) => {
      calls.push(action); return { ok: true, body: { ok: true, result: {} } };
    }, recordActionOutcome: async () => assert.fail('read must not produce execution outcome') },
    './registry': { getTaskForViewer: async () => task, getTask: async () => null },
  };
  const scripts = load('module/tasks/scripts.ts', modules);
  for (const op of ['list', 'logs']) await scripts.dispatchTaskScript('observer', 'task-a', op, { taskId: 'forged' });
  for (const op of ['start', 'stop', 'restart']) await assert.rejects(scripts.dispatchTaskScript('observer', 'task-a', op));
  const hooks = load('module/tasks/automations.ts', { ...modules,
    'node:crypto': { randomUUID: () => 'test-action' },
    '../user-bot-gateway/group-initialization-store': { registerGroupSetupAction: async () => {} },
    '../user-bot-gateway/worktree-setup-card': { updateGroupWorktreeSetupCard: async () => {} },
  });
  await hooks.listTaskAutomations('observer', 'task-a');
  await assert.rejects(hooks.rescanTaskAutomations('observer', 'task-a'));
  await assert.rejects(hooks.retryTaskAutomation('observer', 'task-a', 'step'));
  await assert.rejects(hooks.cancelTaskAutomation('observer', 'task-a'));
  assert.deepEqual(calls.map((call) => call.type), ['task-script-list', 'task-script-logs', 'task-automation-list']);
  assert.ok(calls.every((call) => call.payload.taskId === 'task-a'));
});

test('observer Git queries validate task/agent/repository and never fetch remote refs', async () => {
  const calls = [];
  const git = load('module/agents/git.ts', {
    '../tasks/registry': { getTaskForViewer: async (_actor, id) => id === 'task-a' ? task : null },
    './access': { requireDevboxUse: async () => assert.fail('viewer must not require machine access') },
    './registry': { dispatchAction: async (_agent, action) => {
      calls.push(action); return { ok: true, body: { ok: true, result: { repositories: [] } } };
    } },
  });
  const access = { taskViewer: { ssoId: 'observer' } };
  await git.queryTaskGit(access, 'agent-a', 'task-a', ['repo'], true);
  assert.equal(calls[0].payload.refreshRemote, false);
  await assert.rejects(git.queryTaskGit(access, 'agent-b', 'task-a', ['repo']));
  await assert.rejects(git.queryTaskGitDiff(access, 'agent-a', 'task-a', 'secret', 'a'));
  await assert.rejects(git.queryTaskGit(access, 'agent-a', 'missing', ['repo']));
  assert.equal(calls.length, 1);
});

test('Git API keeps healthy repository results when another registered checkout is missing', async () => {
  const workspace = {
    ...task,
    worktree_status: 'ready',
    viewer_access: 'observer',
    repos: [
      { name: 'repo', targetPath: './sources/repo' },
      { name: 'missing', targetPath: './sources/missing' },
    ],
  };
  const results = {
    summary: { name: 'repo', branch: 'weacon/task-a', files: [] },
    status: { name: 'repo', files: [{ path: 'main.ts', status: 'M', additions: null, deletions: null }] },
    'remote-status': { name: 'repo', remoteSynced: true, remoteSyncing: false },
  };
  const repositoryError = { name: 'missing', error: '工作区目录不存在' };
  let outcome = 'partial';
  const getTaskForViewer = async () => workspace;
  const git = load('module/agents/git.ts', {
    '../tasks/registry': { getTaskForViewer },
    './access': { requireDevboxUse: async () => assert.fail('observer cannot require machine access') },
    './registry': { dispatchAction: async (_agent, { payload }) => {
      assert.equal(payload.refreshRemote, false);
      assert.deepEqual(payload.repos, ['repo', 'missing']);
      if (outcome === 'offline') return { ok: false, status: 503, body: { error: 'DevBox offline' } };
      return { ok: true, body: { ok: true, result: {
        repositories: outcome === 'missing' ? [] : [results[payload.operation]],
        ...(outcome === 'legacy' ? {} : { repositoryErrors: [repositoryError] }),
      } } };
    } },
  });
  const api = load('app/api/tasks/[taskId]/git/route.ts', {
    'next/headers': { cookies: () => ({ get: () => ({ value: 'token' }) }) },
    'next/server': { NextResponse: Response },
    '@/module/auth': { SESSION_COOKIE_NAME: 'session', parseSession: () => ({ ssoId: 'observer' }) },
    '@/module/agents/git': git,
    '@/module/agents/access': { canUseDevbox: async () => false },
    '@/module/tasks/registry': { getTaskForViewer },
  });
  const query = (search = '') => api.GET(new Request('http://test/git' + search), { params: { taskId: 'task-a' } });
  const errors = [{ ...repositoryError, workspacePath: './sources/missing' }];
  for (const operation of Object.keys(results)) {
    const response = await query(`?operation=${operation}`);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), {
      ok: true,
      repositories: [{ ...results[operation], workspacePath: './sources/repo' }],
      repositoryErrors: errors,
    });
  }
  outcome = 'missing';
  assert.deepEqual(await (await query()).json(), { ok: true, repositories: [], repositoryErrors: errors });
  outcome = 'legacy';
  assert.deepEqual(await (await query()).json(), {
    ok: true,
    repositories: [{ ...results.summary, workspacePath: './sources/repo' }],
  });
  outcome = 'offline';
  const response = await query();
  assert.equal(response.status, 502);
  assert.deepEqual(await response.json(), { ok: false, error: 'DevBox offline' });
});

test('shared requirement returns only the bound requirement and its field schema', async () => {
  const queries = [];
  let loggedIn = true;
  const api = load('app/api/tasks/[taskId]/requirement/route.ts', {
    'next/headers': { cookies: () => ({ get: () => ({ value: 'token' }) }) },
    'next/server': { NextResponse: Response },
    '@/module/auth': { SESSION_COOKIE_NAME: 'session', parseSession: () => loggedIn ? { ssoId: 'observer' } : null },
    '@/module/tasks/registry': { getTaskForViewer: async () => ({ ...task, requirement_id: 42 }) },
    '@/module/rds': { queryOneWeaconRow: async (sql, params) => {
      queries.push({ sql, params });
      return queries.length === 1 ? { id: 42, team_id: 7, name: 'Bound requirement' } : { requirement_association_fields: [] };
    } },
  });
  const response = await api.GET(new Request('http://test'), { params: { taskId: 'task-a' } });
  assert.equal((await response.json()).requirement.id, 42);
  assert.deepEqual(queries.map((query) => query.params), [[42], [7]]);
  assert.ok(queries.every((query) => !query.sql.includes('system_prompt')));
  loggedIn = false;
  assert.equal((await api.GET(new Request('http://test'), { params: { taskId: 'task-a' } })).status, 401);
  assert.equal(queries.length, 2);
});

test('direct observer file writes are denied before dispatch even when the task is visible', async () => {
  let reads = 0;
  let writes = 0;
  const api = load('app/api/tasks/[taskId]/files/route.ts', {
    'node:path': path,
    'next/headers': { cookies: () => ({ get: () => ({ value: 'token' }) }) },
    'next/server': { NextResponse: Response },
    '@/module/auth': { SESSION_COOKIE_NAME: 'session', parseSession: () => ({ ssoId: 'observer' }) },
    '@/module/tasks/registry': { getTaskForViewer: async () => ({ ...task, viewer_access: 'observer' }) },
    '@/module/tasks/access': { getTaskForManager: async () => { throw Object.assign(new Error('只读'), { status: 403 }); } },
    '@/module/tasks/read-worktree': { readWorktree: async () => { reads++; return Response.json({ ok: true }); } },
    '@/module/agents/file-resource': {},
    '@/app/lib/filePreview': {},
    '@/module/agents/files': { writeAgentTextFile: async () => { writes++; } },
    '@/module/agents/registry': { dispatchAction: async () => { writes++; } },
    '@/module/agents/access': { canUseDevbox: async () => false, requireDevboxUse: async () => { throw Object.assign(new Error('只读'), { status: 403 }); } },
  });
  const params = { params: { taskId: 'task-a' } };
  assert.equal((await api.GET(new Request('http://test/files'), params)).status, 200);
  for (const method of ['PUT', 'PATCH', 'POST']) {
    const response = await api[method](new Request('http://test/files', { method, body: JSON.stringify({ path: 'repo/a', content: 'overwrite', operation: 'delete' }) }), params);
    assert.ok(response.status >= 400);
  }
  assert.equal(reads, 1);
  assert.equal(writes, 0);
});
