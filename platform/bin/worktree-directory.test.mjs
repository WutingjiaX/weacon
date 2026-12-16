import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import ts from 'typescript';

function load(file, modules, fetch) {
  const exports = {};
  const code = ts.transpileModule(fs.readFileSync(new URL('../' + file, import.meta.url), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
  }).outputText;
  new Function('exports', 'require', 'fetch', code)(exports, (name) => {
    if (name === 'server-only') return {};
    assert.ok(Object.hasOwn(modules, name), `unexpected import ${name}`);
    return modules[name];
  }, fetch);
  return exports;
}

function reader(fetch) {
  return load('app/components/worktreeDirectory.ts', { '../lib/basePath': { withBase: (value) => '/weacon' + value } }, fetch).readWorktreeDirectory;
}

test('root listing drains all pages without recursion and waits for the last page before rendering', async () => {
  const entries = Array.from({ length: 1012 }, (_, index) => ({
    name: index < 10 ? `repo-${index}` : index === 10 ? '.env' : `file-${index}.txt`,
    type: index < 10 ? 'directory' : 'file',
  })).map((entry) => ({ ...entry, path: entry.name, relativePath: entry.name }));
  const calls = [];
  let release;
  const read = reader(async (raw) => {
    const url = new URL(raw, 'http://test');
    calls.push(url);
    assert.equal(url.pathname, '/weacon/api/tasks/task-a/files');
    assert.equal(url.searchParams.has('recursive'), false);
    assert.equal(url.searchParams.has('maxDepth'), false);
    assert.equal(url.searchParams.has('path'), false);
    const offset = Number(url.searchParams.get('cursor') ?? 0);
    if (offset === 1000) await new Promise((resolve) => { release = resolve; });
    return Response.json({ ok: true, entries: entries.slice(offset, offset + 500), truncated: offset < 1000,
      nextCursor: offset < 1000 ? String(offset + 500) : undefined });
  });
  let resolved = false;
  const pending = read('task-a').then((value) => { resolved = true; return value; });
  while (!release) await new Promise((resolve) => setImmediate(resolve));
  assert.equal(resolved, false);
  release();
  assert.deepEqual((await pending).entries, entries);
  assert.equal(calls.length, 3);
});

test('expanded directories preserve the exact path on every page and keep symlink metadata', async () => {
  const entries = [{ name: 'link', type: 'symlink', path: 'repo/ child /link', relativePath: 'link', symlinkAccessible: true, symlinkTargetType: 'directory' }];
  let count = 0;
  const read = reader(async (raw) => {
    const url = new URL(raw, 'http://test');
    assert.equal(url.searchParams.get('path'), 'repo/ child ');
    const cursor = url.searchParams.get('cursor');
    assert.equal(cursor, count++ === 0 ? null : 'opaque+/=');
    return Response.json({ ok: true, entries, truncated: !cursor, nextCursor: cursor ? undefined : 'opaque+/=' });
  });
  assert.deepEqual((await read('task-a', 'repo/ child ')).entries, entries);
  assert.equal(count, 2);
});

test('partial transport failure, unpageable truncation and repeated cursors never return an incomplete directory', async () => {
  let calls = 0;
  const read = reader(async () => ++calls === 1
    ? Response.json({ ok: true, entries: [{ path: 'repo' }], truncated: true, nextCursor: 'next' })
    : Response.json({ ok: false, error: 'offline' }, { status: 502 }));
  await assert.rejects(read('task-a'), /offline/);
  await assert.rejects(reader(async () => Response.json({ ok: true, truncated: true }))('task-a'), /未完整读取/);
  await assert.rejects(reader(async () => Response.json({ ok: true, nextCursor: 'same' }))('task-a'), /分页/);
});

test('directory membership changes restart pagination and discard entries from before deletion', async () => {
  const pages = [
    { entries: [{ path: 'deleted' }], directoryVersion: 'before', nextCursor: 'next', truncated: true },
    { entries: [], directoryVersion: 'after' },
    { entries: [{ path: 'surviving-last-file' }], directoryVersion: 'after' },
  ];
  const cursors = [];
  const read = reader(async (raw) => {
    cursors.push(new URL(raw, 'http://test').searchParams.get('cursor'));
    return Response.json({ ok: true, ...pages.shift() });
  });
  assert.deepEqual((await read('task-a')).entries, [{ path: 'surviving-last-file' }]);
  assert.deepEqual(cursors, [null, 'next', null]);
});

