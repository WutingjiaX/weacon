import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import ts from 'typescript';
import * as jsx from 'react/jsx-runtime';
import { rankSkills } from '../app/lib/skillSearch.mjs';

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

class DevboxAccessError extends Error {}

function routeFixture(kind, user = 'member', taskOwner = 'creator') {
  const state = { allowed: true, operator: true, viewer: 'owner', loggedIn: true,
    missingRepos: new Set(), listingError: 'ENOENT: no such file or directory', probeKind: 'missing', probeError: null };
  const calls = [];
  const identity = { ssoId: user };
  const files = load('module/agents/files.ts', {
    'server-only': {},
    './access': { requireDevboxUse: async (_id, actor) => {
      assert.equal(actor, identity);
      if (!state.allowed) throw new DevboxAccessError('DevBox 不存在或无权使用');
    } },
    './registry': {
      getAgent: async () => ({ owner_sso_id: 'machine-owner' }),
      dispatchAction: async (_id, action) => {
        calls.push(action.payload);
        if (action.type === 'file-read') {
          if (state.probeError) return { ok: false, body: { error: state.probeError } };
          return { ok: true, body: { ok: true, result: {
            kind: state.probeKind, exists: state.probeKind !== 'missing',
          } } };
        }
        if (state.missingRepos.has(action.payload.path.split('/').at(-1))) {
          return { ok: false, body: { error: state.listingError } };
        }
        return { ok: true, body: { ok: true, result: {
          entries: [{ relativePath: 'src', name: 'src', id: 'src' }], truncated: false,
        } } };
      },
    },
  });
  const task = { task_id: 'task', agent_id: 'box', owner_sso_id: taskOwner, repos: [{ name: 'repo' }] };
  const route = load(`app/api/tasks/chat/[chatId]/${kind}/route.ts`, {
    'next/server': { NextResponse: { json: (body, options) => ({ body, status: options?.status ?? 200 }) } },
    'next/headers': { cookies: () => ({ get: () => state.loggedIn ? { value: 'session' } : undefined }) },
    '@/module/auth': { SESSION_COOKIE_NAME: 'session', parseSession: () => identity },
    '@/app/lib/skillSearch.mjs': { rankSkills },
    '@/module/agents/files': files,
    '@/module/tasks/shared-chat-file-candidates': {},
    '@/module/tasks/read-worktree': {},
    '@/module/agents/access': { DevboxAccessError },
    '@/module/tasks/claude': { getInteractiveChatContext: async () => {
      if (!state.operator) throw new Error('chat not found');
      return { task, chat: { viewer_access: state.viewer, owner_sso_id: user, provider: 'codex' } };
    } },
    '@/module/tasks/app-server': { chatSettings: () => ({}), queryAppServerOptions: async () => ({ skills: [] }) },
    '@/module/tasks/user-session-reference-sources': { listUserSessionReferenceCandidates: async () => [] },
    '@/module/teams/http': { teamActorIds: (actor) => [actor.ssoId] },
    '@/module/tasks/registry': { listCollaborationCandidates: async () => [], listMentionableChats: async () => [] },
  });
  return { state, calls, task, run: () => route.GET(new Request(`http://localhost/api?kinds=file&cwdPath=repo`), { params: { chatId: 'chat' } }) };
}

for (const kind of ['directories', 'mentions']) {
  test(`${kind}: machine owner and shared members use their login identity, independent of task creator`, async () => {
    for (const [user, taskOwner] of [['machine-owner', 'machine-owner'], ['member', 'member'], ['member', 'creator']]) {
      const f = routeFixture(kind, user, taskOwner);
      const result = await f.run();
      assert.equal(result.status, 200);
      assert.equal(f.calls[0].path, 'tasks/task/worktree/repo');
      if (kind === 'directories') {
        assert.equal(result.body.defaultDirectory, 'repo');
        assert.deepEqual(result.body.directories, ['repo', 'repo/src']);
      } else assert.equal(result.body.items[0].path, 'src');
    }
  });

  test(`${kind}: revoked access, nonoperators and anonymous users cannot dispatch file queries`, async () => {
    for (const [field, status] of [['allowed', 403], ['operator', 502], ['loggedIn', 401]]) {
      const f = routeFixture(kind);
      f.state[field] = false;
      assert.equal((await f.run()).status, status);
      assert.equal(f.calls.length, 0);
    }
    const collaborator = routeFixture(kind);
    collaborator.state.viewer = 'collaborator';
    assert.equal((await collaborator.run()).status, 502);
    assert.equal(collaborator.calls.length, 0, 'chat collaboration alone must not grant shared machine file access');
  });
}

