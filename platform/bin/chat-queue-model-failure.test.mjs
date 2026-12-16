import { callbackPolicyForFixture } from './local-callback-test-modules.mjs';
import assert from 'node:assert/strict';
process.env.WEACON_AGENT_WS_GATEWAY_SECRET = 'test-gateway';
import fs from 'node:fs';
import test from 'node:test';
import ts from 'typescript';
import * as terminalState from '../module/tasks/chat-message-queue-state.mjs';

let DatabaseSync;
try { ({ DatabaseSync } = await import('node:sqlite')); } catch { /* Node 18 has no built-in SQL engine. */ }
const sqlOptions = { skip: !DatabaseSync && 'built-in SQLite requires Node 22+' };

function load(file, modules = {}) {
  const source = fs.readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
  const compiled = ts.transpileModule(source, { compilerOptions: {
    module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022,
  } }).outputText;
  const exports = {};
  const localCallbackPolicy = file === 'app/api/callback/route.ts' ? callbackPolicyForFixture(modules) : null;
  new Function('exports', 'require', compiled)(exports, (name) => name === '@/module/local-chats/callback-policy' ? localCallbackPolicy : modules[name] ?? {});
  return exports;
}

function fixture(t, { resourceError, dispatchResult = { ok: true } } = {}) {
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE weacon_chat_message_queue (
    id INTEGER PRIMARY KEY, message_id TEXT, action_id TEXT, chat_id TEXT, task_id TEXT,
    owner_sso_id TEXT, prompt_text TEXT, payload_json TEXT, status TEXT DEFAULT 'queued',
    completed_at TEXT, dispatched_at TEXT, lease_expires_at TEXT, last_error TEXT,
    attempt_count INTEGER DEFAULT 0);
    CREATE TABLE weacon_task_chats (chat_id TEXT, allow_shared_continue INTEGER);
    INSERT INTO weacon_task_chats VALUES ('chat', 1);`);
  // Exercise the production predicates; only MySQL's lock/time syntax differs.
  const sql = (value) => value.replaceAll(' FOR UPDATE', '')
    .replaceAll('DATE_ADD(CURRENT_TIMESTAMP(3), INTERVAL 2 MINUTE)', "datetime('now', '+2 minutes')")
    .replaceAll('CURRENT_TIMESTAMP(3)', 'CURRENT_TIMESTAMP');
  const tx = {
    queryOne: async (query, args) => db.prepare(sql(query)).get(...args),
    execute: async (query, args) => ({ affectedRows: db.prepare(sql(query)).run(...args).changes }),
  };
  const dispatches = [], terminalChildren = [];
  const modules = {
    '../rds': { queryWeaconRows: async (query, args) => db.prepare(sql(query)).all(...args),
      queryOneWeaconRow: tx.queryOne, executeWeacon: tx.execute, withWeaconTransaction: async (fn) => fn(tx) },
    '../rds/schema': { ensureChatMessageQueueSchema: async () => {} },
    './chat-message-queue-state.mjs': terminalState,
    './registry': { getChatById: async () => ({ chat_id: 'chat', task_id: 'task', owner_sso_id: 'owner',
      provider: 'codex', session_id: 'session' }),
    getTaskForChatOwner: async () => ({ task_id: 'task', agent_id: 'agent' }), touchChatUserMessage: async () => {},
    getChatForOperator: async () => ({}), getTaskRequirementPrompt: async () => null },
    '../agents/registry': { getAgent: async () => ({}), dispatchAction: async (_agentId, action, options) => {
      dispatches.push({ action, options }); return dispatchResult;
    } },
    './app-server': { chatSettings: () => ({}) },
    './resources': { resolveReadyResources: async () => {
      if (resourceError) throw new Error(resourceError);
      return [];
    }, copyAgentChatAttachments: async () => [], markResourcesUsed: async () => {} },
    './chat-context-prompt': { buildWeaconChatContextSystemPrompt: () => '' },
    './subagent-runs': { markSubagentRunFailed: async (chatId, reason) => { terminalChildren.push([chatId, reason]); } },
    './subagent-policy': { prepareSubagentTurn: async () => false },
    '../../app/lib/chatMentions.mjs': { pruneChatMentions: (_text, mentions) => mentions, assertNoSelfChatMention: () => {} },
    './chat-preference-lock': { withChatPreferenceLock: async (_id, work) => work() },
    './subagent-injection-control': { dispatchUserTurn: async (_id, work) => work() },
    './turn-context': { queuedTurnContext: async () => undefined },
    './providers': { providerAction: () => 'task-chat-send-codex' },
  };
  const queue = load('module/tasks/chat-message-queue.ts', modules);
  const retry = load('module/tasks/chat-queue-retry.ts', modules).retryChatMessageInTransaction;
  const referenceRetry = load('module/tasks/user-session-reference-queue-retry.ts', modules).retryUserReferenceQueueMessage;
  const key = Symbol.for('weacon.chat-message-queue.draining'), previous = globalThis[key];
  globalThis[key] = { draining: new Set(['chat']), pending: new Set() };
  t.after(() => { db.close(); if (previous === undefined) delete globalThis[key]; else globalThis[key] = previous; });
  const add = (id, status = 'queued', completedAt = null, dispatchedAt = null) => {
    db.prepare(`INSERT INTO weacon_chat_message_queue
      (message_id, action_id, chat_id, task_id, owner_sso_id, prompt_text, payload_json, status, completed_at, dispatched_at)
      VALUES (?, ?, 'chat', 'task', 'owner', ?, ?, ?, ?, ?)`).run(
      id, `action-${id}`, id, JSON.stringify({ text: id, mentions: [], resourceIds: [], origin: 'user' }), status, completedAt, dispatchedAt);
  };
  const asAgentChild = (id) => db.prepare("UPDATE weacon_chat_message_queue SET payload_json = json_set(payload_json, '$.agentMentionChild', json(?), '$.submittedBySsoId', 'owner') WHERE message_id = ?")
    .run(JSON.stringify({ parentChatId: 'parent', sourceResourceIds: [] }), id);
  return { db, queue, add, asAgentChild, dispatches, terminalChildren, retry: (id) => retry(tx, 'owner', 'chat', id),
    referenceRetry: (id) => referenceRetry('owner', 'chat', id),
    row: (id) => db.prepare('SELECT * FROM weacon_chat_message_queue WHERE message_id = ?').get(id),
    drain: async () => { globalThis[key].draining.delete('chat'); await queue.drainChatMessageQueue('chat'); } };
}

test('a definite first Agent dispatch rejection is terminal and retry starts from the parent message', sqlOptions, async (t) => {
  const h = fixture(t, { dispatchResult: { ok: false, status: 409, body: { ok: false, error: 'Agent offline' } } });
  h.add('child');
  h.asAgentChild('child');
  await h.drain();
  assert.equal(h.row('child').status, 'failed');
  assert.ok(h.row('child').completed_at);
  assert.deepEqual(h.terminalChildren, [['chat', 'Agent offline']]);
  assert.deepEqual(await h.queue.listChatMessageQueue('owner', 'chat'), []);
  assert.equal(await h.retry('child'), false);
});

test('first Agent dispatch with uncertain acceptance stays reconcilable and terminal callback closes the child queue', sqlOptions, async (t) => {
  const h = fixture(t, { dispatchResult: { ok: false, status: 502, body: { error: 'gateway disconnected' } } });
  h.add('child');
  h.asAgentChild('child');
  await h.drain();
  assert.equal(h.row('child').status, 'dispatch_unknown');
  assert.deepEqual(h.terminalChildren, []);
  await h.queue.settleChatMessage('action-child', false, 'startup failure', false, true);
  assert.equal(h.row('child').status, 'failed');
  assert.ok(h.row('child').completed_at);
  assert.equal(await h.retry('child'), false);
});

test('old failed Agent dispatch rows do not block a later manual turn', sqlOptions, async (t) => {
  const h = fixture(t);
  h.add('old-child', 'failed');
  h.asAgentChild('old-child');
  h.add('manual');
  assert.deepEqual((await h.queue.listChatMessageQueue('owner', 'chat')).map(({ message_id }) => message_id), ['manual']);
  assert.equal(await h.retry('old-child'), false);
  assert.equal(await h.queue.cancelChatMessage('owner', 'chat', 'old-child', true), false);
  await h.drain();
  assert.deepEqual(h.dispatches.map(({ action }) => action.payload.text), ['manual']);
});

test('model failure consumes its queued input, retains its error, and allows the next prompt', sqlOptions, async (t) => {
  const f = fixture(t);
  f.add('first', 'running');
  f.add('next');
  const error = 'Selected model is at capacity. Please try a different model.';
  const receipt = await f.queue.settleChatMessage('action-first', false, error);
  assert.equal(receipt.payload.text, 'first');
  assert.equal(f.row('first').status, 'failed');
  assert.equal(f.row('first').last_error, error);
  assert.ok(f.row('first').completed_at);
  assert.deepEqual((await f.queue.listChatMessageQueue('owner', 'chat')).map((row) => row.message_id), ['next']);
  assert.equal(await f.retry('first'), false);
  assert.equal(await f.queue.cancelChatMessage('owner', 'chat', 'first', true), false);
  assert.equal(await f.queue.settleChatMessage('action-first', false, error), null, 'callback replay is idempotent');
  await f.drain();
  assert.deepEqual(f.dispatches.map(({ action }) => action.payload.text), ['next']);
  assert.equal(f.row('next').status, 'running');
});

test('a proven pre-spawn failure survives refresh and blocks FIFO until safe draft recovery', sqlOptions, async (t) => {
  const f = fixture(t);
  f.add('startup', 'dispatching');
  f.add('next');
  await f.queue.settleChatMessage('action-startup', false, 'spawn claude ENOENT', false, true);
  assert.equal(f.row('startup').completed_at, null);
  assert.equal(JSON.parse(f.row('startup').payload_json).inputNotDelivered, true);
  assert.deepEqual((await f.queue.listChatMessageQueue('owner', 'chat')).map((row) => row.message_id), ['startup', 'next']);
  assert.equal(await f.queue.settleChatMessage('action-startup', false, 'claude exited with code -2'), null);
  assert.equal(f.row('startup').last_error, 'spawn claude ENOENT');
  await f.drain();
  assert.equal(f.dispatches.length, 0);
  assert.equal(await f.queue.cancelChatMessage('owner', 'chat', 'startup', true), true);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(f.row('startup').status, 'cancelled');
  assert.equal(await f.queue.cancelChatMessage('owner', 'chat', 'startup', true), true, 'lost recovery receipts can be retried');
  assert.equal(await f.queue.cancelChatMessage('other-owner', 'chat', 'startup', true), false);
});

test('stop and success cannot be reclassified as undelivered even with a malformed marker', sqlOptions, async (t) => {
  const f = fixture(t);
  for (const [id, succeeded, interrupted] of [['stop', false, true], ['success', true, false]]) {
    f.add(id, 'running');
    await f.queue.settleChatMessage(`action-${id}`, succeeded, 'error', interrupted, true);
    assert.ok(f.row(id).completed_at);
    assert.equal(JSON.parse(f.row(id).payload_json).inputNotDelivered, false);
  }
  assert.deepEqual(await f.queue.listChatMessageQueue('owner', 'chat'), []);
});

test('a retry clears the old undelivered proof before provider I/O can become unknown', sqlOptions, async (t) => {
  const f = fixture(t);
  f.add('startup', 'running');
  await f.queue.settleChatMessage('action-startup', false, 'spawn claude ENOENT', false, true);
  assert.equal(await f.retry('startup'), true);
  await f.drain();
  assert.equal(JSON.parse(f.row('startup').payload_json).inputNotDelivered, undefined);
  f.db.prepare("UPDATE weacon_chat_message_queue SET status = 'dispatch_unknown' WHERE message_id = 'startup'").run();
  assert.equal(await f.queue.cancelChatMessage('owner', 'chat', 'startup', true), false);
  assert.equal(await f.queue.cancelChatMessage('owner', 'chat', 'startup', false), true);
  assert.equal(await f.queue.cancelChatMessage('owner', 'chat', 'startup', true), false);
});

test('old completed failures do not occupy queue slots or permit stale retry/restore requests', sqlOptions, async (t) => {
  const f = fixture(t);
  for (const id of ['old-1', 'old-2', 'old-3']) f.add(id, 'failed', '2026-11-02');
  f.add('other-owner', 'failed');
  f.db.prepare("UPDATE weacon_chat_message_queue SET owner_sso_id = 'other', chat_id = 'other' WHERE message_id = 'other-owner'").run();
  await f.queue.enqueueChatMessage({ ownerSsoId: 'owner', chat: { chat_id: 'chat', task_id: 'task', settings_json: {} },
    messageId: 'new', actionId: 'action-new', payload: { text: 'new', resourceIds: [], mentions: [] } });
  assert.deepEqual((await f.queue.listChatMessageQueue('owner', 'chat')).map((row) => row.message_id), ['new']);
  assert.equal(await f.retry('old-1'), false);
  f.db.prepare("UPDATE weacon_chat_message_queue SET last_error = 'user-references:model error' WHERE message_id = 'old-1'").run();
  assert.equal(await f.referenceRetry('old-1'), null, 'preparation retry cannot reopen a completed model failure');
  assert.equal(await f.queue.cancelChatMessage('owner', 'chat', 'old-1', true), false);
  assert.equal(f.row('old-1').status, 'failed');
  await f.drain();
  assert.equal(f.dispatches.length, 1);
});

test('unsent failures remain visible and block FIFO, with explicit retry and draft restoration', sqlOptions, async (t) => {
  const f = fixture(t);
  f.add('unsent', 'failed');
  f.add('next');
  assert.equal((await f.queue.listChatMessageQueue('owner', 'chat'))[0].message_id, 'unsent');
  await f.drain();
  assert.equal(f.dispatches.length, 0);
  assert.equal(await f.retry('unsent'), true);
  await f.drain();
  assert.equal(f.dispatches[0].action.payload.text, 'unsent');
  assert.equal(f.row('unsent').completed_at, null);
  f.add('editable', 'failed');
  assert.equal(await f.queue.cancelChatMessage('owner', 'chat', 'editable', true), true);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(f.row('editable').status, 'cancelled');
});

test('a terminal callback before the dispatch response also removes the failed input from FIFO', sqlOptions, async (t) => {
  const f = fixture(t);
  for (const status of ['queued', 'dispatching', 'dispatch_unknown']) {
    f.add(status, status);
    await f.queue.settleChatMessage(`action-${status}`, false, 'model failure');
  }
  assert.deepEqual(await f.queue.listChatMessageQueue('owner', 'chat'), []);
});

test('a legacy retry clears the old completion marker before preparation can fail', sqlOptions, async (t) => {
  const f = fixture(t, { resourceError: 'attachment no longer available' });
  f.add('legacy-retry', 'queued', '2026-11-01');
  await f.drain();
  assert.equal(f.dispatches.length, 0);
  assert.equal(f.row('legacy-retry').status, 'failed');
  assert.equal(f.row('legacy-retry').completed_at, null);
  assert.equal(f.row('legacy-retry').last_error, 'attachment no longer available');
  assert.deepEqual((await f.queue.listChatMessageQueue('owner', 'chat')).map((row) => row.message_id), ['legacy-retry']);
  assert.equal(await f.retry('legacy-retry'), true);
  assert.equal(await f.queue.cancelChatMessage('owner', 'chat', 'legacy-retry', true), true);
  await new Promise((resolve) => setImmediate(resolve));
});

test('model failure callbacks drain the remaining queue and still publish the error and failure notification', async () => {
  for (const actionType of ['task-chat-send', 'task-chat-send-codex', 'task-chat-send-traex', 'task-chat-send-pi']) {
    const calls = [];
    const noop = async () => {};
    const route = load('app/api/callback/route.ts', {
      'next/server': { NextResponse: { json: (body, init) => ({ body, status: init?.status ?? 200 }) } },
      '@/app/lib/appServerHistory.mjs': { shouldPersistChatCallback: () => false },
      '@/module/tasks/chat-operation-requests': { acceptChatOperationCallback: noop },
      '@/module/tasks/chat-callback-runtime': {
        chatCallbackPolicy: async () => ({ accept: true, temporary: false }),
        isDuplicateChatCallback: () => false, observeChatCallback: noop, rememberChatCallback: noop,
      },
      '@/module/tasks/chat-status-lifecycle': { updateChatStatusFromCallback: noop },
      '@/module/tasks/subagent-injection-control': { acknowledgeSubagentInjectionResume: noop },
      '@/module/codex-api/dispatch': { settleCodexApiAction: noop },
      '@/module/agent-errors.mjs': { normalizeAgentError: (payload) => ({ message: payload.error }), agentErrorText: (error) => error.message },
      '@/module/bot/scheduled-task-notifier': { notifyScheduledTaskTriggered: noop },
      '@/module/tasks/bus': { publishChatEvent: (event) => { calls.push(['event', event.stage, event.payload.error]); } },
      '@/module/tasks/subagent-callback': { settleSubagentCallback: async () => null },
      '@/module/tasks/chat-message-queue': {
        settleChatMessage: async (id, succeeded, error) => {
          calls.push(['settle', id, succeeded, error]);
          return { chatId: 'chat', payload: { origin: 'user' } };
        },
        drainChatMessageQueue: (id) => { calls.push(['drain', id]); },
      },
      '@/module/tasks/subagent-inject': { drainMainChat: noop },
      '@/module/analytics/events': { findPromptContext: async () => ({}), analyticsEventId: () => 'event', recordAnalyticsBestEffort: noop },
      '@/app/lib/claudeAutoContinue.mjs': { isClaudeAutoContinueFailure: () => false },
      '@/module/scheduled-tasks/registry': { settleScheduledRunByActionId: noop },
      '@/module/user-bot-gateway/store': { settleBotTurn: async () => null, isUserBotAction: async () => false },
      '@/module/bot/chat-notifier': { notifyChatTurnFailed: async (_chat, _action, _provider, error) => { calls.push(['notify', error]); } },
    });
    const response = await route.POST(new Request('http://test/callback', {
      method: 'POST', headers: { authorization: 'Bearer test-gateway' }, body: JSON.stringify({ agentId: 'agent', actionId: 'failed-action', actionType, type: 'chat-failed', version: '0.0.99',
        payload: { chatId: 'chat', operation: 'turn', error: 'Selected model is at capacity.' } }),
    }));
    assert.equal(response.status, 200, JSON.stringify(response.body));
    assert.deepEqual(calls, [
      ['event', 'chat-failed', 'Selected model is at capacity.'],
      ['settle', 'failed-action', false, 'Selected model is at capacity.'],
      ['drain', 'chat'], ['notify', 'Selected model is at capacity.'],
    ]);
  }
});
