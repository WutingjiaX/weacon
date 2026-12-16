import assert from 'node:assert/strict';
import fs from 'node:fs';
import * as crypto from 'node:crypto';
import test from 'node:test';
import ts from 'typescript';

function load(file, modules) {
  const code = ts.transpileModule(fs.readFileSync(new URL(`../${file}`, import.meta.url), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const exports = {};
  new Function('exports', 'require', code)(exports, (name) => {
    assert.ok(Object.hasOwn(modules, name), `Missing mock ${name}`);
    return modules[name];
  });
  return exports;
}

// Let the real store predicates determine which actor can see/reuse/cancel a
// row. Omitting the actor predicate makes these behavioral tests fail.
function matches(sql, args, row) {
  return [...sql.matchAll(/\b(\w+) = \?/g)].every((item, index) => row[item[1]] === args[index]);
}
function fixture() {
  const references = [], sessions = [];
  let actor = 'alice';
  const tx = {
    queryOne: async (sql, args = []) => {
      if (sql.includes('FROM weacon_tasks WHERE')) return { status: 'ready', requirement_id: 7, agent_id: 'shared-agent' };
      if (sql.includes('FROM weacon_task_chats')) return { chat_id: 'chat' };
      if (sql.includes('FROM weacon_chat_user_references')) return references.find((row) => matches(sql, args, row)
        && (!sql.includes('used_at IS NULL') || !row.used_at)
        && (!sql.includes("status IN ('queued','preparing','ready')") || ['queued', 'preparing', 'ready'].includes(row.status))
        && (!sql.includes("status NOT IN ('deleting','deleted')") || !['deleting', 'deleted'].includes(row.status))) ?? null;
      assert.fail(`Unexpected query: ${sql}`);
    },
    query: async (sql, args = []) => sql.includes('FROM weacon_chat_user_reference_sessions')
      ? sessions.filter((row) => matches(sql, args, row))
      : references.filter((row) => matches(sql, args, row) && (!sql.includes("status <> 'deleted'") || row.status !== 'deleted')),
    execute: async (sql, args) => {
      if (sql.includes('INSERT INTO weacon_chat_user_references')) {
        const [id, target_chat_id, target_task_id, target_agent_id, actor_sso_id, requirement_id, user_id, user_name, total] = args;
        references.push({ id, target_chat_id, target_task_id, target_agent_id, actor_sso_id, requirement_id, user_id, user_name, total,
          completed: 0, status: 'queued', used_at: null });
      } else if (sql.includes('INSERT INTO weacon_chat_user_reference_sessions')) {
        const [reference_id, source_chat_id, source_task_id, source_agent_id, owner_sso_id, session_id, provider] = args;
        sessions.push({ reference_id, source_chat_id, source_task_id, source_agent_id, owner_sso_id, session_id, provider, status: 'ready' });
      } else if (sql.includes('UPDATE weacon_chat_user_references')) {
        const row = references.find((item) => item.id === args[0]);
        if (sql.includes("status = 'deleting'")) row.status = 'deleting';
        else if (sql.includes('SET used_at')) row.used_at = 'used';
        else assert.fail(`Unexpected update: ${sql}`);
      } else assert.match(sql, /UPDATE weacon_chat_user_reference_sessions/);
      return { affectedRows: 1 };
    },
  };
  const store = load('module/tasks/user-session-reference-store.ts', {
    'server-only': {}, 'node:crypto': crypto,
    '../rds': { withWeaconTransaction: async (fn) => fn(tx), executeWeacon: tx.execute, queryWeaconRows: tx.query, queryOneWeaconRow: tx.queryOne },
    '../rds/schema': { ensureUserSessionReferenceSchema: async () => {}, userSessionReferenceSchemaAvailable: async () => true },
  });
  const runtime = { startUserSessionReferenceRuntime: () => {} };
  const source = { chatId: 'source-chat', taskId: 'source-task', agentId: 'source-agent', ownerSsoId: 'carol', sessionId: 'session', provider: 'codex', title: 'Carol chat' };
  const service = load('module/tasks/user-session-references.ts', {
    'server-only': {}, '../rds': { queryOneWeaconRow: async () => ({ email: `${actor}@test` }) },
    '../agents/access': { requireDevboxUse: async () => {} },
    '../agents/registry': { dispatchAction: async () => ({ ok: true, body: { ok: true, result: { userSessionReferences: 1 } } }) },
    './registry': { getChatForOperator: async () => ({ chat_id: 'chat', task_id: 'task', owner_sso_id: 'alice' }),
      getTaskForChatOwner: async () => ({ task_id: 'task', agent_id: 'shared-agent', requirement_id: 7 }) },
    './user-session-reference-sources': { listUserSessionReferenceCandidates: async () => [{ userId: 'carol', label: 'Carol', enabled: true, sources: [source] }] },
    './user-session-reference-store': store, './user-session-reference-runtime': runtime,
  });
  const route = load('app/api/tasks/chat/[chatId]/user-references/route.ts', {
    'next/headers': { cookies: () => ({ get: () => ({ value: 'cookie' }) }) },
    'next/server': { NextResponse: { json: (body, init) => ({ body, status: init?.status ?? 200 }) } },
    '@/module/auth': { parseSession: () => ({ ssoId: actor }) },
    '@/module/agents/access': { DevboxAccessError: class extends Error {} },
    '@/module/teams/http': { teamErrorResponse: (error) => { throw error; } },
    '@/module/tasks/user-session-reference-store': store,
    '@/module/tasks/user-session-references': service,
    '@/module/tasks/user-session-reference-runtime': runtime,
  });
  const params = { params: { chatId: 'chat' } };
  return { references, store, service,
    as: (nextActor) => { actor = nextActor; },
    prepare: async (extra = {}) => (await route.POST({ json: async () => ({ userId: 'carol', ...extra }) }, params)).body.reference,
    progress: async (ids = []) => (await route.GET(new Request(`http://test/user-references?referenceIds=${ids.join(',')}`), params)).body.references,
    progressResponse: async (ids = []) => (await route.GET(new Request(`http://test/user-references?referenceIds=${ids.join(',')}`), params)).body,
    remove: (query) => route.DELETE(new Request(`http://test/user-references?${query}`), params),
    resolve: (referenceId) => service.resolveUserSessionReferences({ actorSsoId: actor, chatId: 'chat',
      mentions: [{ kind: 'user', userId: 'carol', referenceId, token: '@user:carol' }] }),
  };
}

test('two authorized operators prepare independent snapshots and reuse only their own draft', async () => {
  const f = fixture();
  const alice = await f.prepare();
  f.as('bob');
  const bob = await f.prepare({ actorSsoId: 'alice', referenceId: alice.id });
  assert.notEqual(alice.id, bob.id);
  assert.equal((await f.prepare()).id, bob.id);
  f.as('alice');
  assert.equal((await f.prepare()).id, alice.id);
  assert.equal(f.references.length, 2);
  assert.deepEqual(f.references.map((row) => row.actor_sso_id), ['alice', 'bob']);
});

test('latest and explicitly pinned progress cannot expose another operator snapshot', async () => {
  const f = fixture();
  const alice = await f.prepare();
  f.as('bob');
  const bob = await f.prepare();
  const bobProgress = await f.progressResponse([alice.id, bob.id, 'unknown']);
  assert.deepEqual(bobProgress.references.map((ref) => ref.id), [bob.id]);
  assert.deepEqual(bobProgress.unavailableReferenceIds, [alice.id, 'unknown']);
  f.as('alice');
  assert.deepEqual((await f.progress([alice.id, bob.id])).map((ref) => ref.id), [alice.id]);
});

test('exact-id cancellation and cancel-by-user cannot invalidate another operator draft', async () => {
  const f = fixture();
  const alice = await f.prepare();
  f.as('bob');
  const bob = await f.prepare();
  await f.remove(`referenceId=${alice.id}`);
  assert.equal(f.references.find((ref) => ref.id === alice.id).status, 'queued');
  await f.remove('userId=carol');
  assert.equal(f.references.find((ref) => ref.id === bob.id).status, 'deleting');
  assert.equal(f.references.find((ref) => ref.id === alice.id).status, 'queued');
  f.as('alice');
  await f.remove(`referenceId=${alice.id}`);
  assert.equal(f.references.find((ref) => ref.id === alice.id).status, 'deleting');
});

test('ready and already-used snapshots keep their actor identity for retries and reject cross-actor sends', async () => {
  const f = fixture();
  const alice = await f.prepare();
  f.references[0].status = 'ready';
  f.as('bob');
  await assert.rejects(f.resolve(alice.id), { status: 403, code: 'USER_REFERENCES_FORBIDDEN' });
  f.as('alice');
  const first = await f.resolve(alice.id);
  await f.service.holdUserSessionReferences(first, 'chat');
  assert.equal((await f.resolve(alice.id))[0].referenceId, alice.id);
  f.as('bob');
  await assert.rejects(f.resolve(alice.id), { status: 403, code: 'USER_REFERENCES_FORBIDDEN' });
  assert.deepEqual(await f.progress([alice.id]), []);
  await f.remove(`referenceId=${alice.id}`);
  assert.equal(f.references[0].status, 'ready');
});