test('changes within one page retry, and a continuously changing directory fails instead of looping', async () => {
  let calls = 0;
  const read = reader(async () => { calls++; return Response.json({ ok: true, directoryChanged: true }); });
  await assert.rejects(read('task-a'), /持续变化/);
  assert.equal(calls, 3);
});

test('task files API lists one level, forwards pagination and preserves all entry kinds', async () => {
  const calls = [];
  const api = load('app/api/tasks/[taskId]/files/route.ts', {
    'node:path': path,
    'next/headers': { cookies: () => ({ get: () => ({ value: 'token' }) }) },
    'next/server': { NextResponse: Response },
    '@/module/auth': { SESSION_COOKIE_NAME: 'session', parseSession: () => ({ ssoId: 'owner' }) },
    '@/module/tasks/registry': { getTaskForViewer: async () => ({ task_id: 'task-a', agent_id: 'agent-a' }) },
    '@/module/tasks/access': {}, '@/module/tasks/read-worktree': {}, '@/module/agents/registry': {},
    '@/module/agents/access': { requireDevboxUse: async () => {} },
    '@/module/agents/file-resource': {},
    '@/app/lib/filePreview': {},
    '@/module/agents/files': { queryAgentFiles: async (_identity, _agent, query) => {
      calls.push(query);
      return { entries: ['directory', 'file', 'symlink'].map((type) => ({ type, relativePath: type, path: 'old' })),
        nextCursor: 'next', truncated: true };
    } },
  });
  const response = await api.GET(new Request('http://test/files?path=repo&recursive=true&maxDepth=50&cursor=page2'), { params: { taskId: 'task-a' } });
  assert.equal(response.status, 200);
  assert.deepEqual(calls, [{ path: 'tasks/task-a/worktree/repo', recursive: false, includeHidden: true, limit: 500, cursor: 'page2' }]);
  const body = await response.json();
  assert.deepEqual(body.entries.map((entry) => entry.path), ['repo/directory', 'repo/file', 'repo/symlink']);
  assert.equal(body.nextCursor, 'next');
});

test('shared observer listing forwards its cursor inside the task boundary', async () => {
  const { readWorktree } = load('module/tasks/read-worktree.ts', {
    'node:path': path,
    '../agents/registry': { dispatchAction: async (_agent, { payload }) => {
      assert.equal(payload.cursor, 'page2');
      assert.equal(payload.path, '~/.weacon/tasks/task-a/worktree/repo');
      assert.equal(payload.allowedRoot, '~/.weacon/tasks/task-a/worktree');
      return { ok: true, body: { ok: true, result: { kind: 'directory', entries: [{ name: 'a.txt', kind: 'file' }], nextCursor: 'page3', truncated: true, directoryVersion: 'version' } } };
    } },
  });
  const result = await readWorktree({ task_id: 'task-a', agent_id: 'agent-a' }, new Request('http://test/files?path=repo&cursor=page2'));
  const body = await result.json();
  assert.equal(body.entries[0].path, 'repo/a.txt');
  assert.equal(body.nextCursor, 'page3');
  assert.equal(body.directoryVersion, 'version');
});

test('worktree search starts at the worktree root and explicitly requests exhaustive scanning', async () => {
  const actions = [];
  const api = load('app/api/tasks/[taskId]/files/route.ts', {
    'node:path': path,
    'next/headers': { cookies: () => ({ get: () => ({ value: 'token' }) }) },
    'next/server': { NextResponse: Response },
    '@/module/auth': { SESSION_COOKIE_NAME: 'session', parseSession: () => ({ ssoId: 'owner' }) },
    '@/module/tasks/registry': { getTaskForViewer: async () => ({ task_id: 'task-a', agent_id: 'agent-a' }) },
    '@/module/tasks/access': {}, '@/module/tasks/read-worktree': {}, '@/module/agents/file-resource': {},
    '@/app/lib/filePreview': {},
    '@/module/agents/files': {},
    '@/module/agents/access': { requireDevboxUse: async () => {} },
    '@/module/agents/registry': { dispatchAction: async (_agent, action) => {
      actions.push(action); return { ok: true, actionId: 'action', body: { ok: true } };
    } },
  });
  const response = await api.POST(new Request('http://test/files', { method: 'POST', body: JSON.stringify({ query: 'Task', exclude: ['.git', 'node_modules'] }) }), { params: { taskId: 'task-a' } });
  assert.equal(response.status, 202);
  assert.equal(actions[0].type, 'file-search');
  assert.equal(actions[0].payload.path, 'tasks/task-a/worktree');
  assert.equal(actions[0].payload.exhaustive, true);
  assert.deepEqual(actions[0].payload.exclude, ['.git', 'node_modules']);
});

