import { legacyDigitalEmployeeModules } from './digital-employee-test-modules.mjs';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import ts from 'typescript';
import { buildLocalChatDiscovery } from '../module/local-chats/discovery-policy.mjs';
import { buildDevboxSearchVisibility } from '../module/search/visibility.mjs';

const read = (file) => readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
function load(file, modules) {
  const exports = {};
  const compiled = ts.transpileModule(read(file), { compilerOptions: {
    module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022,
  } }).outputText;
  new Function('exports', 'require', compiled)(exports, (name) => {
    if (Object.hasOwn(legacyDigitalEmployeeModules, name)) return legacyDigitalEmployeeModules[name];
    assert.ok(Object.hasOwn(modules, name), `unexpected import ${name}`);
    return modules[name];
  });
  return exports;
}

const noGate = async () => {};
const baseSchema = {
  ensureAgentNameSchema: noGate, ensureAgentRuntimeSchema: noGate,
  ensureAgentRuntimeSnapshotSchema: noGate, ensureReliabilitySchema: noGate,
  ensureAgentWsSchema: noGate, ensureChatMessageQueueSchema: noGate,
};
function registryFixture({ gate = noGate } = {}) {
  const writes = [];
  const api = load('module/agents/registry.ts', {
    'server-only': {}, 'node:crypto': { randomUUID },
    '../rds': { executeWeacon: async (sql, args) => { writes.push({ sql, args }); return { affectedRows: 1, insertId: 1 }; } },
    '../rds/schema': { ...baseSchema, ensureAgentRuntimeSnapshotSchema: gate },
    './turn-context-capability': {}, './circuit-breaker-state': {}, './dispatch-policy': {},
    './notification-policy.mjs': { shouldCreateCallbackNotification: () => false }, './proxy-fetch': {},
  });
  return { api, writes };
}
const report = { agentId: 'agent', ip: '127.0.0.1', port: 1234, ownerSsoId: 'owner', instanceId: 'instance' };

test('complete reports atomically publish deduplicated active chats and a new snapshot lease', async () => {
  const f = registryFixture();
  await f.api.upsertAgent({ ...report, activeChatIds: ['chat', 'chat', 'child'] });
  assert.equal(f.writes.length, 1, 'snapshot state and timestamp must share one write');
  const { sql, args } = f.writes[0];
  assert.match(sql, /active_chats, runtime_report_at/);
  assert.match(sql, /IF\(\? IS NULL, NULL, CURRENT_TIMESTAMP\(3\)\)/);
  assert.match(sql, /active_chats = IF\(VALUES\(runtime_report_at\) IS NULL, active_chats, VALUES\(active_chats\)\)/);
  assert.match(sql, /WHEN VALUES\(runtime_report_at\) IS NOT NULL THEN VALUES\(runtime_report_at\)/);
  assert.equal(args[7], '["chat","child"]');
  assert.equal(args[8], args[7]);
  assert.equal((sql.match(/\?/g) ?? []).length, args.length);
  await f.api.upsertAgent({ ...report, activeChatIds: [] });
  assert.equal(f.writes[1].args[7], '[]', 'an explicit empty snapshot authoritatively clears activity');
  assert.equal(f.writes[1].args[8], '[]');
});