test('multiple top-level repos keep root default; nested targets keep their common top level', async () => {
  const f = routeFixture('directories');
  f.task.repos = [{ name: 'a' }, { name: 'b' }];
  assert.equal((await f.run()).body.defaultDirectory, undefined);
  f.task.repos = [{ name: 'a', targetPath: 'group/a' }, { name: 'b', targetPath: 'group/b' }];
  assert.equal((await f.run()).body.defaultDirectory, 'group');
});

test('a deleted repo cannot block a healthy repo or remain the default; Task history is preserved', async () => {
  const f = routeFixture('directories');
  f.task.repos = [{ name: 'sample-app' }, { name: 'weacon' }];
  f.state.missingRepos.add('sample-app');
  const result = await f.run();
  assert.equal(result.status, 200);
  assert.deepEqual(result.body.directories, ['weacon', 'weacon/src']);
  assert.equal(result.body.defaultDirectory, 'weacon');
  assert.deepEqual(result.body.missingDirectories, ['sample-app']);
  assert.deepEqual(f.task.repos, [{ name: 'sample-app' }, { name: 'weacon' }]);
  const probe = f.calls.find((call) => call.allowedRoot);
  assert.equal(probe.path, '~/.weacon/tasks/task/worktree/sample-app');
  assert.equal(probe.allowedRoot, '~/.weacon/tasks/task/worktree');
});

test('all missing repo directories leave the worktree root selectable', async () => {
  const f = routeFixture('directories');
  f.state.missingRepos.add('repo');
  const result = await f.run();
  assert.equal(result.status, 200);
  assert.deepEqual(result.body.directories, []);
  assert.equal(result.body.defaultDirectory, undefined);
  assert.deepEqual(result.body.missingDirectories, ['repo']);
});

test('a deeply nested repo is still checked when its ancestors fill the directory budget', async () => {
  const f = routeFixture('directories');
  const prefix = Array(200).fill('d').join('/');
  f.task.repos = [{ name: 'repo', targetPath: `${prefix}/repo` }];
  const present = await f.run();
  assert.equal(present.body.truncated, true);
  assert.equal(present.body.directories.length, 200);
  assert.equal(present.body.directories.at(-1), prefix);
  assert.equal(f.calls[0].path, `tasks/task/worktree/${prefix}/repo`);
  assert.equal(f.calls[0].limit, 1);
  assert.equal(f.calls[0].recursive, false);

  f.state.missingRepos.add('repo');
  const missing = await f.run();
  assert.equal(missing.status, 200);
  assert.deepEqual(missing.body.directories, []);
  assert.ok(f.calls.length <= 12, 'missing ancestor discovery is bounded');
});

test('directory errors are not suppressed without confirmed absence of the repo root', async () => {
  for (const overrides of [
    { listingError: 'EACCES: permission denied' },
    { listingError: 'DevBox offline' },
    { probeKind: 'directory' },
    { probeError: 'request timed out' },
  ]) {
    const f = routeFixture('directories');
    f.state.missingRepos.add('repo');
    Object.assign(f.state, overrides);
    assert.equal((await f.run()).status, 502);
    if (overrides.listingError) assert.equal(f.calls.length, 1);
  }
});

function componentFixture() {
  const slots = [], pending = [], requests = [], changes = [];
  let cursor = 0;
  const props = { chatId: 'a', value: '.', disabled: false,
    onChange: (value, reason) => { props.value = value; changes.push({ value, reason }); }, onFocusComposer: () => {},
    onReadyChange: (id) => { props.ready = id; },
  };
  const react = {
    useState: (initial) => {
      const i = cursor++;
      slots[i] ??= { value: initial };
      return [slots[i].value, (update) => { slots[i].value = typeof update === 'function' ? update(slots[i].value) : update; }];
    },
    useRef: (initial) => { const i = cursor++; return slots[i] ??= { current: initial }; },
    useMemo: (fn) => fn(),
    useEffect: (fn, deps) => {
      const i = cursor++;
      if (slots[i] && deps.every((dep, j) => Object.is(dep, slots[i].deps[j]))) return;
      pending.push(() => { slots[i]?.cleanup?.(); slots[i] = { deps, cleanup: fn() }; });
    },
  };
  const { ChatWorkingDirectoryBar } = load('app/components/ChatWorkingDirectoryBar.tsx', {
    react, 'react/jsx-runtime': jsx,
    '@ant-design/icons': { FolderOpenOutlined: 'folder', LockOutlined: 'lock' },
    antd: { Select: 'select', Button: 'button', Typography: { Text: 'text' } },
    '@/theme/ThemeProvider': { useTheme: () => ({ mode: 'light' }) },
    '@/theme/tokens': { getSemantic: () => ({}), radius: {}, space: {}, typography: { fontSize: {} } },
    '../lib/basePath': { withBase: (value) => value },
  });
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (url, options) => new Promise((resolve, reject) => requests.push({ url, options, resolve: (body) => resolve({ json: async () => body }), reject }));
  let nodes = [];
  function render() {
    cursor = 0; nodes = [];
    const visit = (node) => {
      if (Array.isArray(node)) return node.forEach(visit);
      if (!node || typeof node !== 'object') return;
      nodes.push(node); visit(node.props?.children);
    };
    visit(ChatWorkingDirectoryBar(props));
    pending.splice(0).forEach((effect) => effect());
  }
  return { props, requests, changes, render, find: (type) => nodes.find((node) => node.type === type),
    settle: async () => { await new Promise((resolve) => setImmediate(resolve)); render(); },
    close: () => { slots.forEach((slot) => slot?.cleanup?.()); globalThis.fetch = originalFetch; },
  };
}

