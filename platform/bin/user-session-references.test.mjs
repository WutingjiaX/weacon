import { currentSchema } from './schema-test-contract.mjs';
import assert from 'node:assert/strict';
import { randomUUID, createHash } from 'node:crypto';
import fs from 'node:fs';
import test from 'node:test';
import ts from 'typescript';

let DatabaseSync;
try { ({ DatabaseSync } = await import('node:sqlite')); } catch { /* Node 18 compatibility. */ }

function load(relative, modules) {
  const source = fs.readFileSync(new URL(relative, import.meta.url), 'utf8');
  const code = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  const exports = {};
  new Function('exports', 'require', code)(exports, (name) => {
    assert.ok(Object.hasOwn(modules, name), `Missing mock ${name}`);
    return modules[name];
  });
  return exports;
}
function sourcesApi(rds = {}, teams = {}) {
  const initiators = load('../app/lib/chatInitiators.ts', {});
  return load('../module/tasks/user-session-reference-sources.ts', {
    'server-only': {}, '../../app/lib/chatInitiators': initiators, '../rds': rds,
    '../rds/schema': { ensureTaskRequirementSchema: async () => {} }, '../teams': teams,
  });
}
function chat(id, owner, patch = {}) {
  return { chat_id: id, chat_kind: 'task-chat', task_id: `task-${id}`, task_name: 'Task', agent_id: `agent-${id}`, owner_sso_id: owner,
    owner_name: owner, owner_email: `${owner}@example.test`, owner_avatar: null,
    parent_chat_id: null, inquiry_source_sso_id: null, inquiry_source_name: null,
    inquiry_source_email: null, inquiry_source_avatar: null, session_id: `session-${id}`,
    provider: 'codex', title: `title-${id}`, ...patch };
}

test('User groups all requirement chats by initiator, including children, and preserves actual session execution owner', () => {
  const api = sourcesApi();
  const result = api.aggregateUserSessionReferenceCandidates([
    chat('own', 'me'), chat('a', 'alice'), chat('b', 'alice'),
    chat('inquiry', 'bob', { inquiry_source_sso_id: 'alice', inquiry_source_name: 'Alice', inquiry_source_email: 'alice@example.test' }),
    chat('child', 'executor', { parent_chat_id: 'inquiry' }),
    chat('empty', 'carol', { session_id: null }),
    chat('a', 'alice'), // duplicate response rows cannot duplicate a session
  ], ['me'], 'own');
  const alice = result.find((user) => user.userId === 'alice');
  assert.equal(alice.chatCount, 4);
  assert.equal(alice.sessionCount, 4);
  assert.equal(alice.enabled, true);
  assert.equal(alice.sources.find((source) => source.chatId === 'child').ownerSsoId, 'executor');
  assert.equal(alice.sources.find((source) => source.chatId === 'inquiry').agentId, 'agent-inquiry');
  assert.equal(result.some((user) => ['me', 'bob', 'executor'].includes(user.userId)), false);
  assert.deepEqual(result.find((user) => user.userId === 'carol'), {
    kind: 'user', userId: 'carol', label: 'carol', name: 'carol', email: 'carol@example.test', avatar: null,
    chatCount: 1, sessionCount: 0, enabled: false, sources: [],
  });
});

test('self filtering accepts case insensitive SSO/email aliases and excludes current chat', () => {
  const result = sourcesApi().aggregateUserSessionReferenceCandidates([
    chat('alias', 'old-id', { owner_email: 'ME@example.test' }), chat('current', 'other'), chat('keep', 'other'),
  ], ['me@example.test'], 'current');
  assert.equal(result.length, 1);
  assert.equal(result[0].chatCount, 1);
  assert.equal(result[0].sources[0].chatId, 'keep');
});