test('legacy liveness reports do not manufacture an empty or fresh runtime snapshot', async () => {
  const f = registryFixture();
  await f.api.upsertAgent(report);
  const { sql, args } = f.writes[0];
  assert.equal(args[7], null);
  assert.equal(args[8], null);
  assert.match(sql, /active_chats = IF\(VALUES\(runtime_report_at\) IS NULL, active_chats,/);
  assert.match(sql, /ELSE runtime_report_at END/);
  assert.match(sql, /last_report_at = CURRENT_TIMESTAMP/);
  // Check against MySQL's left-to-right UPDATE assignments: inspect the old
  // process and transport before overwriting instance_id or transport_mode.
  assert.match(sql, /WHEN NOT \(instance_id <=> VALUES\(instance_id\)\) OR transport_mode <> VALUES\(transport_mode\) THEN NULL/);
  assert.ok(sql.indexOf('runtime_report_at = CASE') < sql.indexOf('instance_id = VALUES(instance_id)'));
});

test('malformed or incomplete snapshots never reach the runtime write', async () => {
  const f = registryFixture();
  for (const activeChatIds of [null, 'chat', {}, [123], ['chat', null], [''], [' ']]) {
    await assert.rejects(f.api.upsertAgent({ ...report, activeChatIds }), /invalid activeChatIds/);
  }
  assert.equal(f.writes.length, 0);
  const gated = registryFixture({ gate: async () => { throw new Error('migration 062 missing'); } });
  await assert.rejects(gated.api.upsertAgent({ ...report, activeChatIds: ['chat'] }), /062/);
  assert.equal(gated.writes.length, 0);
});

test('callbacks update device liveness without renewing or replacing the runtime snapshot', async () => {
  const f = registryFixture();
  await f.api.recordCallback({ agentId: 'agent', version: '1.0.0', type: 'progress' });
  const updates = f.writes.filter(({ sql }) => /UPDATE weacon_agents/.test(sql));
  assert.equal(updates.length, 1);
  assert.match(updates[0].sql, /last_report_at = CURRENT_TIMESTAMP/);
  assert.doesNotMatch(updates[0].sql, /runtime_report_at|active_chats/);
});

test('Pi preserves terminal failures without persisting ordinary chat output', async () => {
  const f = registryFixture();
  const request = { agentId: 'agent', actionId: 'turn', actionType: 'task-chat-send-pi', version: '1.0.0' };
  for (const type of ['started', 'progress', 'chat-done']) {
    await f.api.recordCallback({ ...request, type, payload: { text: 'private' } });
  }
  await f.api.recordCallback({ ...request, type: 'chat-failed', payload: { operation: 'compact' } });
  const payload = { chatId: 'chat', error: '401 Unauthorized', ok: false };
  const result = await f.api.recordCallback({ ...request, type: 'chat-failed', payload });
  const persisted = f.writes.filter(({ sql }) => /INSERT INTO weacon_callbacks/.test(sql));
  assert.equal(persisted.length, 1);
  assert.equal(result.id, 1);
  assert.deepEqual(JSON.parse(persisted[0].args[5]), payload);
});

test('SSE and WS channel liveness cannot refresh runtime snapshots; WS switches invalidate them', async () => {
  const writes = [];
  const rds = { executeWeacon: async (sql) => { writes.push(sql); return { affectedRows: 1 }; } };
  const modules = { 'server-only': {}, '../rds': rds, '../rds/schema': baseSchema, './session-chunk-retention': {} };
  const sse = load('module/agents/reverse-channel.ts', modules);
  await sse.setReverseConnection('agent', true);
  assert.match(writes.at(-1), /last_report_at = CURRENT_TIMESTAMP/);
  assert.doesNotMatch(writes.at(-1), /runtime_report_at|active_chats/);
  const ws = load('module/agents/ws-channel.ts', modules);
  const before = writes.length;
  assert.equal(await ws.heartbeatWsAgent('agent', 'connection'), true);
  for (const sql of writes.slice(before)) assert.doesNotMatch(sql, /runtime_report_at|active_chats/);
  await ws.registerWsAgent({ agentId: 'agent', ownerSsoId: 'owner', instanceId: 'new-instance' });
  const registration = writes.at(-1);
  assert.match(registration, /runtime_report_at = IF\(NOT \(instance_id <=> VALUES\(instance_id\)\) OR transport_mode <> 'reverse-ws', NULL, runtime_report_at\)/);
  assert.ok(registration.indexOf('runtime_report_at = IF') < registration.indexOf('instance_id = VALUES(instance_id)'));
});

test('report HTTP validation rejects the whole malformed snapshot before binding and persistence', async () => {
  const received = [];
  let bindingCalls = 0;
  const route = load('app/api/agents/report/route.ts', {
    'next/server': { NextResponse: { json: (body, options) => ({ body, status: options?.status ?? 200 }) } },
    '@/module/agents/registry': { upsertAgent: async (input) => received.push(input) },
    '@/module/devbox/keys': { resolveOwnerForReport: async () => { bindingCalls++; return { ok: true, ownerSsoId: 'owner' }; } },
    '@/module/analytics/events': {}, '@/module/scheduled-tasks/runtime': { startScheduledTaskRuntime() {} },
    '@/module/agents/restart': { resumeAgentRestarts() {} },
  });
  for (const activeChatIds of [null, [1], ['chat', null], [' '], {}]) {
    assert.equal((await route.POST({ json: async () => ({ ...report, auth: 'key', activeChatIds }) })).status, 400);
  }
  assert.equal(bindingCalls, 0);
  assert.equal(received.length, 0);
  for (const activeChatIds of [undefined, [], ['chat']]) {
    assert.equal((await route.POST({ json: async () => ({ ...report, auth: 'key', activeChatIds }) })).status, 200);
    assert.deepEqual(received.at(-1).activeChatIds, activeChatIds);
  }
});

test('snapshot schema gate pins migration 062 and checksum, accepts later schemas, and retries failures', async () => {
  const migration = read('module/rds/migrations/062_runtime_schedules_restart.sql');
  const checksum = createHash('sha256').update(migration).digest('hex');
  assert.match(migration, /`runtime_report_at` timestamp\(3\) NULL DEFAULT NULL/);
  assert.doesNotMatch(migration, /^(?:UPDATE|INSERT|DELETE)\b/m);
  const rows = [];
  const schema = load('module/rds/schema.ts', {
    'server-only': {}, './index': { queryOneWeaconRow: async (_sql, args) => rows.find((row) => row.version === args?.[0]) ?? null },
  });
  await assert.rejects(schema.ensureAgentRuntimeSnapshotSchema(), /062/);
  rows.push({ version: '062', checksum: 'wrong' });
  await assert.rejects(schema.ensureAgentRuntimeSnapshotSchema(), /062/);
  rows[0].checksum = checksum;
  rows.unshift({ version: '999', checksum: 'later-unrelated' });
  await schema.ensureAgentRuntimeSnapshotSchema();
});

function readFixture(file, overrides = {}) {
  const sql = [];
  const rds = {
    queryWeaconRows: async (statement) => { sql.push(statement); return []; },
    withWeaconTransaction: async (fn) => fn({ query: async (statement) => { sql.push(statement); return []; } }),
  };
  const modules = {
    'server-only': {}, 'node:crypto': { randomUUID }, '../rds': rds, '../rds/schema': baseSchema,
    './session-state-store.mjs': { createSessionStateStore: () => ({}) }, './chat-fork-store': {}, './turn-context': {},
    '../agents/registry': {}, './app-server': {}, './chat-preference-lock': {}, './subagent-injection-control': {},
    './linked-chat-sessions': {}, './providers': {}, './registry': {}, './resources': {}, './subagent-policy': {},
    '../auth/user-settings': {}, '../../app/lib/claudeAutoContinue.mjs': {}, './chat-message-queue-state.mjs': {},
    './bus': {}, './chat-steering': {}, './chat-delivery-ledger': {}, '../user-bot-gateway/group-task-permissions': {},
    '../../app/lib/chatMentions.mjs': {}, './chat-queue-retry': {}, ...overrides,
  };
  return { api: load(file, modules), sql };
}

test('chat lists and running locations read runtime freshness independently from callback liveness', async () => {
  const f = readFixture('module/tasks/registry.ts');
  await f.api.listChats('owner', 'task');
  await f.api.listRunningChatLocations('owner');
  assert.equal(f.sql.length, 2);
  for (const sql of f.sql) {
    assert.match(sql, /runtime_report_at/);
    assert.doesNotMatch(sql, /last_report_at/);
  }
  assert.match(f.sql[0], /runtime_report_at IS NULL OR a\.runtime_report_at < CURRENT_TIMESTAMP - INTERVAL 30 SECOND\) THEN 'stale'/);
  assert.match(f.sql[1], /agent\.runtime_report_at >= CURRENT_TIMESTAMP - INTERVAL 30 SECOND/);
});