function directoryFixture() {
  const source = fs.readFileSync(new URL('../app/components/TaskRightPanel.tsx', import.meta.url), 'utf8');
  const start = source.indexOf('  const getDirectoryNodes =');
  const code = ts.transpile(source.slice(start, source.indexOf('\n  useEffect(', start)), { target: ts.ScriptTarget.ES2022 });
  const env = {
    useCallback: (callback) => callback,
    directoryCacheRef: { current: new Map() }, directoryRequestsRef: { current: new Map() }, pathTonesRef: { current: {} },
    nodesFromEntries: (entries) => entries,
    cacheDirectoryNodes: (cache, key, entries) => cache.set(key, entries),
    setLoadingDirectories: (update) => { env.loading = update(env.loading); }, loading: new Set(),
    refreshDirectoryNodes: load('app/components/fileTreeSearchModel.ts', {}).refreshDirectoryNodes,
    setNodes: (update) => { env.nodes = update(env.nodes); }, nodes: [],
  };
  let finish;
  let calls = 0;
  const paths = [];
  env.requestEntries = (path) => { calls++; paths.push(path); return new Promise((resolve, reject) => { finish = { resolve, reject }; }); };
  const handlers = new Function('env', `with (env) { ${code}; return { get: getDirectoryNodes, refresh: refreshDeletedDirectory }; }`)(env);
  return { env, ...handlers, paths,
    finish: () => finish, calls: () => calls };
}

test('directory loading is deduplicated, stays visible until completion, and caches complete children', async () => {
  const f = directoryFixture();
  const first = f.get('repo');
  const second = f.get('repo');
  assert.equal(f.calls(), 1);
  assert.equal(f.env.loading.has('repo'), true);
  assert.equal(f.env.directoryCacheRef.current.has('repo'), false);
  f.finish().resolve({ entries: [{ path: 'repo/file.txt' }] });
  assert.deepEqual(await first, await second);
  assert.equal(f.env.loading.size, 0);
  assert.deepEqual(await f.get('repo'), [{ path: 'repo/file.txt' }]);
  assert.equal(f.calls(), 1);
});

test('failed directory loads can retry and responses from before refresh cannot repopulate the cache', async () => {
  const f = directoryFixture();
  const failed = f.get('repo');
  f.finish().reject(new Error('offline'));
  await assert.rejects(failed, /offline/);
  assert.equal(f.env.loading.size, 0);
  assert.equal(f.env.directoryCacheRef.current.size, 0);
  const retry = f.get('repo');
  f.env.directoryRequestsRef.current = new Map();
  f.env.loading = new Set();
  f.finish().resolve({ entries: [{ path: 'repo/old.txt' }] });
  await retry;
  assert.equal(f.env.directoryCacheRef.current.size, 0);
  assert.equal(f.calls(), 2);
});

test('deletion waits out the old read then refetches only that directory without resurrecting deleted entries', async () => {
  const f = directoryFixture();
  const sibling = { path: 'other', fileType: 'directory', children: [{ path: 'other/file' }] };
  f.env.nodes = [{ path: 'repo', fileType: 'directory', children: [{ path: 'repo/deleted', fileType: 'file' }] }, sibling];
  const old = f.get('repo');
  const refresh = f.refresh('repo', 'repo/deleted');
  f.finish().resolve({ entries: [{ path: 'repo/deleted', fileType: 'file' }] });
  await old;
  while (f.calls() < 2) await new Promise((resolve) => setImmediate(resolve));
  f.finish().resolve({ entries: [{ path: 'repo/surviving', fileType: 'file' }] });
  await refresh;
  assert.deepEqual(f.paths, ['repo', 'repo']);
  assert.deepEqual(f.env.nodes[0].children.map((node) => node.path), ['repo/surviving']);
  assert.strictEqual(f.env.nodes[1], sibling);
});