test('list authorizes requirement access and includes archived sources without task ready restriction', async () => {
  const calls = [];
  const api = sourcesApi({
    queryOneWeaconRow: async () => ({ requirement_id: 7 }),
    queryWeaconRows: async (sql, args) => {
      calls.push({ sql, args });
      return sql.includes('FROM weacon_users') ? [{ sso_id: 'me', email: 'me@example.test' }] : [chat('history', 'alice')];
    },
  }, { resolveRequirementForTask: async (id, actor) => { assert.equal(id, 7); assert.deepEqual(actor, ['me']); } });
  const result = await api.listUserSessionReferenceCandidates({ taskId: 'task', actorIds: ['me'] });
  assert.equal(result[0].sources[0].chatId, 'history');
  assert.doesNotMatch(calls[0].sql, /archived_at IS NULL|status = 'ready'/);
  assert.match(calls[0].sql, /task\.requirement_id = \?/);
  assert.match(calls[0].sql, /tc\.chat_kind IN \('task-chat', 'agent-chat'\)/);
  assert.deepEqual(calls[0].args, [7]);
});

test('User picker and preparation use the same initiator, with separate single-chat eligibility', () => {
  const [user] = sourcesApi().aggregateUserSessionReferenceCandidates([
    chat('agent', 'alice', { chat_kind: 'agent-chat' }),
    chat('child', 'executor', { parent_chat_id: 'agent' }),
    chat('draft', 'alice', { session_id: null, title: null }),
    chat('single', 'alice', { provider: 'antigravity', chat_kind: 'agent-chat' }),
    chat('agent', 'alice', { chat_kind: 'agent-chat' }),
  ], ['me'], 'current', true);
  assert.equal(user.userId, 'alice');
  assert.equal(user.chatCount, 4);
  assert.equal(user.sessionCount, 2);
  assert.deepEqual(user.sources.map((item) => item.chatId), ['agent', 'child']);
  assert.deepEqual(user.chats.map(({ chatId, chatKind, enabled }) => [chatId, chatKind, enabled]), [
    ['agent', 'agent-chat', true], ['child', 'task-chat', true], ['draft', 'task-chat', false], ['single', 'agent-chat', true],
  ]);
  assert.equal(user.chats[2].label, '未命名会话');
  assert.equal(user.chats[3].singleOnly, true);
});

