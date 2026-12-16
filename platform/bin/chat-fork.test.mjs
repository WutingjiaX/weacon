import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import test from 'node:test';
import ts from 'typescript';

function load(file, modules = {}) {
  const source = fs.readFileSync(new URL('../' + file, import.meta.url), 'utf8');
  const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  const exports = {};
  new Function('exports', 'require', compiled)(exports, (name) => modules[name] ?? {});
  return exports;
}
const helpers = load('module/tasks/chat-fork.ts', { 'node:crypto': crypto });

function fixture(running = true) {
  const calls = [];
  let authenticated = true;
  let authorized = true;
  let failCommit = false;
  let agentResult;
  const chat = { chat_id: 'source-chat', task_id: 'task', owner_sso_id: 'chat-owner', provider: 'codex', session_id: 'source-session', running };
  const route = load('app/api/tasks/chat/[chatId]/route.ts', {
    'node:crypto': crypto,
    'next/server': { NextResponse: { json: (body, init) => ({ ...body, statusCode: init?.status ?? 200 }) } },
    'next/headers': { cookies: () => ({ get: () => authenticated ? { value: 'cookie' } : null }) },
    '@/module/auth': { parseSession: () => ({ ssoId: 'operator' }) },
    '@/module/tasks/chat-fork': helpers,
    '@/module/rds/schema': { userSessionReferenceSchemaAvailable: async () => false },
    '@/module/tasks/registry': {
      getChatForOperator: async () => authorized ? chat : null,
      getTaskForChatOwner: async () => ({ task_id: 'task', agent_id: 'agent' }),
      listChatResourceIds: async () => ['source-resource'],
    },
    '@/module/agents/registry': { dispatchAction: async (_agent, action) => {
      calls.push(action);
      return agentResult ?? { ok: true, body: { ok: true, result: { snapshotVersion: 1, resourceMappings: action.payload.resourceMappings } } };
    } },
    '@/module/tasks/chat-fork-store': { commitForkedChat: async (input) => {
      if (failCommit) throw new Error('database unavailable');
      calls.push({ commit: input });
    } },
  });
  const post = (requestId) => route.POST(new Request('http://test/fork', { method: 'POST', body: JSON.stringify({ requestId }) }), { params: { chatId: chat.chat_id } });
  return { post, calls, route, chat, auth: (v) => { authenticated = v; }, access: (v) => { authorized = v; }, commitFailure: (v) => { failCommit = v; }, agent: (v) => { agentResult = v; } };
}

test('running and idle forks dispatch the same operation and identities', async () => {
  const requestId = crypto.randomUUID();
  const active = fixture(true);
  const idle = fixture(false);
  assert.equal((await active.post(requestId)).ok, true);
  assert.equal((await idle.post(requestId)).ok, true);
  assert.deepEqual(active.calls[0], idle.calls[0]);
  assert.equal(active.calls[0].payload.operation, 'fork-native');
});

test('timeout and metadata failure can retry the same fork without minting another native session', async () => {
  const f = fixture();
  const requestId = crypto.randomUUID();
  f.agent({ ok: false, status: 504, body: { error: 'transport timed out' } });
  assert.equal((await f.post(requestId)).retryable, true);
  f.agent(undefined);
  f.commitFailure(true);
  assert.equal((await f.post(requestId)).retryable, true);
  f.commitFailure(false);
  assert.equal((await f.post(requestId)).ok, true);
  assert.deepEqual(f.calls[0].payload, f.calls[1].payload);
  assert.deepEqual(f.calls[0].payload, f.calls[2].payload);
});

test('recovering a snapshot retains its original attachment mapping', async () => {
  const f = fixture();
  const mappings = [{ sourceResourceId: 'original-resource', targetResourceId: 'copied-resource' }];
  f.agent({ ok: true, body: { ok: true, result: { snapshotVersion: 1, resourceMappings: mappings } } });
  assert.equal((await f.post(crypto.randomUUID())).ok, true);
  assert.deepEqual(f.calls[1].commit.mappings, mappings);
});

test('owner/operator authorization, empty chat checks and active deletion protection remain enforced', async () => {
  const f = fixture();
  f.auth(false);
  assert.equal((await f.post(crypto.randomUUID())).statusCode, 401);
  f.auth(true); f.access(false);
  assert.equal((await f.post(crypto.randomUUID())).statusCode, 404);
  f.access(true);
  assert.equal((await f.post('../invalid')).statusCode, 400);
  f.chat.session_id = null;
  assert.equal((await f.post(crypto.randomUUID())).statusCode, 409);
  const deleted = await f.route.DELETE(new Request('http://test/fork', { method: 'DELETE' }), { params: { chatId: 'source-chat' } });
  assert.equal(deleted.statusCode, 409);
  assert.equal(f.calls.length, 0);
});

test('legacy Agent gets an upgrade hint when it rejects an active fork', async () => {
  const f = fixture();
  f.agent({ ok: false, body: { ok: false, type: 'chat-session-transfer', error: 'chat-session-transfer: active chat cannot be forked' } });
  const result = await f.post(crypto.randomUUID());
  assert.match(result.error, /升级 weacon-agent/);
  assert.equal(result.retryable, false);
});

test('fork inherits user preferences but never runtime permission/lifecycle state', () => {
  assert.deepEqual(JSON.parse(JSON.stringify(helpers.forkChatSettings({
    model: 'model', effort: 'high', cwdPath: 'repo', collaborationMode: 'plan',
    subagentFullAccess: true, subagentPermissionAt: 'old', subagentDispatchActionId: 'old-action', chatStatusLifecycle: { actionId: 'old' },
  }))), { model: 'model', effort: 'high', cwdPath: 'repo', collaborationMode: 'plan' });
});

test('metadata transaction supports a chat creator different from the Task owner and idempotent commits', async () => {
  const writes = [];
  let existing = null;
  const store = load('module/tasks/chat-fork-store.ts', {
    './chat-fork': helpers,
    '../rds': { withWeaconTransaction: async (fn) => fn({
      queryOne: async (sql, args) => {
        assert.match(sql, /FOR UPDATE/);
        if (sql.includes('weacon_tasks')) {
          assert.deepEqual(args, ['task', 'source', 'chat-creator']);
          assert.match(sql, /JOIN weacon_task_chats/);
          return { task_id: 'task' };
        }
        return existing;
      },
      execute: async (sql, args) => {
        writes.push({ sql, args });
        if (sql.includes('INSERT INTO weacon_task_chats')) existing = { session_id: args[3], task_id: args[1], owner_sso_id: args[2] };
        return { affectedRows: 1 };
      },
    }) },
  });
  const input = { chatId: 'fork', sessionId: 'fork-session', source: { chat_id: 'source', task_id: 'task', owner_sso_id: 'chat-creator', provider: 'codex' }, mappings: [{ sourceResourceId: 'source-resource', targetResourceId: 'target-resource' }] };
  await store.commitForkedChat(input);
  await store.commitForkedChat(input);
  assert.equal(writes.length, 2);
  assert.match(writes[1].sql, /owner_sso_id = \?/);
});
