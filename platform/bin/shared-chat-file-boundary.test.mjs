import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import ts from 'typescript';
import * as crypto from 'node:crypto';

function load(file, modules) {
  const code = ts.transpileModule(fs.readFileSync(new URL('../' + file, import.meta.url), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
  }).outputText;
  const exports = {};
  new Function('exports', 'require', code)(exports, (name) => {
    if (name === 'server-only') return {};
    assert.ok(Object.hasOwn(modules, name), `unexpected module ${name}`);
    return modules[name];
  });
  return exports;
}

// Exercise the actual Agent path/realpath checks without depending on compiled dist.
const { fileRead } = load('../weacon-agent/src/actions/file-content.ts', {
  'node:crypto': crypto, 'node:fs': fs, 'node:os': os, 'node:path': path,
  '../rename-sibling.js': {}, '../repositories/registry.js': {},
  './directory-version.js': load('../weacon-agent/src/actions/directory-version.ts', { 'node:fs': fs }),
});

function fixture(t) {
  const originalHome = process.env.HOME;
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'weacon-shared-boundary-'));
  process.env.HOME = home;
  t.after(() => {
    if (originalHome === undefined) delete process.env.HOME; else process.env.HOME = originalHome;
    fs.rmSync(home, { recursive: true, force: true });
  });
  const root = path.join(home, '.weacon', 'tasks', 'task', 'worktree');
  const foreign = path.join(home, '.weacon', 'tasks', 'other', 'worktree');
  fs.mkdirSync(path.join(root, 'repo', 'src'), { recursive: true });
  fs.mkdirSync(foreign, { recursive: true });
  fs.writeFileSync(path.join(root, 'repo', 'src', 'safe.ts'), 'safe');
  fs.writeFileSync(path.join(foreign, 'private-name.ts'), 'private');
  fs.symlinkSync(foreign, path.join(root, 'repo', 'outside'));
  const calls = [];
  const reader = load('module/tasks/read-worktree.ts', {
    'node:path': path,
    '../agents/registry': { dispatchAction: async (_agent, action) => {
      calls.push(action);
      assert.equal(action.type, 'file-read');
      assert.equal(action.payload.allowedRoot, '~/.weacon/tasks/task/worktree');
      const result = fileRead(action.payload);
      return { ok: result.ok, body: result };
    } },
  });
  const helper = load('module/tasks/shared-chat-file-candidates.ts', { './read-worktree': reader });
  const task = { task_id: 'task', agent_id: 'agent', repos: [{ name: 'repo' }] };
  const route = (kind) => load(`app/api/tasks/chat/[chatId]/${kind}/route.ts`, {
    'next/server': { NextResponse: { json: (body, options) => ({ body, status: options?.status ?? 200 }) } },
    'next/headers': { cookies: () => ({ get: () => ({ value: 'session' }) }) },
    '@/module/auth': { parseSession: () => ({ ssoId: 'third-party' }) },
    '@/app/lib/skillSearch.mjs': { rankSkills: () => [] },
    '@/module/agents/files': {
      queryAgentFiles: () => assert.fail('shared link must not use generic owner file access'),
      readAgentTextFile: () => assert.fail('shared link must use Task-scoped reads'),
    },
    '@/module/tasks/shared-chat-file-candidates': helper,
    '@/module/tasks/read-worktree': reader,
    '@/module/agents/access': { DevboxAccessError: class extends Error {} },
    '@/module/tasks/claude': { getInteractiveChatContext: async () => ({ task,
      chat: { chat_id: 'chat', owner_sso_id: 'owner', provider: 'codex', viewer_access: 'shared' } }) },
    '@/module/tasks/app-server': { chatSettings: () => ({}), queryAppServerOptions: async () => ({ skills: [] }) },
    '@/module/tasks/registry': { listMentionableChats: async () => [] },
    '@/module/tasks/user-session-reference-sources': { listUserSessionReferenceCandidates: async () => [] },
    '@/module/teams/http': { teamActorIds: () => ['third-party'] },
  });
  return { helper, task, calls, root, foreign, route,
    get: (kind, query = 'cwdPath=repo') => route(kind).GET(new Request(`http://test/?kinds=file&${query}`), { params: { chatId: 'chat' } }) };
}

