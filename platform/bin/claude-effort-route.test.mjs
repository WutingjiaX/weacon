import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import ts from 'typescript';

function load(file, modules) {
  const exports = {};
  const code = ts.transpileModule(fs.readFileSync(new URL('../' + file, import.meta.url), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  new Function('exports', 'require', code)(exports, (name) => modules[name] ?? {});
  return exports;
}
const deferred = () => {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
};

function fixture() {
  const calls = [], invalidations = [];
  const chat = { provider: 'claude-code', chat_id: 'chat', task_id: 'task', owner_sso_id: 'owner',
    viewer_access: 'owner', session_id: null, settings_json: { cwdPath: 'repo' } };
  const task = { task_id: 'task', agent_id: 'agent', repos: [{ name: 'repo' }] };
  const context = { chat, task };
  const state = { authenticated: true, reply: { ok: true, status: 200, body: { ok: true, result: { command: 'effort', effort: 'high' } } } };
  const lock = load('module/tasks/chat-preference-lock.ts', {});
  const route = load('app/api/tasks/chat/[chatId]/command/route.ts', {
    '@/module/tasks/chat-request-identity': { chatRequestIdentity: () => state.authenticated ? { ssoId: 'owner' } : null },
    'next/server': { NextResponse: { json: (body, init) => Response.json(body, init) } },
    '@/module/tasks/claude': {
      getInteractiveChatContext: async () => context,
      invalidateClaudeOptions: (...args) => invalidations.push(args),
    },
    '@/module/tasks/app-server': { chatSettings: (value) => value ?? {} },
    '@/module/tasks/chat-preference-lock': lock,
    '@/module/agents/registry': { dispatchAction: async (...args) => { calls.push(args); return state.reply; } },
    '@/module/local-chats/access': { localReadOnlyResponse: () => Response.json({ ok: false }, { status: 403 }) },
  });
  const post = (args = { effort: 'high' }) => route.POST(new Request('https://fixture/command', {
    method: 'POST', body: JSON.stringify({ command: 'effort', args, cwdPath: 'untrusted' }),
  }), { params: { chatId: 'chat' } });
  return { state, chat, calls, invalidations, post };
}

test('Claude /effort works before the first turn, uses persisted cwd and invalidates options', async () => {
  const f = fixture();
  const response = await f.post();
  assert.equal(response.status, 200);
  assert.equal((await response.json()).result.effort, 'high');
  assert.deepEqual(f.calls[0], ['agent', { type: 'task-chat-send', payload: {
    operation: 'command', taskId: 'task', chatId: 'chat', sessionId: null,
    cwdRepo: undefined, cwdPath: 'repo', command: 'effort', args: { effort: 'high' },
  } }]);
  assert.deepEqual(f.invalidations, [['agent', 'chat']]);
});

test('malformed effort arguments fail before reaching the Agent', async () => {
  for (const args of [{}, { effort: 42 }, { effort: '' }, { effort: '  ' }, { effort: null }]) {
    const f = fixture();
    assert.equal((await f.post(args)).status, 400);
    assert.equal(f.calls.length, 0);
  }
});

test('effort preserves authentication, collaborative mode and local-session boundaries', async () => {
  const unauthenticated = fixture();
  unauthenticated.state.authenticated = false;
  assert.equal((await unauthenticated.post()).status, 401);
  assert.equal(unauthenticated.calls.length, 0);
  const collaborator = fixture();
  collaborator.chat.viewer_access = 'collaborator';
  assert.equal((await collaborator.post()).status, 403);
  assert.equal(collaborator.calls.length, 0);
  const local = fixture();
  local.chat.chat_kind = 'local-chat';
  assert.equal((await local.post()).status, 403);
  assert.equal(local.calls.length, 0);
});

test('an Agent rejection is never reported as a saved preference', async () => {
  const f = fixture();
  f.state.reply.body = { ok: false, error: 'unsupported Claude command: effort' };
  assert.equal((await (await f.post()).json()).ok, false);
  assert.equal(f.invalidations.length, 0);
  f.state.reply.body.error = 'no active Claude turn';
  assert.equal((await (await f.post()).json()).ok, false);
});

function optionsFixture() {
  let result = {}, dispatches = 0;
  const task = { task_id: 'task', agent_id: 'agent', repos: [] };
  const claude = load('module/tasks/claude.ts', {
    '../agents/registry': { dispatchAction: async () => {
      dispatches++;
      return { ok: true, body: { ok: true, result: await result } };
    } },
    './registry': {
      getChatForOperator: async () => ({ chat_id: 'chat', task_id: 'task', provider: 'claude-code' }),
      getTaskForChatOwner: async () => task,
    },
  });
  claude.invalidateClaudeOptions('agent', 'chat');
  return { claude, setResult: (next) => { result = next; }, count: () => dispatches,
    query: () => claude.queryClaudeOptions('owner', 'chat') };
}

test('old Agent options have no invented effort levels; new fields survive caching', async () => {
  const f = optionsFixture();
  const old = await f.query();
  assert.deepEqual(old.efforts, []);
  assert.equal(old.currentEffort, 'default');
  f.claude.invalidateClaudeOptions('agent', 'chat');
  f.setResult({ efforts: ['default', 'high'], currentEffort: 'high' });
  assert.equal((await f.query()).currentEffort, 'high');
  assert.deepEqual((await f.query()).efforts, ['default', 'high']);
  assert.equal(f.count(), 2);
});

test('an in-flight probe cannot repopulate the cache after effort was saved', async () => {
  const f = optionsFixture(), stale = deferred();
  f.setResult(stale.promise);
  const pending = f.query();
  while (!f.count()) await Promise.resolve();
  f.claude.invalidateClaudeOptions('agent', 'chat');
  f.setResult({ efforts: ['default', 'high'], currentEffort: 'high' });
  assert.equal((await f.query()).currentEffort, 'high');
  stale.resolve({ efforts: ['default', 'low'], currentEffort: 'low' });
  await pending;
  assert.equal((await f.query()).currentEffort, 'high');
  assert.equal(f.count(), 2);
});

test('preference invalidation is shared across separately compiled route bundles', async () => {
  const f = optionsFixture();
  f.setResult({ efforts: ['default', 'low'], currentEffort: 'low' });
  assert.equal((await f.query()).currentEffort, 'low');
  const otherBundle = load('module/tasks/claude.ts', {});
  otherBundle.invalidateClaudeOptions('agent', 'chat');
  f.setResult({ efforts: ['default', 'high'], currentEffort: 'high' });
  assert.equal((await f.query()).currentEffort, 'high');
  assert.equal(f.count(), 2);
});
