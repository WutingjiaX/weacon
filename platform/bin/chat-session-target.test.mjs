import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import ts from 'typescript';
let DatabaseSync;
try { ({ DatabaseSync } = await import('node:sqlite')); } catch { /* Node 18 has no built-in SQL engine. */ }
const sqlOptions = { skip: !DatabaseSync && 'built-in SQLite requires Node 22+' };

function load(file, dependencies) {
  const code = ts.transpileModule(fs.readFileSync(new URL('../' + file, import.meta.url), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const result = {};
  new Function('exports', 'require', code)(result, key => {
    if (key === 'server-only') return {};
    assert.ok(key in dependencies, key);
    return dependencies[key];
  });
  return result;
}

function fixture(t) {
  const db = new DatabaseSync(':memory:'); t.after(() => db.close());
  db.exec(`CREATE TABLE weacon_agents (agent_id TEXT, owner_sso_id TEXT);
    CREATE TABLE weacon_tasks (task_id TEXT, agent_id TEXT, workspace_kind TEXT);
    CREATE TABLE weacon_task_chats (chat_id TEXT, task_id TEXT, session_id TEXT, provider TEXT, chat_kind TEXT DEFAULT 'task-chat', owner_sso_id TEXT DEFAULT 'bob');
    INSERT INTO weacon_agents VALUES ('bob-devbox', 'bob');
    INSERT INTO weacon_tasks VALUES ('bob-task', 'bob-devbox', 'task');`);
  const queries = [];
  const service = load('module/tasks/chat-session-target.ts', { '../rds': { queryWeaconRows: async (sql, params) => {
    queries.push({ sql, params }); return db.prepare(sql).all(...params);
  } } });
  const add = (chatId, sessionId, provider = 'codex', chatKind = 'task-chat') => db.prepare('INSERT INTO weacon_task_chats (chat_id, task_id, session_id, provider, chat_kind) VALUES (?, ?, ?, ?, ?)')
    .run(chatId, 'bob-task', sessionId, provider, chatKind);
  return { ...service, queries, add };
}

test('native Claude, Codex and TraeX identities resolve globally with no source-Agent or owner predicate', sqlOptions, async t => {
  const f = fixture(t);
  for (const [provider, id] of [['claude-code', '52f9fd08-1234-4567-8901-abcd12345678'],
    ['codex', '019a70e0-1234-7567-8901-abcd12345678'], ['traex', 'a'.repeat(128)]]) {
    f.add(provider, id, provider);
    assert.equal(await f.resolveChatSessionTarget(id), provider);
    assert.ok(!/owner_sso_id|provider =|agent_id = \?/.test(f.queries.at(-1).sql));
  }
  assert.equal(await f.resolveChatSessionTarget('codex'), 'codex', 'legacy bare Chat IDs remain compatible');
});

test('partial, missing, malformed and case-changed native IDs never select a nearby session', sqlOptions, async t => {
  const f = fixture(t); f.add('chat', 'CaseSensitive-native-session');
  for (const id of ['CaseSensitive', 'casesensitive-native-session', 'missing']) {
    await assert.rejects(f.resolveChatSessionTarget(id), error => error.status === 404);
  }
  for (const id of ['', 'a'.repeat(129), '../session', "session' OR 1=1 --"]) {
    await assert.rejects(f.resolveChatSessionTarget(id), error => error.status === 400);
  }
});

test('temporary native identities cannot become CLI or public download targets', sqlOptions, async t => {
  const f = fixture(t); f.add('temporary-chat', 'temporary-native', 'codex', 'temporary-chat');
  await assert.rejects(f.resolveChatSessionTarget('temporary-native'), error => error.status === 404);
  await assert.rejects(f.resolveChatSessionTarget('temporary-chat'), error => error.status === 404);
});

test('multiple native matches and native/Chat-ID collisions require an explicit Chat URL', sqlOptions, async t => {
  const f = fixture(t);
  f.add('one', 'duplicate', 'claude-code'); f.add('two', 'duplicate', 'traex');
  await assert.rejects(f.resolveChatSessionTarget('duplicate'), error => error.status === 409);
  f.add('native-collision', 'three'); f.add('three', 'different');
  await assert.rejects(f.resolveChatSessionTarget('three'), error => error.status === 409);
  f.add('same', 'same');
  assert.equal(await f.resolveChatSessionTarget('same'), 'same');
});

test('mounted native IDs resolve for the bound owner and remain unavailable to unrelated and public callers', sqlOptions, async t => {
  const f = fixture(t);
  f.add('desktop-chat', 'desktop-native', 'codex', 'local-chat');
  assert.equal(await f.resolveChatSessionTarget('desktop-native', 'bob'), 'desktop-chat');
  await assert.rejects(f.resolveChatSessionTarget('desktop-native', 'alice'), error => error.status === 404);
  await assert.rejects(f.resolveChatSessionTarget('desktop-native'), error => error.status === 404);
});

test('HTTP binding authentication precedes resolution and missing/ambiguous targets retain their error statuses', async () => {
  const target = load('module/tasks/chat-session-target.ts', { '../rds': {} });
  class UserAgentConfigError extends Error {
    constructor(message, status) { super(message); this.status = status; }
  }
  let authenticated = false, operations = 0;
  let failure;
  const route = load('app/api/agents/chats/operations/route.ts', {
    'next/server': { NextResponse: Response },
    '@/module/agent-configs/files': { UserAgentConfigError },
    '@/module/agents/registry': { getAgent: async () => ({ owner_sso_id: 'alice', device_type: 'local' }) },
    '@/module/auth/users': { getUserBySsoId: async () => ({}) },
    '@/module/devbox/keys': { authenticateBoundAgent: async () => ({ ok: authenticated, ownerSsoId: 'alice' }) },
    '@/module/tasks/chat-session-target': target,
    '@/module/tasks/chat-operation-requests': { ChatOperationRequestConflict: class extends Error {} },
    '@/module/tasks/chat-cli-directory': {},
    '@/module/tasks/chat-cli-creation': { isChatCreationRequest: () => false },
    '@/module/tasks/create-task-chat': { TaskChatCreationError: class extends Error {} },
    '@/module/agents/access': { DevboxAccessError: class extends Error {}, DevboxSharingError: class extends Error {} },
    '@/module/tasks/chat-cli-operations': { ChatCliOperationError: class extends Error {},
      validateChatCliInput: value => value, executeChatCliOperation: async () => { operations++; throw failure; } },
  });
  const request = () => new Request('http://platform/api/agents/chats/operations', { method: 'POST',
    headers: { authorization: 'Bearer bound-test', 'content-type': 'application/json' },
    body: JSON.stringify({ agentId: 'alice-devbox', sessionId: 'bob-native', operation: 'read' }) });
  assert.equal((await route.POST(request())).status, 401); assert.equal(operations, 0);
  authenticated = true;
  for (const status of [404, 409]) {
    failure = new target.ChatSessionTargetError('no unique target', status);
    assert.equal((await route.POST(request())).status, status);
  }
  failure = new UserAgentConfigError('Agent scope denied', 403);
  assert.equal((await route.POST(request())).status, 403);
});
