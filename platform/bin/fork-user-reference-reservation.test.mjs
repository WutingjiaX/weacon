import assert from 'node:assert/strict';
import fs from 'node:fs';
import * as crypto from 'node:crypto';
import test from 'node:test';
import ts from 'typescript';

function load(file, modules) {
  const compiled = ts.transpileModule(fs.readFileSync(new URL(`../${file}`, import.meta.url), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const exports = {};
  new Function('exports', 'require', compiled)(exports, (name) => {
    assert.ok(Object.hasOwn(modules, name), `Missing mock ${name}`);
    return modules[name];
  });
  return exports;
}
const identities = load('module/tasks/chat-fork.ts', { 'node:crypto': crypto });
const parentChat = { chat_id: 'parent-chat', task_id: 'task', owner_sso_id: 'chat-owner', provider: 'codex', session_id: 'native-parent' };
const sourceSession = { source_chat_id: 'evidence-chat', source_task_id: 'evidence-task', source_agent_id: 'source-agent',
  owner_sso_id: 'source-owner', session_id: 'evidence-session', provider: 'codex', title: 'Evidence', byte_size: 20, sha256: 'a'.repeat(64), snapshot_at: 'snapshot', status: 'ready' };

function fixture() {
  const state = { references: [], sessions: [], chats: [structuredClone(parentChat)] };
  const nativeRequests = [], sealed = new Map();
  let failBeforeCommit = false, failAfterCommit = false, available = true, capability = true, userCapability = true, acceptedOnly = false;
  const tx = {
    queryOne: async (sql, args = []) => {
      if (sql.includes('FROM weacon_tasks')) {
        const source = state.chats.find((chat) => chat.task_id === args[0] && chat.chat_id === args[1] && chat.owner_sso_id === args[2]);
        return source ? { task_id: 'task', agent_id: 'target-agent', status: 'ready', archive_job_id: null, deleting: false } : null;
      }
      if (sql.includes('FROM weacon_task_chats')) return state.chats.find((chat) => chat.chat_id === args[0]) ?? null;
      if (sql.includes("status = 'queued' OR")) return state.references.find((row) => row.status === 'queued') ?? null;
      if (sql.includes('FROM weacon_chat_user_references')) return state.references.find((row) => row.id === args[0]) ?? null;
      assert.fail(sql);
    },
    query: async (sql, args = []) => {
      if (sql.includes('EXISTS (SELECT 1 FROM weacon_chat_user_reference_sessions')) {
        return state.references.filter((ref) => !['deleting', 'deleted'].includes(ref.status)
          && state.sessions.some((session) => session.reference_id === ref.id && session.source_chat_id === args[0]));
      }
      if (sql.includes('FROM weacon_chat_user_reference_sessions')) return state.sessions.filter((row) => row.reference_id === args[0] && (!sql.includes("status = 'ready'") || row.status === 'ready'));
      if (sql.includes('created_at <')) return state.references.filter((ref) => !ref.used_at && ref.created_at < Date.now() - 86_400_000
        && sql.includes(`'${ref.status}'`));
      if (sql.includes('FROM weacon_chat_user_references')) return state.references.filter((ref) => ref.target_chat_id === args[0]);
      assert.fail(sql);
    },
    execute: async (sql, args) => {
      if (sql.includes('INSERT INTO weacon_chat_user_references')) {
        const [id, target_chat_id, target_task_id, target_agent_id, actor_sso_id, requirement_id, user_id, user_name, total, completed] = args;
        assert.equal(state.references.some((ref) => ref.id === id), false, 'reference ids are unique');
        state.references.push({ id, target_chat_id, target_task_id, target_agent_id, actor_sso_id, requirement_id, user_id, user_name,
          total, completed, status: 'fork_preparing', used_at: null, created_at: Date.now() });
      } else if (sql.includes('INSERT INTO weacon_chat_user_reference_sessions')) {
        const [reference_id, source_chat_id, source_task_id, source_agent_id, owner_sso_id, session_id, provider, title, transfer_id, byte_size, sha256, snapshot_at] = args;
        state.sessions.push({ reference_id, source_chat_id, source_task_id, source_agent_id, owner_sso_id, session_id, provider, title, transfer_id, byte_size, sha256, snapshot_at, status: 'ready', transfer_cleaned: 1 });
      } else if (sql.includes('INSERT INTO weacon_task_chats')) {
        state.chats.push({ chat_id: args[0], task_id: args[1], owner_sso_id: args[2], session_id: args[3], provider: args[4] });
      } else if (sql.includes('UPDATE weacon_chat_user_references')) {
        const ref = state.references.find((row) => row.id === args[0]);
        ref.status = sql.includes("status = 'ready'") ? 'ready' : 'deleting';
        if (sql.includes('used_at =')) ref.used_at = 'used';
      } else if (sql.includes('UPDATE weacon_chat_user_reference_sessions')) {
        for (const session of state.sessions.filter((row) => row.reference_id === args[0])) session.status = 'deleting';
      } else assert.fail(sql);
      return { affectedRows: 1 };
    },
  };
  const rds = {
    executeWeacon: tx.execute, queryWeaconRows: tx.query, queryOneWeaconRow: tx.queryOne,
    withWeaconTransaction: async (fn) => {
      const before = structuredClone(state);
      let result;
      try {
        result = await fn(tx);
        if (failBeforeCommit && state.chats.length > before.chats.length) { failBeforeCommit = false; throw new Error('database commit failed'); }
      } catch (error) { Object.assign(state, before); throw error; }
      if (failAfterCommit && state.chats.length > before.chats.length) { failAfterCommit = false; throw new Error('commit response lost'); }
      return result;
    },
  };
  const schema = { ensureUserSessionReferenceSchema: async () => {}, userSessionReferenceSchemaAvailable: async () => available };
  const store = load('module/tasks/chat-fork-store.ts', { 'server-only': {}, '../rds': rds, '../rds/schema': schema,
    './chat-fork': identities, 'node:crypto': crypto });
  const references = load('module/tasks/user-session-reference-store.ts', { 'server-only': {}, '../rds': rds, '../rds/schema': schema, 'node:crypto': crypto });
  const params = { params: { chatId: parentChat.chat_id } };
  const route = load('app/api/tasks/chat/[chatId]/route.ts', {
    'node:crypto': crypto,
    'next/headers': { cookies: () => ({ get: () => ({ value: 'cookie' }) }) },
    'next/server': { NextResponse: { json: (body, init) => ({ ...body, statusCode: init?.status ?? 200 }) } },
    '@/module/auth': { parseSession: () => ({ ssoId: 'devbox-owner' }) },
    '@/module/tasks/chat-fork': identities, '@/module/tasks/chat-fork-store': store, '@/module/rds/schema': schema,
    '@/module/tasks/chat-status-service': {},
    '@/module/local-chats/tree-path': {},
    '@/module/tasks/registry': { getChatForOperator: async () => parentChat,
      getTaskForChatOwner: async () => ({ task_id: 'task', agent_id: 'target-agent' }), listChatResourceIds: async () => [] },
    '@/module/agents/registry': { dispatchAction: async (_agent, action) => {
      if (action.type === 'aiagent-capabilities') return { ok: true, body: { ok: true, result: { userSessionReferenceFork: capability ? 1 : 0, userSessionReferences: userCapability ? 1 : 0 } } };
      nativeRequests.push(action.payload);
      if (acceptedOnly) return { ok: true, status: 202, body: { ok: true, status: 'running' } };
      const id = action.payload.newChatId;
      if (!sealed.has(id)) sealed.set(id, { snapshotVersion: 1, resourceMappings: [],
        userReferenceMappings: (action.payload.userReferenceMappings ?? []).map((mapping) => ({ ...mapping,
          sessions: state.sessions.filter((row) => row.reference_id === mapping.targetReferenceId).map((row) => ({
            sourceChatId: row.source_chat_id, sessionId: row.session_id, provider: row.provider, byteSize: row.byte_size, sha256: row.sha256,
          })),
        })) });
      return { ok: true, body: { ok: true, result: sealed.get(id) } };
    } },
  });
  const addSource = (id = 'parent-reference', patch = {}) => {
    state.references.push({ id, target_chat_id: parentChat.chat_id, target_task_id: 'task', target_agent_id: 'target-agent', actor_sso_id: 'original-actor',
      requirement_id: 7, user_id: 'evidence-user', user_name: 'Evidence user', status: 'ready', total: 1, completed: 1, used_at: 'used', created_at: Date.now(), ...patch });
    state.sessions.push({ ...sourceSession, reference_id: id });
  };
  const post = (requestId) => route.POST({ json: async () => ({ requestId, userReferenceMappings: [{ sourceReferenceId: 'forged' }] }) }, params);
  const input = (requestId) => ({ source: parentChat, chatId: identities.forkIdentity(requestId, 'chat', parentChat.chat_id),
    sessionId: identities.forkIdentity(requestId, 'session', parentChat.chat_id), agentId: 'target-agent' });
  return { state, store, references, post, input, addSource, nativeRequests, sealed,
    commitFailure: (after) => { if (after) failAfterCommit = true; else failBeforeCommit = true; },
    availability: (value) => { available = value; }, capability: (value) => { capability = value; }, acceptedOnly: (value) => { acceptedOnly = value; }, legacyAgent: () => { capability = false; userCapability = false; } };
}

test('fork reserves independent source indices before dispatch and atomically activates the sealed snapshots', async () => {
  const f = fixture(), requestId = crypto.randomUUID();
  f.addSource();
  const reserved = await f.store.reserveForkUserReferences(f.input(requestId));
  const mapping = reserved.mappings[0];
  assert.equal(f.state.chats.length, 1, 'a pending fork does not expose a Chat');
  assert.equal(f.state.references[1].status, 'fork_preparing');
  assert.equal(f.state.references[1].used_at, null);
  assert.equal((await f.references.claimUserSessionReference()), null, 'ordinary preparation never consumes a fork reservation');
  assert.notEqual(mapping.targetReferenceId, mapping.sourceReferenceId);
  assert.equal(mapping.targetReferenceId, identities.forkUserReferenceIdentity(f.input(requestId).chatId, mapping.sourceReferenceId));
  assert.equal((await f.post(requestId)).ok, true);
  const child = f.state.references.find((ref) => ref.id === mapping.targetReferenceId);
  assert.equal(child.status, 'ready');
  assert.equal(child.used_at, 'used');
  assert.equal(child.actor_sso_id, 'original-actor', 'a manager cannot overwrite the historical actor');
  assert.deepEqual(f.nativeRequests[0].userReferenceMappings, reserved.mappings);
});

test('metadata failure still leaves reverse indices so source deletion cancels the pending fork and prevents revival', async () => {
  const f = fixture(), requestId = crypto.randomUUID();
  f.addSource(); f.commitFailure(false);
  assert.equal((await f.post(requestId)).statusCode, 503);
  assert.equal(f.state.chats.length, 1);
  const childId = f.input(requestId).chatId;
  assert.equal(f.state.references.find((ref) => ref.target_chat_id === childId).status, 'fork_preparing');
  await f.references.scheduleUserSessionReferenceCleanup({ sourceChatId: sourceSession.source_chat_id });
  const pending = f.state.references.find((ref) => ref.target_chat_id === childId);
  assert.equal(pending.status, 'deleting');
  assert.equal(f.state.sessions.find((session) => session.reference_id === pending.id).status, 'deleting');
  const cancelled = await f.post(requestId);
  assert.equal(cancelled.statusCode, 409);
  assert.equal(cancelled.retryable, false, 'the next UI attempt must get a fresh fork id');
  assert.equal(f.nativeRequests.length, 1, 'a late retry cannot dispatch the cancelled fork');
  assert.equal(f.state.chats.length, 1);
});

test('a commit whose response was lost is discovered idempotently and never discarded as an orphan', async () => {
  const f = fixture(), requestId = crypto.randomUUID();
  f.addSource(); f.commitFailure(true);
  assert.equal((await f.post(requestId)).statusCode, 503);
  assert.equal(f.state.chats.length, 2);
  assert.equal((await f.post(requestId)).ok, true);
  assert.equal(f.nativeRequests.length, 1);
  f.state.references.forEach((ref) => { ref.created_at = Date.now() - 2 * 86_400_000; });
  await f.references.expireUnusedUserSessionReferences();
  assert.equal(f.state.references.find((ref) => ref.target_chat_id !== parentChat.chat_id).status, 'ready');
});

test('source additions do not enter an already frozen fork and empty sealed snapshots retire later reservations', async () => {
  for (const initiallyEmpty of [false, true]) {
    const f = fixture(), requestId = crypto.randomUUID();
    if (!initiallyEmpty) f.addSource();
    f.commitFailure(false);
    assert.equal((await f.post(requestId)).statusCode, 503);
    f.addSource('later-reference');
    assert.equal((await f.post(requestId)).ok, true);
    const active = f.state.references.filter((ref) => ref.target_chat_id !== parentChat.chat_id && ref.status === 'ready');
    assert.equal(active.length, initiallyEmpty ? 0 : 1);
    if (initiallyEmpty) assert.equal(f.state.references.find((ref) => ref.target_chat_id !== parentChat.chat_id).status, 'deleting');
  }
});

test('abandoned reservations expire after a day, mismatch hashes roll back, and foreign scopes cannot reuse them', async () => {
  const f = fixture(), requestId = crypto.randomUUID();
  f.addSource(); f.commitFailure(false);
  await f.post(requestId);
  const childId = f.input(requestId).chatId;
  f.sealed.get(childId).userReferenceMappings[0].sessions[0].sha256 = 'b'.repeat(64);
  const mismatched = await f.post(requestId);
  assert.equal(mismatched.statusCode, 409);
  assert.equal(mismatched.retryable, false);
  assert.equal(f.state.chats.length, 1);
  await assert.rejects(f.store.reserveForkUserReferences({ ...f.input(requestId), source: { ...parentChat, owner_sso_id: 'foreign' } }), { code: 'FORK_USER_REFERENCE_INVALID' });
  f.state.references.find((ref) => ref.target_chat_id === childId).created_at = Date.now() - 2 * 86_400_000;
  await f.references.expireUnusedUserSessionReferences();
  assert.equal(f.state.references.find((ref) => ref.target_chat_id === childId).status, 'deleting');
});

test('schema-absent native forks remain compatible, while an old Agent cannot bypass frozen-reference capability', async () => {
  const f = fixture();
  f.availability(false); f.capability(false);
  assert.equal((await f.post(crypto.randomUUID())).ok, true);
  assert.equal(Object.hasOwn(f.nativeRequests[0], 'userReferenceMappings'), false);
  f.availability(true);
  const rejected = await f.post(crypto.randomUUID());
  assert.equal(rejected.statusCode, 409);
  assert.match(rejected.error, /升级 weacon-agent/);
});


test('after schema 060, a pre-User Agent retains ordinary native forks but cannot fork actual User data', async () => {
  const f = fixture();
  f.legacyAgent();
  assert.equal((await f.post(crypto.randomUUID())).ok, true);
  assert.deepEqual(f.nativeRequests[0].userReferenceMappings, []);
  f.addSource();
  const rejected = await f.post(crypto.randomUUID());
  assert.equal(rejected.statusCode, 409);
  assert.match(rejected.error, /升级 weacon-agent/);
  assert.equal(f.nativeRequests.length, 1);
});


test('an accepted/running transport acknowledgement cannot commit or retire unsealed User reservations', async () => {
  const f = fixture(), requestId = crypto.randomUUID();
  f.addSource(); f.acceptedOnly(true);
  const pending = await f.post(requestId);
  assert.equal(pending.statusCode, 503);
  assert.equal(pending.retryable, true);
  assert.equal(f.state.chats.length, 1);
  assert.equal(f.state.references.find((ref) => ref.target_chat_id === f.input(requestId).chatId).status, 'fork_preparing');
  f.acceptedOnly(false);
  assert.equal((await f.post(requestId)).ok, true);
  assert.deepEqual(f.nativeRequests[0], f.nativeRequests[1]);
});
