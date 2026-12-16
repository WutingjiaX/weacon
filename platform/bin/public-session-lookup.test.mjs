import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import ts from 'typescript';
import * as exportsModule from '../module/tasks/session-export-service.mjs';

let DatabaseSync;
try { ({ DatabaseSync } = await import('node:sqlite')); } catch { /* Node 18 has no built-in SQL engine. */ }
const sqlOptions = { skip: !DatabaseSync && 'built-in SQLite requires Node 22+' };

function load(file, modules) {
  const source = fs.readFileSync(new URL('../' + file, import.meta.url), 'utf8');
  const code = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText;
  const exports = {};
  new Function('exports', 'require', code)(exports, (name) => {
    if (name === 'server-only') return {};
    assert.ok(name in modules, name); return modules[name];
  });
  return exports;
}

function fixture(t) {
  const previous = process.env.WEACON_PUBLIC_SESSION_EXPORTS;
  process.env.WEACON_PUBLIC_SESSION_EXPORTS = '1';
  t.after(() => {
    if (previous == null) delete process.env.WEACON_PUBLIC_SESSION_EXPORTS;
    else process.env.WEACON_PUBLIC_SESSION_EXPORTS = previous;
  });
  const db = new DatabaseSync(':memory:'); t.after(() => db.close());
  db.exec(`CREATE TABLE weacon_agents (agent_id TEXT, owner_sso_id TEXT);
    CREATE TABLE weacon_tasks (task_id TEXT, agent_id TEXT, workspace_kind TEXT);
    CREATE TABLE weacon_task_chats (chat_id TEXT, task_id TEXT, session_id TEXT, provider TEXT, chat_kind TEXT, owner_sso_id TEXT);
    CREATE TABLE weacon_local_chat_bindings (chat_id TEXT, task_id TEXT, agent_id TEXT, owner_sso_id TEXT,
      provider TEXT, provider_home_key TEXT, native_session_id TEXT, locator_id TEXT, hidden_at TEXT);
    INSERT INTO weacon_agents VALUES ('another-agent', 'another-owner');
    INSERT INTO weacon_tasks VALUES ('remote-task-123', 'another-agent', 'task');
    INSERT INTO weacon_tasks VALUES ('local-task-123', 'another-agent', 'local');`);
  const rds = { queryWeaconRows: async (sql, params) => db.prepare(sql).all(...params),
    queryOneWeaconRow: async (sql, params) => db.prepare(sql).get(...params) ?? null };
  const target = load('module/tasks/chat-session-target.ts', { '../rds': rds });
  const calls = [];
  const service = load('module/tasks/public-session-export.ts', { '../rds': rds,
    './chat-session-target': target, './session-export-service.mjs': exportsModule,
    '../agents/registry': { dispatchAction: async (agentId, action) => { calls.push({ agentId, ...action }); return { ok: true, status: 200,
      body: { ok: true, result: { status: 'preparing' } } }; } },
  });
  const route = load('app/api/public/chat-session-exports/route.ts', {
    '@/module/tasks/public-session-export': service, '@/module/tasks/session-export-service.mjs': exportsModule,
  });
  const add = (chat, native, provider = 'codex', local = false) => {
    db.prepare('INSERT INTO weacon_task_chats VALUES (?, ?, ?, ?, ?, ?)')
      .run(chat, local ? 'local-task-123' : 'remote-task-123', native, provider, local ? 'local-chat' : 'task-chat', 'another-owner');
    if (local) db.prepare('INSERT INTO weacon_local_chat_bindings VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL)')
      .run(chat, 'local-task-123', 'another-agent', 'another-owner', provider, 'native-home-key', native, 'native-locator-id');
  };
  const request = (id) => new Request('https://platform/weacon/api/public/chat-session-exports?' + new URLSearchParams({ sessionId: id }));
  return { route, add, request, db, calls, dispatched: () => calls.length };
}

test('public GET resolves exact IDs across providers and owners with no binding, Cookie or local Agent', sqlOptions, async (t) => {
  const f = fixture(t);
  for (const provider of ['claude-code', 'codex', 'traex', 'pi', 'dsh']) {
    const chatId = `chat-${provider}-123`, sessionId = `native-${provider}-123`;
    f.add(chatId, sessionId, provider);
    const response = await f.route.GET(f.request(sessionId));
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { ok: true, taskId: 'remote-task-123', chatId, sessionId, provider });
  }
  assert.equal(f.dispatched(), 0);
  assert.equal((await f.route.GET(f.request('chat-codex-123'))).status, 200);
});