test('shared candidates search real Task files without following links into other Tasks', async (t) => {
  const f = fixture(t);
  const result = await f.get('mentions', 'cwdPath=repo&q=ts');
  assert.equal(result.status, 200);
  assert.deepEqual(result.body.items.map((entry) => entry.path), ['src/safe.ts']);
  assert.ok(f.calls.length >= 2);
  assert.ok(f.calls.every((call) => !call.payload.path.includes('outside')));
});

test('shared mentions reject traversal before dispatch and Agent realpath blocks direct symlink traversal', async (t) => {
  const f = fixture(t);
  for (const cwd of ['../../..', '/tmp', 'repo/../..', 'repo\\outside']) {
    const result = await f.get('mentions', new URLSearchParams({ cwdPath: cwd }).toString());
    assert.notEqual(result.status, 200, cwd);
  }
  assert.equal(f.calls.length, 0);
  const escaped = await f.get('mentions', 'cwdPath=repo/outside');
  assert.notEqual(escaped.status, 200);
  assert.match(escaped.body.error, /escapes allowed root/);
});

test('shared directory discovery skips symlinks and rejects a configured repo outside Task real root', async (t) => {
  const f = fixture(t);
  const result = await f.get('directories');
  assert.equal(result.status, 200);
  assert.deepEqual(result.body.directories, ['repo', 'repo/src']);
  f.task.repos = [{ name: 'outside', targetPath: 'repo/outside' }];
  const escaped = await f.get('directories');
  assert.notEqual(escaped.status, 200);
  assert.match(escaped.body.error, /escapes allowed root/);
});

test('shared directory discovery skips a deleted repo using only Task-scoped reads', async (t) => {
  const f = fixture(t);
  f.task.repos.unshift({ name: 'deleted' });
  const result = await f.get('directories');
  assert.equal(result.status, 200);
  assert.deepEqual(result.body.directories, ['repo', 'repo/src']);
  assert.deepEqual(result.body.missingDirectories, ['deleted']);
  assert.equal(result.body.defaultDirectory, 'repo');
  assert.ok(f.calls.some((call) => call.payload.path.endsWith('/deleted')));
});

test('shared directory discovery reports the first missing ancestor and preserves existing ancestors', async (t) => {
  const f = fixture(t);
  f.task.repos.unshift({ name: 'deleted', targetPath: 'group/subgroup/deleted' });
  const missing = await f.get('directories');
  assert.equal(missing.status, 200);
  assert.deepEqual(missing.body.missingDirectories, ['group']);

  fs.mkdirSync(path.join(f.root, 'group'));
  const parentExists = await f.get('directories');
  assert.equal(parentExists.status, 200);
  assert.deepEqual(parentExists.body.missingDirectories, ['group/subgroup']);
});

test('shared directory discovery does not treat a repo path replaced by a file as missing', async (t) => {
  const f = fixture(t);
  f.task.repos.unshift({ name: 'replaced' });
  fs.writeFileSync(path.join(f.root, 'replaced'), 'file');
  const result = await f.get('directories');
  assert.equal(result.status, 502);
  assert.equal(result.body.error, '目录不存在');
});

test('shared candidate traversal drains native directory pages while keeping the Task allowedRoot', async (t) => {
  const f = fixture(t);
  const many = path.join(f.root, 'many');
  fs.mkdirSync(many);
  for (let index = 0; index < 1003; index++) fs.writeFileSync(path.join(many, `file-${index}.ts`), '');
  const result = await f.helper.querySharedChatFiles(f.task, { path: 'many', recursive: false,
    kinds: ['file'], maxDepth: 1, limit: 1100 });
  assert.equal(result.entries.length, 1003);
  assert.equal(result.truncated, false);
  assert.equal(f.calls.length, 2);
  assert.ok(f.calls[1].payload.cursor);
});
