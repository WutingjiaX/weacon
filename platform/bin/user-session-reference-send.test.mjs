import assert from 'node:assert/strict';
import fs from 'node:fs';
import * as crypto from 'node:crypto';
import test from 'node:test';
import ts from 'typescript';
import * as chatMentions from '../app/lib/chatMentions.mjs';

function load(file, modules) {
  const code = ts.transpileModule(fs.readFileSync(new URL(`../${file}`, import.meta.url), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  modules['./subagent-injection-control'] ??= { dispatchSubagentResult: (_id, dispatch) => dispatch() };
  modules['@/module/tasks/subagent-injection-control'] ??= { captureSubagentInjectionPause: (_id, value) => value, dispatchUserTurn: (_id, dispatch) => dispatch() };
  modules['@/module/tasks/chat-request-identity'] ??= { chatRequestIdentity: (_request, browserIdentity) => browserIdentity(), chatRequestOrchestrator: async () => undefined, chatRequestCanAuthorizeOwnerTurn: () => false, chatRequestSource: () => 'web', chatRequestOrigin: () => undefined };
  modules['@/module/tasks/chat-message-origin'] ??= { resolveMessageOrigins: async () => new Map() };
  modules['@/module/tasks/chat-message-attributions'] ??= { recordMessageAttribution: async () => {}, attributeChatEvents: async (_chatId, events) => events, messageActor: async () => undefined };
  modules['./chat-message-attributions'] ??= modules['@/module/tasks/chat-message-attributions'];
  const exports = {};
  new Function('exports', 'require', code)(exports, (name) => modules[name] ?? {});
  return exports;
}
const mention = { kind: 'user', userId: 'alice', referenceId: 'reference', label: 'Alice', token: '@user:alice' };

function routeFixture(options = {}) {
  const sent = [], held = [], queued = [];
  const noop = async () => {};
  const chat = { chat_id: 'current-chat', task_id: 'current-task', owner_sso_id: 'owner', provider: 'codex', session_id: 'thread', title: 'Title' };
  const modules = {
    'node:crypto': crypto,
    'next/server': { NextResponse: { json: (body, init) => ({ body, status: init?.status ?? 200 }) } },
    'next/headers': { cookies: () => ({ get: () => ({ value: 'cookie' }) }) },
    '@/module/auth': { parseSession: () => ({ ssoId: 'owner', email: 'owner@example.test', username: 'owner' }) },
    '@/module/agents/access': { DevboxAccessError: class extends Error {}, requireDevboxUse: noop },
    '@/module/tasks/registry': { getChatForOperator: async () => chat,
      getTaskForChatOwner: async () => ({ task_id: chat.task_id, agent_id: 'current-agent', repos: [] }), touchChatUserMessage: noop },
    '@/module/tasks/app-server': { chatSettings: () => ({}) },
    '@/module/tasks/resources': { resolveReadyResources: async () => [], markResourcesUsed: noop },
    '@/module/tasks/subagent-policy': { prepareSubagentTurn: async () => false },
    '@/module/tasks/providers': { isAppServerProvider: () => true, providerAction: () => 'task-chat-send-codex' },
    '@/module/analytics/events': { analyticsEventId: () => 'event', recordAnalyticsBestEffort: noop, markAnalyticsEventSucceededBestEffort: noop },
    '@/module/tasks/chat-working-directory-settings': { saveChatWorkingDirectory: noop },
    '@/module/agents/registry': { dispatchAction: async (agent, action) => {
      sent.push({ agent, action }); return { ok: true, status: 200, actionId: 'action', body: {} };
    } },
    '@/module/tasks/chat-message-queue': { enqueueChatMessage: async (input) => queued.push(input), drainChatMessageQueue: noop },
    '@/module/tasks/user-session-references': {
      resolveUserSessionReferences: async (input) => {
        if (options.preparing && !input.allowPreparing) throw Object.assign(new Error('Preparing'), { code: 'USER_REFERENCES_PREPARING', status: 409 });
        return [{ ...mention, label: 'Server verified Alice' }];
      },
      holdUserSessionReferences: async (refs, chatId) => held.push({ refs, chatId }),
    },
    '@/app/lib/chatMentions.mjs': chatMentions,
  };
  const api = load(options.queue ? 'app/api/tasks/chat/[chatId]/queue/route.ts' : 'app/api/tasks/chat/send/route.ts', modules);
  const post = (extra = {}) => api.POST({ json: async () => ({ chatId: chat.chat_id, text: '@user:alice 分析进展', mentions: [mention], ...extra }) }, { params: { chatId: chat.chat_id } });
  return { post, sent, held, queued };
}

test('User references send only to the current chat/agent and hold the exact snapshot before provider dispatch', async () => {
  const f = routeFixture();
  const result = await f.post();
  assert.equal(result.body.ok, true);
  assert.equal(f.sent.length, 1);
  assert.equal(f.sent[0].agent, 'current-agent');
  assert.equal(f.sent[0].action.payload.chatId, 'current-chat');
  assert.equal(f.sent[0].action.payload.mentions[0].referenceId, 'reference');
  assert.equal(f.sent[0].action.payload.mentions[0].label, 'Server verified Alice');
  assert.equal(f.held[0].chatId, 'current-chat');
});

test('preparing references keep normal sends out of the provider; legacy collaboration cannot dispatch remotely', async () => {
  const preparing = routeFixture({ preparing: true });
  const response = await preparing.post();
  assert.equal(response.status, 409);
  assert.equal(response.body.code, 'USER_REFERENCES_PREPARING');
  assert.deepEqual(preparing.sent, []);
  const legacy = routeFixture();
  assert.equal((await legacy.post({ collaborationTarget: { userId: 'alice' } })).body.code, 'LEGACY_COLLABORATION_REMOVED');
  assert.deepEqual(legacy.sent, []);
});

test('queue accepts preparation without starting a turn and preserves server-owned actor and reference identity', async () => {
  const f = routeFixture({ queue: true, preparing: true });
  const response = await f.post();
  assert.equal(response.status, 202);
  assert.equal(f.queued[0].payload.userReferenceActorSsoId, 'owner');
  assert.equal(f.queued[0].payload.mentions[0].referenceId, 'reference');
  assert.deepEqual(f.sent, []);
});

function serviceFixture(options = {}) {
  const source = { chatId: 'source-chat', sessionId: 'source-session', agentId: 'source-agent' };
  const ref = { id: 'reference', user_id: 'alice', target_chat_id: 'chat', target_task_id: 'task',
    target_agent_id: 'agent', actor_sso_id: 'actor', requirement_id: 7, status: 'ready', ...options.reference };
  const api = load('module/tasks/user-session-references.ts', {
    'server-only': {}, '../rds': { queryOneWeaconRow: async () => ({ email: 'actor@example.test' }) },
    '../agents/access': { requireDevboxUse: async () => {} },
    './registry': { getChatForOperator: async () => ({ chat_id: 'chat', task_id: 'task', owner_sso_id: 'actor' }),
      getTaskForChatOwner: async () => ({ task_id: 'task', agent_id: 'agent', requirement_id: 7 }) },
    './user-session-reference-sources': { listUserSessionReferenceCandidates: async () => [{ userId: 'alice', label: 'Alice', enabled: true, sources: options.deleted ? [] : [source] }] },
    './user-session-reference-store': { getUserSessionReference: async () => ref,
      listUserSessionReferenceSessions: async () => [{ source_chat_id: source.chatId, session_id: source.sessionId, source_agent_id: source.agentId, status: 'ready' }] },
  });
  return { api, ref, resolve: (extra = {}) => api.resolveUserSessionReferences({ actorSsoId: 'actor', chatId: 'chat', mentions: [mention], ...extra }) };
}

test('reference identity cannot be reused across consumer chats, actors, requirements, or agents', async () => {
  for (const reference of [{ target_chat_id: 'foreign' }, { actor_sso_id: 'foreign' }, { requirement_id: 8 }, { target_agent_id: 'foreign' }]) {
    await assert.rejects(serviceFixture({ reference }).resolve(), { code: 'USER_REFERENCES_FORBIDDEN' });
  }
});

test('pending references may be queued, but analysis waits for ready and source deletion invalidates existing snapshots', async () => {
  const pending = serviceFixture({ reference: { status: 'preparing' } });
  await assert.rejects(pending.resolve(), { code: 'USER_REFERENCES_PREPARING' });
  assert.equal((await pending.resolve({ allowPreparing: true }))[0].referenceId, 'reference');
  await assert.rejects(serviceFixture({ deleted: true }).resolve(), /来源会话已删除或变更/);
});

test('only a proven failed preparation can refresh queue references; uncertain deliveries retain the original identity', async () => {
  for (const uncertain of [false, true]) {
    const row = { id: 1, status: uncertain ? 'dispatch_unknown' : 'failed', dispatched_at: null,
      last_error: 'user-references:source offline', payload_json: { text: '@user:alice 分析', mentions: [mention], resourceIds: [] } };
    const writes = [], held = [];
    let prepared = 0;
    const tx = { queryOne: async () => row, execute: async (sql, args) => { writes.push({ sql, args }); return { affectedRows: 1 }; } };
    const api = load('module/tasks/user-session-reference-queue-retry.ts', {
      'server-only': {}, '../../app/lib/chatMentions.mjs': chatMentions,
      '../rds': { queryOneWeaconRow: async () => uncertain ? null : row, withWeaconTransaction: async (fn) => fn(tx) },
      './user-session-references': {
        prepareUserSessionReference: async () => { prepared += 1; return { id: 'fresh-reference' }; },
        resolveUserSessionReferences: async (input) => { assert.equal(input.allowPreparing, true); return input.mentions; },
      },
      './user-session-reference-store': { markUserSessionReferencesUsed: async (ids, chatId, transaction, allowPreparing) => {
        assert.equal(transaction, tx); assert.equal(allowPreparing, true); held.push(...ids);
      } },
    });
    assert.equal(await api.retryUserReferenceQueueMessage('owner', 'chat', 'message'), uncertain ? null : true);
    assert.equal(prepared, uncertain ? 0 : 1);
    if (!uncertain) {
      assert.deepEqual(held, ['fresh-reference']);
      assert.equal(JSON.parse(writes[0].args[0]).mentions[0].referenceId, 'fresh-reference');
    }
  }
});

test('fork clones independent ready User reference rows and preserves source deletion indices', async () => {
  const writes = [];
  const source = { id: 'reference', user_id: 'alice', target_task_id: 'task', target_agent_id: 'agent',
    actor_sso_id: 'actor', requirement_id: 7, user_name: 'Alice', total: 1, completed: 1 };
  const tx = {
    queryOne: async () => source,
    query: async () => [{ source_chat_id: 'source-chat', source_task_id: 'source-task', source_agent_id: 'source-agent',
      owner_sso_id: 'alice', session_id: 'source-session', provider: 'codex', title: 'Title', byte_size: 12, sha256: 'hash', snapshot_at: 'time' }],
    execute: async (sql, args) => { writes.push({ sql, args }); return { affectedRows: 1 }; },
  };
  const api = load('module/tasks/chat-fork-store.ts', { 'server-only': {}, 'node:crypto': crypto,
    '../rds/schema': { ensureUserSessionReferenceSchema: async () => {} } });
  await api.cloneForkUserReferences(tx, 'parent', 'child', [{ sourceReferenceId: 'reference', targetReferenceId: 'child-reference', userId: 'alice' }]);
  assert.deepEqual(writes[0].args.slice(0, 2), ['child-reference', 'child']);
  assert.deepEqual(writes[1].args.slice(0, 4), ['child-reference', 'source-chat', 'source-task', 'source-agent']);
  assert.match(writes[1].sql, /transfer_cleaned/);
  await assert.rejects(api.cloneForkUserReferences(tx, 'parent', 'child', [{ sourceReferenceId: 'reference', targetReferenceId: 'reference', userId: 'alice' }]), /independent/);
});

test('progress returns pinned expired identities with the latest revision, and cancellation scopes the exact reference to its chat', async () => {
  const cancelled = [];
  const references = [{ id: 'old', user_id: 'alice', status: 'deleted' }, { id: 'new', user_id: 'alice', status: 'ready' }];
  const route = load('app/api/tasks/chat/[chatId]/user-references/route.ts', {
    'next/server': { NextResponse: { json: (body) => body } },
    'next/headers': { cookies: () => ({ get: () => ({ value: 'cookie' }) }) },
    '@/module/auth': { parseSession: () => ({ ssoId: 'actor' }) },
    '@/module/tasks/user-session-reference-store': {
      listUserSessionReferences: async (chatId, actorSsoId, includeDeleted) => { assert.equal(chatId, 'chat'); assert.equal(actorSsoId, 'actor'); assert.equal(includeDeleted, true); return references; },
      cancelUnusedUserSessionReference: async (...args) => cancelled.push(args),
    },
    '@/module/tasks/user-session-reference-runtime': { startUserSessionReferenceRuntime: () => {} },
    '@/module/tasks/user-session-references': { userReferenceContext: async () => {},
      publicUserSessionReference: (row) => ({ id: row.id, userId: row.user_id, status: row.status }) },
  });
  const result = await route.GET(new Request('http://test/user-references?referenceIds=old,foreign'), { params: { chatId: 'chat' } });
  assert.deepEqual(result.references.map((row) => row.id).sort(), ['new', 'old']);
  assert.deepEqual(result.unavailableReferenceIds, ['foreign']);
  await route.DELETE(new Request('http://test/user-references?referenceId=old'), { params: { chatId: 'chat' } });
  assert.deepEqual(cancelled, [['old', 'chat', 'actor']]);
});

test('chat deletion persists its source/consumer fence in the same transaction before remote filesystem deletion', async () => {
  const steps = [];
  const tx = { queryOne: async () => ({ chat_id: 'chat' }), execute: async (sql) => { steps.push(sql); } };
  const lifecycle = load('module/tasks/user-session-reference-lifecycle.ts', {
    'node:crypto': crypto,
    'server-only': {}, '../rds': { withWeaconTransaction: async (fn) => fn(tx) },
    '../rds/schema': { userSessionReferenceSchemaAvailable: async () => true },
    './user-session-reference-store': { scheduleUserSessionReferenceCleanup: async (scope, transaction) => {
      assert.equal(transaction, tx);
      assert.deepEqual(scope, { targetChatId: 'chat', sourceChatId: 'chat' });
      steps.push('invalidate-dependents');
    } },
  });
  await lifecycle.beginUserReferenceChatDeletion('chat');
  assert.match(steps[0], /userReferencesDeleting/);
  assert.equal(steps[1], 'invalidate-dependents');
});