test('Agent-only requirement returns other initiators and safe per-chat options for the actual source Task',
  { skip: !DatabaseSync && 'built-in SQLite requires Node 22+' }, async (t) => {
    const db = new DatabaseSync(':memory:');
    t.after(() => db.close());
    db.exec(`CREATE TABLE weacon_tasks (task_id TEXT, name TEXT, agent_id TEXT, requirement_id INTEGER, workspace_kind TEXT, status TEXT);
      CREATE TABLE weacon_task_chats (id INTEGER PRIMARY KEY, chat_id TEXT, task_id TEXT, chat_kind TEXT, owner_sso_id TEXT,
        parent_chat_id TEXT, session_id TEXT, provider TEXT, title TEXT, settings_json TEXT, created_at TEXT);
      CREATE TABLE weacon_users (sso_id TEXT, name TEXT, email TEXT, avatar TEXT);
      CREATE TABLE weacon_chat_collaborations (chat_id TEXT, source_owner_sso_id TEXT);
      INSERT INTO weacon_tasks VALUES ('source','Source','a',296,'task','ready'), ('other','Review','b',296,'task','archived'),
        ('forged','Outside','c',297,'task','ready'), ('deleted','Deleted','d',296,'task','deleting');
      INSERT INTO weacon_users VALUES ('me','Viewer','me@example.test',NULL),('alias','Alias','ME@example.test',NULL),
        ('alice','Alice','alice@example.test',NULL);`);
    const add = (id, task, owner, kind = 'agent-chat', settings = null) => db.prepare(
      'INSERT INTO weacon_task_chats (chat_id, task_id, owner_sso_id, chat_kind, session_id, provider, title, settings_json) VALUES (?,?,?,?,?,?,?,?)',
    ).run(id, task, owner, kind, 'private-session', 'codex', id, settings);
    add('current', 'source', 'delegate');
    add('mine', 'source', 'alias');
    add('one', 'other', 'alice');
    add('two', 'other', 'alice');
    add('unrelated', 'forged', 'alice', 'task-chat');
    add('temporary', 'source', 'alice', 'temporary-chat');
    add('feature', 'source', 'alice', 'feature-chat');
    add('removed', 'deleted', 'alice');
    add('deleting', 'other', 'alice', 'agent-chat', '{"userReferencesDeleting":true}');
    const authorized = [];
    let denied = false;
    const sources = sourcesApi({
      queryOneWeaconRow: async (sql, args) => db.prepare(sql).get(...args),
      queryWeaconRows: async (sql, args) => db.prepare(sql).all(...args),
    }, { resolveRequirementForTask: async (id, actorIds) => {
      authorized.push([id, actorIds]);
      if (denied) throw new Error('团队不存在');
    } });
    const route = load('../app/api/tasks/chat/[chatId]/mentions/route.ts', {
      'next/server': { NextResponse: { json: (body) => body } },
      'next/headers': { cookies: () => ({ get: () => ({ value: 'session' }) }) },
      '@/module/auth': { parseSession: () => ({ ssoId: 'me' }) }, '@/module/teams/http': { teamActorIds: (actor) => [actor.ssoId] },
      '@/module/tasks/claude': { getInteractiveChatContext: async () => ({
        chat: { chat_id: 'current', chat_kind: 'agent-chat', provider: 'codex' }, task: { task_id: 'source', repos: [] },
      }) },
      '@/module/tasks/user-session-reference-sources': sources,
      '@/module/tasks/app-server': { chatSettings: () => ({}) }, '@/module/agents/access': { DevboxAccessError: class extends Error {} },
      '@/module/tasks/registry': {}, '@/module/tasks/shared-chat-file-candidates': {}, '@/module/agents/files': {}, '@/app/lib/skillSearch.mjs': {},
    });
    const get = (extra = '') => route.GET({ url: `https://test/mentions?kinds=user&taskId=forged${extra}` }, { params: { chatId: 'current' } });
    const { items } = await get('&includeUserChats=1');
    assert.deepEqual(authorized, [[296, ['me']]]);
    assert.deepEqual(items.map(({ userId, enabled, sessionCount }) => [userId, enabled, sessionCount]), [['alice', true, 2]]);
    assert.equal('sources' in items[0], false);
    assert.deepEqual(items[0].chats, ['two', 'one'].map((chatId) => ({
      id: `chat:${chatId}`, kind: 'chat', chatId, chatKind: 'agent-chat', provider: 'codex', label: chatId, taskName: 'Review', enabled: true,
    })));
    const legacy = await get('&q=ali');
    assert.equal('chats' in legacy.items[0], false);
    assert.equal(legacy.items[0].sessionCount, 2);
    const [user] = await sources.listUserSessionReferenceCandidates({ taskId: 'source', actorIds: ['me'], currentChatId: 'current' });
    assert.deepEqual(user.sources.map((source) => source.chatId), ['two', 'one']);
    denied = true;
    assert.deepEqual(await get('&includeUserChats=1'), { ok: false, error: '团队不存在' });
  });

function storeApi(tx) {
  return load('../module/tasks/user-session-reference-store.ts', {
    'server-only': {}, 'node:crypto': { randomUUID },
    '../rds': { withWeaconTransaction: async (fn) => fn(tx),
      executeWeacon: tx.execute, queryOneWeaconRow: tx.queryOne, queryWeaconRows: tx.query },
    '../rds/schema': { ensureUserSessionReferenceSchema: async () => {}, userSessionReferenceSchemaAvailable: async () => true },
  });
}
const createInput = { targetChatId: 'target', targetTaskId: 'task', targetAgentId: 'agent', actorSsoId: 'me',
  requirementId: 7, userId: 'alice', userName: 'Alice', sources: [{ chatId: 'source', taskId: 'source-task',
    agentId: 'source-agent', ownerSsoId: 'source-owner', sessionId: 'source-session', provider: 'codex', title: 'source' }] };

test('creation refuses archived/missing target and stale source before any insert', async () => {
  for (const target of [null, { archived_at: 'yesterday' }, { status: 'deleting' }, { status: 'archiving' }, { archive_job_id: 'pending-job' }]) {
    const writes = [];
    const api = storeApi({ queryOne: async () => target,
      execute: async (...args) => { writes.push(args); return { affectedRows: 1 }; } });
    await assert.rejects(api.createUserSessionReference(createInput), /归档|删除|变更/);
    assert.equal(writes.length, 0);
  }
  const writes = [];
  const api = storeApi({ queryOne: async (sql) => sql.includes('FROM weacon_tasks WHERE')
    ? { status: 'ready_with_warnings', archived_at: null, requirement_id: 7, agent_id: 'agent' }
    : sql.includes('WHERE chat_id = ? AND task_id = ?') ? { chat_id: 'target' } : null,
  execute: async (...args) => { writes.push(args); return { affectedRows: 1 }; } });
  await assert.rejects(api.createUserSessionReference(createInput), /来源对话/);
  assert.equal(writes.length, 0);
});