test('managed sources still download when the optional local-session binding table is absent', sqlOptions, async t => {
  const f = fixture(t);
  f.add('managed-chat-123', 'managed-native-123');
  f.db.exec('DROP TABLE weacon_local_chat_bindings');
  assert.equal((await f.route.GET(f.request('managed-native-123'))).status, 200);
  const response = await f.route.POST(new Request('https://platform/exports', {
    method: 'POST', body: JSON.stringify({ taskId: 'remote-task-123', chatId: 'managed-chat-123' }),
  }));
  assert.equal(response.status, 202);
  assert.equal(f.calls[0].payload.localSession, undefined);
});

test('public lookup preserves not-found, case, ambiguity and empty-session rules', sqlOptions, async (t) => {
  const f = fixture(t);
  f.add('first-chat-123', 'duplicate-native'); f.add('second-chat-123', 'duplicate-native');
  f.add('case-chat-123', 'Case-Sensitive-123'); f.add('empty-chat-123', null);
  for (const [id, status] of [
    ['duplicate-native', 409], ['unknown-session', 404], ['case-sensitive-123', 404],
    ['empty-chat-123', 409], ['../native', 400],
  ]) assert.equal((await f.route.GET(f.request(id))).status, status, id);
  assert.equal(f.dispatched(), 0);
  const response = await f.route.POST(new Request('https://platform/exports', {
    method: 'POST', body: JSON.stringify({ taskId: 'remote-task-123', chatId: 'case-chat-123' }),
  }));
  assert.equal(response.status, 202, 'existing URL exports still use the same POST');
});

test('registered terminal sessions resolve publicly and export with the authoritative private locator', sqlOptions, async t => {
  const f = fixture(t);
  for (const provider of ['claude-code', 'codex', 'traex']) {
    const chatId = `local-${provider}-chat`, sessionId = `local-${provider}-native`;
    f.add(chatId, sessionId, provider, true);
    const previousCalls = f.dispatched();
    const lookup = await f.route.GET(f.request(sessionId));
    assert.equal(lookup.status, 200);
    assert.deepEqual(await lookup.json(), { ok: true, taskId: 'local-task-123', chatId, sessionId, provider });
    assert.equal(f.dispatched(), previousCalls);
    const response = await f.route.POST(new Request('https://platform/exports', {
      method: 'POST', body: JSON.stringify({ taskId: 'local-task-123', chatId,
        sessionId: 'forged-native', localSession: { locatorId: '/etc/passwd' } }),
    }));
    assert.equal(response.status, 202);
    assert.equal(f.calls.at(-1).payload.sessionId, sessionId);
    assert.deepEqual({ ...f.calls.at(-1).payload.localSession }, {
      locatorId: 'native-locator-id', providerHomeKey: 'native-home-key', sessionId,
    });
  }
});

test('terminal sources with absent, hidden or mismatched bindings fail before Agent dispatch', sqlOptions, async t => {
  for (const mutation of [
    "DELETE FROM weacon_local_chat_bindings",
    "UPDATE weacon_local_chat_bindings SET hidden_at = '2026-11-15'",
    "UPDATE weacon_local_chat_bindings SET task_id = 'other-task'",
    "UPDATE weacon_local_chat_bindings SET agent_id = 'other-agent'",
    "UPDATE weacon_local_chat_bindings SET owner_sso_id = 'other-owner'",
    "UPDATE weacon_local_chat_bindings SET provider = 'claude-code'",
    "UPDATE weacon_local_chat_bindings SET native_session_id = 'other-native'",
    "UPDATE weacon_tasks SET workspace_kind = 'task' WHERE task_id = 'local-task-123'",
  ]) {
    const f = fixture(t);
    f.add('local-chat-123', 'local-native-123', 'codex', true);
    f.db.exec(mutation);
    assert.equal((await f.route.GET(f.request('local-native-123'))).status, 404, mutation);
    const response = await f.route.POST(new Request('https://platform/exports', {
      method: 'POST', body: JSON.stringify({ taskId: 'local-task-123', chatId: 'local-chat-123' }),
    }));
    assert.equal(response.status, 404, mutation);
    assert.equal(f.dispatched(), 0);
  }
});