test('an in-flight read of a deleted subtree cannot refill its cache after deletion refresh', async () => {
  const f = directoryFixture();
  f.env.nodes = [{ path: 'repo', fileType: 'directory', children: [{ path: 'repo/deleted', fileType: 'directory' }] }];
  const old = f.get('repo/deleted');
  const refresh = f.refresh('repo', 'repo/deleted');
  f.finish().resolve({ entries: [{ path: 'repo/deleted/old', fileType: 'file' }] });
  await old;
  while (f.calls() < 2) await new Promise((resolve) => setImmediate(resolve));
  f.finish().resolve({ entries: [] });
  await refresh;
  assert.deepEqual(f.paths, ['repo/deleted', 'repo']);
  assert.equal(f.env.directoryCacheRef.current.has('repo/deleted'), false);
  assert.deepEqual(f.env.nodes[0].children, []);
});

test('absolute-file requests reuse the owner resource reader and preserve JSON errors on async failure', async () => {
  const calls = [];
  let fail = false;
  const api = load('app/api/tasks/[taskId]/files/route.ts', {
    'node:path': path,
    'next/headers': { cookies: () => ({ get: () => ({ value: 'token' }) }) },
    'next/server': { NextResponse: Response },
    '@/module/auth': { SESSION_COOKIE_NAME: 'session', parseSession: () => ({ ssoId: 'owner' }) },
    '@/module/tasks/registry': { getTaskForViewer: async () => ({ task_id: 'task-a', agent_id: 'agent-a' }) },
    '@/module/tasks/access': {}, '@/module/tasks/read-worktree': {}, '@/module/agents/registry': {},
    '@/module/agents/access': { requireDevboxUse: async () => {}, requireDevboxOwner: async () => ({ owner_sso_id: 'owner' }) },
    '@/app/lib/filePreview': {}, '@/module/agents/files': {},
    '@/module/agents/file-resource': { readAgentFileResource: async (...args) => {
      calls.push(args);
      if (fail) throw new Error('resource unavailable');
      return Response.json({ ok: true });
    } },
  });
  const request = new Request('http://test/files?operation=preview-absolute&absolutePath=/tmp/file.png');
  assert.equal((await api.GET(request, { params: { taskId: 'task-a' } })).status, 200);
  assert.deepEqual(calls[0].slice(1), ['owner', 'agent-a', '/tmp/file.png', 'preview-absolute', {
    allowReverse: true, includeEditVersion: true,
  }]);
  fail = true;
  const response = await api.GET(request, { params: { taskId: 'task-a' } });
  assert.equal(response.status, 502);
  assert.equal((await response.json()).error, 'resource unavailable');
});

test('only the DevBox owner can save an absolute path from the Task file API', async () => {
  const calls = [];
  let isOwner = true;
  let conflict = false;
  const version = 'a'.repeat(64);
  const nextVersion = 'b'.repeat(64);
  const api = load('app/api/tasks/[taskId]/files/route.ts', {
    'node:path': path,
    'next/headers': { cookies: () => ({ get: () => ({ value: 'token' }) }) },
    'next/server': { NextResponse: Response },
    '@/module/auth': { SESSION_COOKIE_NAME: 'session', parseSession: () => ({ ssoId: 'task-creator' }) },
    '@/module/tasks/access': { getTaskForManager: async () => ({ task_id: 'task-a', agent_id: 'agent-a' }) },
    '@/module/tasks/registry': {}, '@/module/tasks/read-worktree': {}, '@/module/agents/registry': {},
    '@/module/agents/access': { requireDevboxUse: async () => {}, requireDevboxOwner: async () => {
      if (!isOwner) throw Object.assign(new Error('DevBox 不存在'), { status: 404 });
      return { owner_sso_id: 'device-owner' };
    } },
    '@/app/lib/filePreview': {}, '@/module/agents/file-resource': {},
    '@/module/agents/files': { updateAgentTextFile: async (...args) => {
      calls.push(args);
      if (conflict) throw Object.assign(new Error('文件已变更'), { status: 409 });
      return { saved: true, editVersion: nextVersion };
    }, writeAgentTextFile: async (...args) => {
      calls.push(args);
      return { saved: true };
    } },
  });
  const save = (body) => api.PUT(new Request('http://test/files', { method: 'PUT', body: JSON.stringify(body) }), { params: { taskId: 'task-a' } });
  const absolute = { absolutePath: '/tmp/notes ', content: 'new text', editVersion: version };
  assert.equal((await save({ ...absolute, editVersion: undefined })).status, 400);
  const response = await save(absolute);
  assert.equal(response.status, 200);
  assert.equal((await response.json()).editVersion, nextVersion);
  assert.deepEqual(calls, [['device-owner', 'agent-a', '/tmp/notes ', 'new text', version]]);
  conflict = true;
  assert.equal((await save(absolute)).status, 409);
  isOwner = false;
  assert.equal((await save(absolute)).status, 404);
  assert.equal(calls.length, 2);
  assert.equal((await save({ path: 'repo/file.txt', content: 'worktree' })).status, 200);
  assert.deepEqual(calls.at(-1), [{ ssoId: 'task-creator' }, 'agent-a', '~/.weacon/tasks/task-a/worktree/repo/file.txt', 'worktree', '~/.weacon/tasks/task-a/worktree']);
});