test('creation deduplicates source chats and stores actual session owner/agent', async () => {
  const writes = [];
  const api = storeApi({ queryOne: async (sql) => {
    if (sql.includes('FROM weacon_tasks WHERE')) return { status: 'ready_with_warnings', archived_at: null, requirement_id: 7, agent_id: 'agent' };
    if (sql.includes("status IN ('queued','preparing','ready')")) return null;
    return { chat_id: 'exists', id: 'new-reference' };
  }, execute: async (sql, args) => { writes.push({ sql, args }); return { affectedRows: 1 }; } });
  await api.createUserSessionReference({ ...createInput, sources: [...createInput.sources, ...createInput.sources] });
  assert.equal(writes.length, 2);
  assert.equal(writes[0].args.at(-1), 1);
  assert.deepEqual(writes[1].args.slice(1, 7), ['source', 'source-task', 'source-agent', 'source-owner', 'source-session', 'codex']);
});

test('a lost preparation or cleanup lease cannot publish late results or erase newer work', async () => {
  const writes = [];
  const api = storeApi({ queryOne: async () => null,
    execute: async (sql, args) => { writes.push({ sql, args }); return { affectedRows: 0 }; } });
  assert.equal(await api.updateUserSessionReferenceSession('ref', 'chat', 'old-token', { byteSize: 2, sha256: 'abc', snapshotAt: new Date() }), false);
  assert.equal(await api.markUserSessionReferenceDeleted('ref', 'old-token'), false);
  assert.equal(writes.length, 0);
  assert.equal(await api.markUserSessionReferenceReady('ref', 'old-token'), false);
  assert.match(writes[0].sql, /lease_token = \?.*status = 'preparing'/s);
  assert.match(writes[0].sql, /lease_expires_at > CURRENT_TIMESTAMP/);
});

test('markUsed participates in caller transaction and rejects references belonging to another chat', async () => {
  const writes = [];
  const queries = [];
  const tx = { queryOne: async (sql, args) => { queries.push({ sql, args }); return args[1] === 'target' ? { status: 'ready' } : null; },
    execute: async (sql, args) => { writes.push({ sql, args }); return { affectedRows: 1 }; } };
  const api = storeApi({});
  await api.markUserSessionReferencesUsed(['ref'], 'target', tx);
  assert.match(queries[0].sql, /target_chat_id = \? FOR UPDATE/);
  assert.equal(writes.length, 1);
  await assert.rejects(api.markUserSessionReferencesUsed(['ref'], 'other', tx), /尚未准备完成|失效/);
  assert.equal(writes.length, 1);
});

test('cleanup only cancels unused drafts and invalidation preserves session metadata until purge succeeds', async () => {
  const queries = [], writes = [];
  const api = storeApi({ query: async () => [{ id: 'ref' }], queryOne: async (sql) => {
    queries.push(sql); return { id: 'ref' };
  }, execute: async (sql, args) => { writes.push({ sql, args }); return { affectedRows: 1 }; } });
  assert.equal(await api.cancelUnusedUserSessionReference('ref', 'target', 'me'), true);
  assert.match(queries[0], /used_at IS NULL/);
  assert.equal(writes.some((call) => /^DELETE/.test(call.sql)), false);
  assert.match(writes[0].sql, /lease_token = NULL/);
  await api.markUserSessionReferenceDeleted('ref', 'lease');
  assert.match(writes.at(-2).sql, /^DELETE FROM weacon_chat_user_reference_sessions/);
});