test('Update All counts active chats per task on owned machines without changing sidebar results', async t => {
  const sqlite = await import('node:sqlite').catch(() => null);
  if (!sqlite) return t.skip('built-in SQLite requires Node 22+');
  const db = new sqlite.DatabaseSync(':memory:');
  t.after(() => db.close());
  db.function('JSON_CONTAINS', (list, value) => Number(JSON.parse(list).includes(JSON.parse(value))));
  db.function('SHA2', (text, bits) => text);
  db.exec(`
    CREATE TABLE weacon_agents (agent_id TEXT, owner_sso_id TEXT, active_chats TEXT, runtime_report_at TEXT);
    CREATE TABLE weacon_tasks (id INTEGER PRIMARY KEY, agent_id TEXT, task_id TEXT, name TEXT, owner_sso_id TEXT,
      workspace_kind TEXT DEFAULT 'task', pinned_at TEXT, created_at TEXT);
    CREATE TABLE weacon_task_chats (id INTEGER PRIMARY KEY, task_id TEXT, chat_id TEXT, chat_kind TEXT,
      owner_sso_id TEXT, provider TEXT DEFAULT 'codex', title TEXT, pinned_at TEXT, created_at TEXT, last_user_message_at TEXT, session_id TEXT);
    INSERT INTO weacon_agents VALUES ('a', 'owner', '["one","two","temp"]', CURRENT_TIMESTAMP),
      ('b', 'owner', '["old"]', datetime('now', '-1 minute')), ('c', 'other', '["foreign"]', CURRENT_TIMESTAMP);
    INSERT INTO weacon_tasks (agent_id,task_id,name) VALUES ('a','t1','同名'), ('a','t2','同名'), ('b','t3','过期'), ('c','t4','共享');
    INSERT INTO weacon_task_chats (task_id,chat_id,chat_kind) VALUES ('t1','one','task-chat'), ('t1','two','agent-chat'), ('t1','idle','task-chat'),
      ('t2','temp','temporary-chat'), ('t3','old','task-chat'), ('t4','foreign','task-chat');
    UPDATE weacon_task_chats SET title='置顶对话', pinned_at='2026' WHERE chat_id='one';
  `);
  let localReady = false;
  const { api } = readFixture('module/tasks/registry.ts', {
    '../rds/schema': { ...baseSchema, localChatsSchemaAvailable: async () => localReady },
    '../local-chats/discovery-policy.mjs': { buildLocalChatDiscovery },
    '../rds': { queryWeaconRows: async (sql, args) =>
      db.prepare(sql.replace('CURRENT_TIMESTAMP - INTERVAL 30 SECOND', "datetime('now', '-30 seconds')")).all(...args) },
  });
  let loggedIn = true;
  const route = load('app/api/tasks/running-chats/route.ts', {
    'next/headers': { cookies: () => ({ get: () => loggedIn ? { value: 'token' } : undefined }) },
    'next/server': { NextResponse: Response },
    '@/module/auth': { parseSession: () => ({ ssoId: 'owner' }) },
    '@/module/tasks/registry': api,
  });
  const get = (params = '') => route.GET(new Request('https://test/api/tasks/running-chats' + params));
  const summary = await (await get('?forUpdate=1&owner=other')).json();
  assert.deepEqual(summary, { ok: true, tasks: [
    { agent_id: 'a', task_id: 't1', task_name: '同名', chat_count: 2 },
    { agent_id: 'a', task_id: 't2', task_name: '同名', chat_count: 1 },
  ] });
  const sidebar = await (await get()).json();
  assert.deepEqual(sidebar.chats.map(row => row.chat_id), ['one', 'two']);
  assert.deepEqual(sidebar.chats[0], { agent_id: 'a', task_id: 't1', task_name: '同名', task_pinned: 0,
    chat_id: 'one', chat_title: '置顶对话', chat_kind: 'task-chat', provider: 'codex' });
  assert.equal(sidebar.chats[1].chat_kind, 'agent-chat');

  localReady = true;
  db.exec(`
    CREATE TABLE weacon_local_chat_bindings (chat_id TEXT, task_id TEXT, agent_id TEXT, owner_sso_id TEXT, hidden_at TEXT,
      provider TEXT, native_session_id TEXT, binding_generation TEXT);
    CREATE TABLE weacon_local_task_bindings (task_id TEXT, folder_id TEXT, hidden_at TEXT);
    CREATE TABLE weacon_devbox_keys (id INTEGER, agent_id TEXT, owner_sso_id TEXT, consumed_at TEXT, key_value TEXT);
    UPDATE weacon_agents SET active_chats='["one","two","temp","visible","hidden"]' WHERE agent_id='a';
    INSERT INTO weacon_tasks (agent_id,task_id,name,workspace_kind,pinned_at) VALUES ('a','local','本地','local','2026');
    INSERT INTO weacon_task_chats (task_id,chat_id,chat_kind,owner_sso_id,session_id) VALUES
      ('local','visible','local-chat','owner','native'), ('local','hidden','local-chat','owner','private');
    INSERT INTO weacon_local_task_bindings VALUES ('local','folder',NULL);
    INSERT INTO weacon_local_chat_bindings VALUES ('visible','local','a','owner',NULL,'codex','native',NULL),
      ('hidden','local','a','owner','2026','codex','private',NULL);
  `);
  const running = await (await get()).json();
  assert.deepEqual(running.chats.map(row => row.chat_id), ['visible', 'one', 'two']);
  assert.equal(running.chats[0].task_pinned, 1);
  assert.ok((await api.listRunningChatLocations('owner')).some(row => row.chat_id === 'hidden'));
  assert.equal((await api.listRunningTasksForUpdate('owner')).find(task => task.task_id === 'local').chat_count, 2);
  loggedIn = false;
  assert.equal((await get()).status, 401);
  assert.equal((await get('?forUpdate=1')).status, 401);
});

