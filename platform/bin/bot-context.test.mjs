import assert from 'node:assert/strict';
import * as crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import test from 'node:test';
import ts from 'typescript';
import { createSessionExportService } from '../module/tasks/session-export-service.mjs';

function load(file, modules = {}) {
  const exports = {};
  const code = ts.transpileModule(fs.readFileSync(new URL(`../module/${file}.ts`, import.meta.url), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  new Function('exports', 'require', code)(exports, (name) => name === 'node:crypto' ? crypto : modules[name] ?? {});
  return exports;
}
const source = { agentId: 'agent-a', taskId: 'task-a', chatId: 'source', provider: 'codex', turnId: 'turn-a' };
const ownerAccess = { source, botId: '1', appId: 'cli_bot', ownerIds: ['owner'], actorIds: ['owner'], isOwner: true,
  sourceTeamId: '1', allowCrossTeam: false };

function authorizationFixture() {
  let exists = true, ready = true, attribution = null;
  const bot = { bot_id: '1', app_id: 'cli_bot', owner_sso_id: 'owner', owner_open_id: 'open-owner',
    allow_group_mentions_from_others: 1, allow_cross_team_group_mentions: 0, team_id: '1', allow_shared_continue: 1 };
  let message = { sender_kind: 'user', sender_sso_id: 'owner', sender_open_id: 'open-owner' };
  const calls = [];
  const rds = {
    queryOneWeaconRow: async (sql, args) => {
      calls.push({ sql, args });
      assert.equal((sql.match(/\?/g) ?? []).length, args.length);
      if (sql.includes('origin.bot_id')) return exists && args[0] === source.chatId && args[3] === source.agentId ? bot : null;
      if (sql.includes('weacon_user_bot_messages')) return args[2] === source.turnId ? message : null;
      if (sql.includes('weacon_chat_message_attributions')) return attribution;
      assert.fail(`unexpected SQL: ${sql}`);
    },
    queryWeaconRows: async (_sql, args) => [{ sso_id: args[0] }],
  };
  const access = load('bot-context/access', { '../rds': rds, '../rds/schema': { botContextSchemaAvailable: async () => ready } });
  return { access, bot, calls, setMessage: (value) => { message = value; }, setAttribution: (value) => { attribution = value; },
    setExists: (value) => { exists = value; }, setReady: (value) => { ready = value; } };
}

test('actual Bot sender and exact Agent/Chat/turn bind authorization; no owner fallback for unknowns', async () => {
  const f = authorizationFixture();
  assert.equal((await f.access.authorizeBotContextSource(source)).isOwner, true);
  await assert.rejects(f.access.authorizeBotContextSource({ ...source, agentId: 'other-agent' }), { status: 403 });
  await assert.rejects(f.access.authorizeBotContextSource({ ...source, turnId: 'other-turn' }), { status: 403 });
  f.setMessage({ sender_kind: 'user', sender_sso_id: null, sender_open_id: 'open-owner' });
  assert.equal((await f.access.authorizeBotContextSource(source)).isOwner, true);
  f.setMessage({ sender_kind: 'user', sender_sso_id: null, sender_open_id: 'other-open' });
  await assert.rejects(f.access.authorizeBotContextSource(source), { status: 403 });
  f.setMessage({ sender_kind: 'app', sender_sso_id: 'owner', sender_open_id: 'open-owner' });
  await assert.rejects(f.access.authorizeBotContextSource(source), { status: 403 });
  f.setReady(false);
  await assert.rejects(f.access.authorizeBotContextSource(source), { status: 503 });
});

test('collaborator and shared continuation revocation is rechecked on each request', async () => {
  const f = authorizationFixture();
  f.setMessage({ sender_kind: 'user', sender_sso_id: 'member', sender_open_id: 'open-member' });
  const access = await f.access.authorizeBotContextSource(source);
  assert.equal(access.isOwner, false);
  assert.deepEqual(access.actorIds, ['member']);
  f.bot.allow_group_mentions_from_others = 0;
  await assert.rejects(f.access.authorizeBotContextSource(source), { status: 403 });
  f.bot.allow_group_mentions_from_others = 1;
  f.setMessage(null); f.setAttribution({ actor_sso_id: 'member' });
  assert.equal((await f.access.authorizeBotContextSource(source)).isOwner, false);
  f.bot.allow_shared_continue = 0;
  await assert.rejects(f.access.authorizeBotContextSource(source), { status: 403 });
  f.setExists(false);
  await assert.rejects(f.access.authorizeBotContextSource(source), { status: 403 });
});

// Execute production list/target SQL against a relational fixture, rather than
// returning preselected rows. SQLite supports the SELECT/LIKE/EXISTS used here.
function database() {
  const tables = {
    weacon_user_bots: { columns: 'id,owner_sso_id,conversation_enabled', rows: [[1, 'owner', 1], [2, 'owner', 1]] },
    weacon_task_chats: { columns: 'chat_id,task_id,owner_sso_id,title,provider,session_id', rows: [] },
    weacon_tasks: { columns: 'task_id,agent_id', rows: [['task-a', 'agent-a'], ['task-b', 'agent-b']] },
    weacon_requirements: { columns: 'id,team_id,name,deleted_at', rows: [[1, 1, '需求一', null], [2, 2, '100%完成', null], [3, 3, '无权需求', null]] },
    weacon_teams: { columns: 'id,archived_at', rows: [[1, null], [2, null], [3, null]] },
    weacon_team_members: { columns: 'team_id,user_id', rows: [[1, 'owner'], [2, 'owner'], [1, 'member']] },
    weacon_bot_chat_origins: { columns: 'chat_id,bot_id,chat_type,requirement_id,feishu_chat_id,chat_created_at', rows: [] },
    weacon_user_bot_group_worktrees: { columns: 'bot_id,feishu_chat_id,feishu_chat_name', rows: [[1, 'group-a', '原群名']] },
  };
  const add = (id, requirement = 1, bot = 1, chatType = 'group', time = '2026-10-01 00:00:00.000') => {
    tables.weacon_task_chats.rows.push([id, id === 'b' ? 'task-b' : 'task-a', 'owner', `标题 ${id}`, 'codex', `session-${id}`]);
    if (bot !== null) tables.weacon_bot_chat_origins.rows.push([id, bot, chatType, requirement, `group-${requirement === 1 ? 'a' : 'b'}`, time]);
  };
  for (const id of ['source', 'a', 'b']) add(id);
  add('c', 2); add('foreign', 1, 2); add('private', 1, 1, 'p2p'); add('platform', 1, null); add('inaccessible', 3);
  const calls = [];
  const query = async (sql, params) => {
    calls.push(sql);
    assert.equal((sql.match(/\?/g) ?? []).length, params.length);
    return JSON.parse(execFileSync('python3', ['-c', `
import json,sqlite3,sys
p=json.load(sys.stdin); c=sqlite3.connect(':memory:'); c.row_factory=sqlite3.Row
for name,t in p['tables'].items():
 c.execute('CREATE TABLE '+name+' ('+','.join(k+(' INTEGER' if k in ['id','bot_id','requirement_id','team_id','conversation_enabled'] else ' TEXT') for k in t['columns'].split(','))+')')
 if t['rows']: c.executemany('INSERT INTO '+name+' VALUES ('+','.join('?' for _ in t['rows'][0])+')',t['rows'])
print(json.dumps([dict(r) for r in c.execute(p['sql'],p['params'])]))
`], { input: JSON.stringify({ tables, sql, params }), encoding: 'utf8' }));
  };
  const rds = { queryWeaconRows: query, queryOneWeaconRow: async (sql, args) => (await query(sql, args))[0] ?? null };
  const access = load('bot-context/access', { '../rds': rds });
  const list = load('bot-context/list', { '../rds': rds, './access': access });
  return { list: list.listBotContextChats, target: access.loadBotContextSession, resolve: access.resolveBotContextSession, add, calls,
    setNative: (id, sessionId) => { tables.weacon_task_chats.rows.find(r => r[0] === id)[5] = sessionId; } };
}

test('production SQL lists only the same Bot’s group origins across DevBoxes, with stable cursor ordering', async () => {
  const db = database(), options = { order: 'desc', limit: 1 };
  const first = await db.list(ownerAccess, options);
  assert.deepEqual(first.items.map((row) => row.chatId), ['c']);
  assert.equal(first.items[0].groupName, '100%完成');
  assert.equal(first.items[0].createdAt, '2026-10-01T00:00:00.000Z');
  assert.equal(first.hasMore, true);
  db.add('newer', 1, 1, 'group', '2026-10-02 00:00:00.000');
  const second = await db.list(ownerAccess, { ...options, cursor: first.nextCursor });
  const third = await db.list(ownerAccess, { ...options, cursor: second.nextCursor });
  assert.deepEqual([...first.items, ...second.items, ...third.items].map((row) => row.chatId), ['c', 'b', 'a']);
  assert.equal(third.hasMore, false);
  assert.equal(third.nextCursor, null);
  assert.equal((await db.target(ownerAccess, 'b')).agentId, 'agent-b');
  for (const id of ['foreign', 'private', 'platform', 'inaccessible', 'source']) await assert.rejects(db.target(ownerAccess, id), { status: 404 });
  await assert.rejects(db.list(ownerAccess, { ...options, query: 'changed', cursor: first.nextCursor }), /cursor/);
});

test('filters escape wildcard names and enforce both owner and actual actor team memberships', async () => {
  const db = database(), options = { order: 'asc', limit: 50 };
  assert.deepEqual((await db.list(ownerAccess, options)).items.map((row) => row.chatId), ['a', 'b', 'c']);
  assert.deepEqual((await db.list(ownerAccess, { ...options, query: '%' })).items.map((row) => row.chatId), ['c']);
  assert.equal((await db.list(ownerAccess, { ...options, since: '2026-10-01T08:00:01+08:00' })).items.length, 0);
  assert.deepEqual((await db.list(ownerAccess, { ...options, groupId: 'group-b' })).items.map((row) => row.chatId), ['c']);
  const collaborator = { ...ownerAccess, isOwner: false, actorIds: ['member'], allowCrossTeam: true };
  assert.deepEqual((await db.list(collaborator, options)).items.map((row) => row.chatId), ['a', 'b']);
  await assert.rejects(db.target(collaborator, 'c'), { status: 404 });
  assert.equal((await db.list({ ...collaborator, actorIds: ['stranger'] }, options)).items.length, 0);
});

test('source registration uses only the Chat transaction; action scope cannot be supplied by caller', async () => {
  let ready = true, schemaProbes = 0; const writes = [];
  const origins = load('bot-context/origins', { '../rds/schema': { botContextSchemaAvailable: async () => { schemaProbes++; return ready; } },
    '../rds': { queryOneWeaconRow: async (_sql, args) => args[0] === 'bot-chat' ? { bot_id: 7, app_id: 'cli_seven' } : null } });
  const tx = { execute: async (sql, args) => { writes.push({ sql, args }); return { affectedRows: 1 }; } };
  assert.equal(await origins.registerBotChatOrigin(tx, { chatId: 'bot-chat', conversationId: 'conversation', sourceMessageId: 19 }), true);
  assert.equal(schemaProbes, 0, 'the schema check must not acquire another connection inside the transaction');
  assert.deepEqual(writes[0].args, ['creation', 'conversation', 19, 'bot-chat']);
  assert.equal((writes[0].sql.match(/\?/g) ?? []).length, 4);
  const plain = { chatId: 'web-chat', taskId: 'task', botContext: { botId: 'forged' } };
  assert.equal((await origins.botContextDispatchPayload('agent', plain, 'turn')).botContext, undefined);
  const bot = await origins.botContextDispatchPayload('agent', { ...plain, chatId: 'bot-chat' }, 'turn');
  assert.deepEqual(bot.botContext, { version: 1, botId: '7', appId: 'cli_seven', turnId: 'turn' });
  assert.equal(plain.botContext.botId, 'forged', 'input is never mutated');
  ready = false;
  assert.equal((await origins.botContextDispatchPayload('agent', plain, 'turn')).botContext, undefined);
});

for (const migrated of [false, true]) test(`ten concurrent Bot Chat creations complete with a ten-connection pool (migration=${migrated})`, async () => {
  let available = 10, active = 0, schemaReadsInTransaction = 0, originWrites = 0, releaseBarrier;
  const waiters = [], barrier = new Promise((resolve) => { releaseBarrier = resolve; });
  const acquire = () => available ? (available--, Promise.resolve()) : new Promise((resolve) => waiters.push(resolve));
  const release = () => waiters.length ? waiters.shift()() : available++;
  const sql = fs.readFileSync(new URL('../module/rds/migrations/065_bot_context_group_environment.sql', import.meta.url));
  const rds = {
    queryOneWeaconRow: async () => {
      if (active) schemaReadsInTransaction++;
      await acquire();
      try { return migrated ? { version: '065', checksum: crypto.createHash('sha256').update(sql).digest('hex') } : null; }
      finally { release(); }
    },
    withWeaconTransaction: async (work) => {
      await acquire(); if (++active === 10) releaseBarrier(); await barrier;
      try { return await work({ execute: async (statement) => {
        if (statement.includes('INSERT INTO weacon_bot_chat_origins')) originWrites++;
        return { affectedRows: 1 };
      } }); }
      finally { active--; release(); }
    },
  };
  const schema = load('rds/schema', { './index': rds });
  const origins = load('bot-context/origins', { '../rds': rds, '../rds/schema': schema });
  const store = load('user-bot-gateway/store', { '../rds': rds, '../rds/schema': schema, '../bot-context/origins': origins });
  let timer;
  const jobs = Promise.all(Array.from({ length: 10 }, (_,index) => store.createAndBindBotChat({
    chatId: `chat-${index}`, taskId: `task-${index}`, conversationId: `conv-${index}`,
    ownerSsoId: 'owner', provider: 'pi', title: null, incrementGeneration: false,
  })));
  try {
    const completed = await Promise.race([jobs.then(() => true), new Promise((resolve) => { timer = setTimeout(() => resolve(false), 1000); })]);
    assert.equal(completed, true, 'Chat transactions must not wait for an extra pooled connection');
    assert.equal(schemaReadsInTransaction, 0);
    assert.equal(originWrites, migrated ? 10 : 0);
  } finally {
    clearTimeout(timer);
    // Only for cleanup if a regression deadlocked this in-memory pool.
    if (active) release();
    await jobs;
  }
});

test('Bot API rejects forged sources, IDs and invalid pagination before dispatch', () => {
  const api = load('bot-context/api', { '../tasks/providers': { isChatProvider: (p) => ['codex', 'pi', 'traex', 'claude-code'].includes(p) },
    './access': load('bot-context/access') });
  const valid = { agentId: source.agentId, sourceContext: { ...source, agentId: undefined }, operation: 'list' };
  delete valid.sourceContext.agentId;
  assert.equal(api.parseBotContextInput(valid).options.limit, 50);
  for (const body of [null, { ...valid, botId: 'other' }, { ...valid, sourceContext: { ...valid.sourceContext, actor: 'owner' } },
    { ...valid, limit: 0 }, { ...valid, order: 'random' }, { ...valid, since: '2026-10-01' }, { ...valid, operation: 'export-init', chatId: '../private' }]) {
    assert.throws(() => api.parseBotContextInput(body));
  }
});

test('migration gate verifies its own immutable checksum and tolerates later unrelated migrations', async () => {
  const sql = fs.readFileSync(new URL('../module/rds/migrations/065_bot_context_group_environment.sql', import.meta.url));
  let migration = null;
  const schema = load('rds/schema', { './index': { queryOneWeaconRow: async (_sql, args) => {
    assert.deepEqual(args, ['065']); return migration;
  } } });
  assert.equal(await schema.botContextSchemaAvailable(), false);
  migration = { version: '065', checksum: 'wrong' };
  await assert.rejects(schema.botContextSchemaAvailable(), /checksum/);
  migration.checksum = crypto.createHash('sha256').update(sql).digest('hex');
  assert.equal(await schema.botContextSchemaAvailable(), true);
});

test('authenticated Bot API streams existing snapshot protocol across Agents and checks revocation between chunks', async () => {
  const bytes = Buffer.alloc(768 * 1024 + 29, 'x');
  const hash = crypto.createHash('sha256').update(bytes).digest('hex');
  const exports = new Set(), calls = [];
  let bound = false, authorized = true, accesses = 0;
  const errors = load('bot-context/access');
  const target = { taskId: 'task-source-native', chatId: 'chat-source-native', provider: 'pi',
    sessionId: 'session-source-native', agentId: 'other-agent', requirementName: '历史需求', groupId: 'oc_other', chatName: '原生讨论' };
  const api = load('bot-context/api', {
    '../agents/registry': { getAgent: async () => ({ owner_sso_id: 'devbox-owner', device_type: 'local' }),
      dispatchAction: async (agentId, action) => {
        assert.equal(agentId, 'other-agent'); assert.equal(action.type, 'chat-session-transfer');
        const p = action.payload; calls.push(p.operation);
        let result;
        if (p.operation === 'download-init') { exports.add(p.exportId); result = { status: 'preparing' }; }
        else if (p.operation === 'download-status') result = { status: 'ready', exportId: p.exportId, byteSize: bytes.length, sha256: hash, snapshotAt: '2026-10-01T00:00:00Z' };
        else if (p.operation === 'download-read') result = { offset: p.offset, dataBase64: bytes.subarray(p.offset, p.offset + p.length).toString('base64') };
        else if (p.operation === 'download-cleanup') { exports.delete(p.exportId); result = {}; }
        else assert.fail('unexpected download operation');
        return { ok: true, status: 200, body: { ok: true, result } };
      } },
    '../devbox/keys': { authenticateBoundAgent: async (bearer) => ({ ok: bound && bearer === 'binding', ownerSsoId: 'devbox-owner' }) },
    '../tasks/providers': { isChatProvider: (value) => value === 'codex' },
    '../tasks/session-export-service.mjs': { createSessionExportService },
    './access': { ...errors, authorizeBotContextSource: async (input) => {
      assert.deepEqual(input, source); accesses++;
      if (!authorized) throw new errors.BotContextError('revoked', 403);
      return ownerAccess;
    }, loadBotContextSession: async (_access, chatId) => { assert.equal(chatId, target.chatId); return target; } },
  });
  const request = (operation, exportId, range) => api.handleBotContextRequest(new Request('http://platform/bot-context', {
    method: 'POST', headers: { authorization: 'Bearer binding', ...(range ? { range } : {}) },
    body: JSON.stringify({ agentId: source.agentId, sourceContext: { taskId: source.taskId, chatId: source.chatId, provider: source.provider, turnId: source.turnId },
      operation, chatId: target.chatId, ...(exportId ? { exportId } : {}) }),
  }));
  await assert.rejects(request('export-init'), { status: 401 });
  assert.equal(accesses, 0); assert.equal(calls.length, 0);
  bound = true;
  const created = await (await request('export-init')).json();
  assert.equal(created.taskId, target.taskId); assert.equal(created.chatName, '原生讨论');
  const state = await (await request('export-status', created.exportId)).json();
  assert.equal(state.sha256, hash);
  const resumed = await request('export-file', created.exportId, 'bytes=17-');
  assert.equal(resumed.status, 206); assert.equal(resumed.headers.get('x-weacon-session-sha256'), hash);
  assert.deepEqual(Buffer.from(await resumed.arrayBuffer()), bytes.subarray(17));
  const streaming = await request('export-file', created.exportId);
  const reader = streaming.body.getReader();
  assert.equal((await reader.read()).value.byteLength, 768 * 1024);
  const before = calls.filter((item) => item === 'download-read').length;
  authorized = false;
  await assert.rejects(reader.read(), /revoked/);
  assert.equal(calls.filter((item) => item === 'download-read').length, before, 'no new bytes are dispatched after access revocation');
  authorized = true;
  await request('export-cleanup', created.exportId);
  assert.equal(exports.size, 0);
});


test('Bot native Session ID lookup stays inside its ACL, requires exact identities and rejects ambiguities', async () => {
  const db = database();
  assert.equal((await db.resolve(ownerAccess, 'session-b', 'codex')).chatId, 'b');
  for (const id of ['session-foreign', 'session-private', 'session-platform', 'session-inaccessible', 'session-source']) {
    await assert.rejects(db.resolve(ownerAccess, id), { status: 404 });
  }
  db.add('alias'); db.setNative('alias', 'session-b');
  await assert.rejects(db.resolve(ownerAccess, 'session-b', 'codex'), { status: 409 });
  assert.equal((await db.resolve(ownerAccess, 'session-b', 'codex', 'b')).chatId, 'b');
  await assert.rejects(db.resolve(ownerAccess, 'session-b', 'pi', 'b'), { status: 404 });
  await assert.rejects(db.resolve(ownerAccess, 'session-b', 'codex', 'foreign'), { status: 404 });
});