test('migration is additive, dependency gated by precise checksum, and platform startup requires the latest shipped migration', () => {
  const sql = fs.readFileSync(new URL('../module/rds/migrations/060_user_session_references.sql', import.meta.url), 'utf8');
  const schema = fs.readFileSync(new URL('../module/rds/schema.ts', import.meta.url), 'utf8');
  assert.equal((sql.match(/CREATE TABLE/g) ?? []).length, 3);
  assert.doesNotMatch(sql, /FOREIGN KEY|ALTER TABLE|DROP TABLE|INSERT INTO|^UPDATE /m);
  assert.ok(schema.includes(createHash('sha256').update(sql).digest('hex')));
  assert.ok(schema.includes(`const EXPECTED_VERSION = '${currentSchema.version}'`));
});


test('failed references schedule immediate cleanup while retaining the error for the draft UI', async () => {
  const writes = [], queries = [];
  const api = storeApi({ query: async (sql) => { queries.push(sql); return []; },
    queryOne: async () => ({ id: 'ref', status: 'failed', error: 'source offline' }),
    execute: async (sql, args) => { writes.push({ sql, args }); return { affectedRows: 1 }; } });
  assert.equal(await api.failUserSessionReference('ref', 'lease', 'source offline'), true);
  assert.match(writes[0].sql, /status = 'failed'/);
  assert.match(writes[1].sql, /status = 'deleting'/);
  await api.listUserSessionReferenceCleanup();
  assert.match(queries[0], /status = 'failed' AND EXISTS/);
  const claimed = await api.claimUserSessionReferenceCleanup('ref');
  assert.equal(claimed.status, 'failed');
  assert.equal(claimed.error, 'source offline');
  assert.ok(claimed.lease_token);
  await api.markUserSessionReferenceDeleted('ref', claimed.lease_token);
  assert.match(writes.at(-1).sql, /CASE WHEN status = 'failed' THEN 'failed' ELSE 'deleted' END/);
});

test('preparation and cleanup renewals require their current lease and reject invalid durations', async () => {
  const writes = [];
  const api = storeApi({ execute: async (sql, args) => { writes.push({ sql, args }); return { affectedRows: 1 }; } });
  assert.equal(await api.renewUserSessionReferenceLease('ref', 'token', 30_000), true);
  assert.deepEqual(writes[0].args, [30_000_000, 'ref', 'token']);
  assert.match(writes[0].sql, /lease_token = \?/);
  assert.match(writes[0].sql, /lease_expires_at > CURRENT_TIMESTAMP/);
  await assert.rejects(api.renewUserSessionReferenceLease('ref', 'token', -1), /Invalid reference lease/);
  assert.equal(writes.length, 1);
});

test('unused reference reuse rejects another actor or mismatched requirement/agent', async () => {
  const writes = [];
  for (const patch of [{ actor_sso_id: 'other' }, { target_agent_id: 'other' }, { requirement_id: 8 }]) {
    const api = storeApi({ queryOne: async (sql) => {
      if (sql.includes('FROM weacon_tasks WHERE')) return { status: 'ready', archived_at: null, requirement_id: 7, agent_id: 'agent' };
      if (sql.includes("status IN ('queued','preparing','ready')")) return {
        requirement_id: 7, target_agent_id: 'agent', actor_sso_id: 'me', ...patch,
      };
      return { chat_id: 'target' };
    }, execute: async (...args) => { writes.push(args); return { affectedRows: 1 }; } });
    await assert.rejects(api.createUserSessionReference(createInput), /其他操作者|需求已变更/);
  }
  assert.equal(writes.length, 0);
});

test('ready transfer caches have a durable retry list separate from published reference cleanup', async () => {
  const queries = [], writes = [];
  const api = storeApi({ query: async (sql) => { queries.push(sql); return [];
  }, execute: async (sql, args) => { writes.push({ sql, args }); return { affectedRows: 1 }; } });
  await api.listUserSessionReferenceTransferCleanup(5);
  assert.match(queries[0], /ref.status = 'ready' AND session.transfer_cleaned = 0/);
  assert.match(queries[0], /ref.target_agent_id/);
  await api.markUserSessionReferenceTransferCleaned('ref', 'source');
  assert.deepEqual(writes[0].args, ['ref', 'source']);
  assert.match(writes[0].sql, /SET transfer_cleaned = 1/);
  assert.doesNotMatch(writes[0].sql, /status =|DELETE/);
});