test('queue recovery requires a current complete snapshot before concluding a running turn is gone', async () => {
  const f = readFixture('module/tasks/chat-message-queue.ts');
  await f.api.listRecoverableChatQueueIds();
  assert.equal(await f.api.recoverOrphanedRunningChatMessages(), 0);
  assert.equal(f.sql.length, 2);
  assert.match(f.sql[0], /agent\.runtime_report_at IS NULL OR agent\.runtime_report_at < CURRENT_TIMESTAMP - INTERVAL 30 SECOND/);
  assert.match(f.sql[1], /agent\.runtime_report_at >= CURRENT_TIMESTAMP - INTERVAL 30 SECOND[\s\S]*NOT JSON_CONTAINS/);
  for (const sql of f.sql) assert.doesNotMatch(sql, /last_report_at/);
});

test('requirement chat summaries and User Bot queue recovery use the same snapshot lease', async () => {
  const queries = [];
  const team = load('module/teams/service.ts', {
    'server-only': {}, '../rds/schema': { ...baseSchema, ensureTaskRequirementSchema: noGate, ensureDevboxSharingSchema: noGate }, './errors': {},
    '../search/visibility.mjs': { buildDevboxSearchVisibility },
    '../tasks/task-chat-tree': load('module/tasks/task-chat-tree.ts', { 'server-only': {}, '../rds': {}, '../rds/schema': {} }),
    '../rds': {
      queryOneWeaconRow: async (sql) => sql.includes('FROM weacon_teams t') ? { archived_at: null, role: 'member' } : { id: 1 },
      queryWeaconRows: async (sql) => { queries.push(sql); return sql.includes('FROM weacon_tasks t') ? [{ task_id: 'task' }] : []; },
    },
  });
  await team.listRequirementTasks(1, 1, 'owner');
  const summary = queries.find((sql) => sql.includes('END AS run_state'));
  assert.ok(summary);
  assert.match(summary, /agent\.runtime_report_at IS NULL OR agent\.runtime_report_at < CURRENT_TIMESTAMP - INTERVAL 30 SECOND/);
  assert.doesNotMatch(summary, /last_report_at/);

  const bot = load('module/user-bot-gateway/store.ts', {
    'server-only': {}, 'node:crypto': { randomUUID }, '../rds/schema': baseSchema,
    '../rds': { queryWeaconRows: async (sql) => { queries.push(sql); return [{ target_chat_id: 'chat' }]; } },
    '../analytics/bot-links': {}, '../user-bots/credentials': {}, './commands': {}, './command-policy': {},
    './attachments': {}, './logs': {}, './external-app-policy.mjs': {},
  });
  assert.deepEqual(await bot.listQueuedBotChatIds(), ['chat']);
  assert.match(queries.at(-1), /agent\.runtime_report_at IS NULL OR agent\.runtime_report_at < CURRENT_TIMESTAMP - INTERVAL 30 SECOND/);
  assert.doesNotMatch(queries.at(-1), /last_report_at/);
});