test('absolute breadcrumbs list one directory per request and check device ownership before reading and returning paths', async () => {
  const calls = [];
  let ownershipChecks = 0;
  let revokeOn = Infinity;
  const api = load('app/api/tasks/[taskId]/files/route.ts', {
    'node:path': path,
    'next/headers': { cookies: () => ({ get: () => ({ value: 'token' }) }) },
    'next/server': { NextResponse: Response },
    '@/module/auth': { SESSION_COOKIE_NAME: 'session', parseSession: () => ({ ssoId: 'owner' }) },
    '@/module/tasks/registry': { getTaskForViewer: async () => ({ task_id: 'task-a', agent_id: 'agent-a' }) },
    '@/module/tasks/access': {}, '@/module/tasks/read-worktree': {}, '@/module/agents/registry': {},
    '@/module/agents/access': { requireDevboxUse: async () => {}, requireDevboxOwner: async () => {
      if (++ownershipChecks >= revokeOn) throw Object.assign(new Error('DevBox 不存在'), { status: 404 });
      return { owner_sso_id: 'owner' };
    } },
    '@/app/lib/filePreview': {}, '@/module/agents/file-resource': {},
    '@/module/agents/files': { readAgentFileDirectory: async (...args) => {
      calls.push(args);
      return { kind: 'directory', entries: [{ name: 'report.txt', kind: 'file' }],
        nextCursor: 'next', truncated: true, directoryVersion: 'v1' };
    } },
  });
  const request = new Request('http://test/files?operation=list-absolute&absolutePath=%2Ftmp%2Freport%20&cursor=next');
  const response = await api.GET(request, { params: { taskId: 'task-a' } });
  assert.equal(response.status, 200);
  assert.deepEqual((await response.json()).entries, [
    { name: 'report.txt', type: 'file', path: '/tmp/report /report.txt', relativePath: 'report.txt' },
  ]);
  assert.deepEqual(calls.splice(0), [['owner', 'agent-a', '/tmp/report ', 'next']]);

  const read = reader(async (url) => api.GET(new Request(new URL(url, 'http://test')), { params: { taskId: 'task-a' } }));
  revokeOn = ownershipChecks + 2;
  await assert.rejects(read('task-a', '/tmp/report '), /DevBox 不存在/);
  assert.deepEqual(calls, [['owner', 'agent-a', '/tmp/report ', undefined]]);
  await assert.rejects(read('task-a', '/tmp/report '), /DevBox 不存在/);
  assert.equal(calls.length, 1);

  const pages = [];
  await reader(async (raw) => {
    const params = new URL(raw, 'http://test').searchParams;
    pages.push(params.get('cursor'));
    assert.equal(params.get('operation'), 'list-absolute');
    assert.equal(params.get('absolutePath'), '/tmp/report ');
    return Response.json({ ok: true, directoryVersion: 'v1', entries: [], nextCursor: pages.length === 1 ? 'next' : undefined });
  })('task-a', '/tmp/report ');
  assert.deepEqual(pages, [null, 'next']);
});