test('directory failure blocks readiness until successful retry and default selection', async () => {
  const f = componentFixture();
  try {
    f.render(); assert.equal(f.props.ready, null);
    f.requests[0].resolve({ ok: false, error: 'denied' }); await f.settle();
    assert.equal(f.props.ready, null);
    f.find('button').props.onClick(); f.render();
    f.requests[1].resolve({ ok: true, directories: ['repo'], defaultDirectory: 'repo' }); await f.settle();
    assert.equal(f.props.ready, 'a'); assert.equal(f.props.value, 'repo');
  } finally { f.close(); }
});

test('late directory response preserves an explicit root choice and remembered subdirectory', async () => {
  for (const value of ['.', 'repo/src']) {
    const f = componentFixture();
    try {
      f.props.value = value; f.render();
      if (value === '.') {
        f.find('select').props.onChange('.');
        assert.deepEqual(f.changes, [{ value: '.', reason: undefined }]);
      }
      f.requests[0].resolve({ ok: true, directories: ['repo'], defaultDirectory: 'repo' }); await f.settle();
      assert.equal(f.props.value, value); assert.equal(f.props.ready, 'a');
    } finally { f.close(); }
  }
});

test('a draft inside a confirmed missing directory moves to the surviving default or worktree root', async () => {
  for (const [value, defaultDirectory, expected] of [['sample-app/src', 'weacon', 'weacon'], ['sample-app', undefined, '.'], ['sample-app-tools', 'weacon', 'sample-app-tools']]) {
    const f = componentFixture();
    try {
      f.props.value = value; f.render();
      f.requests[0].resolve({ ok: true, directories: defaultDirectory ? ['weacon'] : [],
        missingDirectories: ['sample-app'], defaultDirectory });
      await f.settle();
      assert.equal(f.props.value, expected);
      assert.deepEqual(f.changes, value === expected ? [] : [{ value: expected, reason: 'missing-directory' }]);
      assert.equal(f.props.ready, 'a');
    } finally { f.close(); }
  }
});

test('switching chats ignores stale responses; disabled hydration does not query directories', async () => {
  const f = componentFixture();
  try {
    f.props.disabled = true; f.render(); assert.equal(f.requests.length, 0);
    f.props.disabled = false; f.render();
    f.props.chatId = 'b'; f.render();
    f.requests[0].resolve({ ok: true, directories: ['old'], defaultDirectory: 'old' }); await f.settle();
    assert.equal(f.props.value, '.'); assert.equal(f.props.ready, null);
    f.requests[1].resolve({ ok: true, directories: ['new'], defaultDirectory: 'new' }); await f.settle();
    assert.equal(f.props.value, 'new'); assert.equal(f.props.ready, 'b');
  } finally { f.close(); }
});

test('network errors expose retry and do not mark the directory ready', async () => {
  const f = componentFixture();
  try {
    f.render(); f.requests[0].reject(new Error('offline')); await f.settle();
    assert.equal(f.props.ready, null);
    assert.ok(f.find('button'));
  } finally { f.close(); }
});

test('both send entrypoints guard new chats before clearing drafts, while locked sessions bypass directory discovery', () => {
  for (const panel of ['claude', 'app-server']) {
    const source = fs.readFileSync(new URL(`../app/tasks-${panel}-chat-panel.tsx`, import.meta.url), 'utf8');
    assert.match(source, /cwdHydrated && \(workingDirectoryLocked \|\| directoryReadyChatId === chatId\)/);
    assert.match(source, /const send = useCallback\(async \(\) => \{\s+(?:if \(effortContext\.saving\) \{[^}]+return; \}\s+)?if \(!workingDirectoryReady\) \{[^}]+return;/);
    assert.match(source, /onReadyChange=\{setDirectoryReadyChatId\}/);
  }
});
