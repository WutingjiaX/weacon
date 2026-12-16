import { callbackPolicyForFixture } from './local-callback-test-modules.mjs';
import assert from 'node:assert/strict';
process.env.WEACON_AGENT_WS_GATEWAY_SECRET = 'test-gateway';
import fs from 'node:fs';
import crypto from 'node:crypto';
import test from 'node:test';
import ts from 'typescript';

function load(file, modules, timers = {}) {
  const source = fs.readFileSync(new URL('../' + file, import.meta.url), 'utf8');
  const code = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  const exports = {};
  const localCallbackPolicy = file === 'app/api/callback/route.ts' ? callbackPolicyForFixture(modules) : null;
  new Function('exports', 'require', 'setTimeout', 'clearTimeout', code)(exports,
    (name) => name === '@/module/local-chats/callback-policy' ? localCallbackPolicy : modules[name] ?? {}, timers.setTimeout ?? setTimeout, timers.clearTimeout ?? clearTimeout);
  return exports;
}

function storeHarness() {
  const rows = new Map();
  let available = true;
  let now = 0;
  const writes = [];
  const execute = async (sql, args) => {
    writes.push({ sql, args });
    if (sql.includes('INSERT INTO')) {
      const [action_id, chat_id] = args;
      if (!rows.has(action_id)) rows.set(action_id, { action_id, chat_id, attempts: 0, status: 'pending', due: 0, expires: 0 });
    } else if (sql.includes('attempts = attempts + 1')) {
      const [token, id] = args;
      Object.assign(rows.get(id), { lease_token: token, expires: now + 120_000, attempts: rows.get(id).attempts + 1 });
    } else {
      const [status, seconds, id, token] = args;
      assert.match(sql, /WHERE action_id = \? AND lease_token = \?/);
      const row = rows.get(id);
      if (row.lease_token === token) Object.assign(row, { status, due: now + seconds * 1000, lease_token: null, expires: 0 });
    }
  };
  let tail = Promise.resolve();
  const store = load('module/bot/subagent-notification-outbox.ts', {
    'node:crypto': crypto,
    '../rds/schema': {
      ensureSubagentNotificationSchema: async () => { if (!available) throw new Error('migration missing'); },
      subagentNotificationSchemaAvailable: async () => available,
    },
    '../rds': {
      executeWeacon: execute,
      withWeaconTransaction: async (fn) => {
        const previous = tail;
        let release;
        tail = new Promise((resolve) => { release = resolve; });
        await previous;
        try {
          return await fn({ execute, query: async (sql) => {
            assert.match(sql, /FOR UPDATE/);
            assert.match(sql, /lease_expires_at <= UTC_TIMESTAMP/);
            return [...rows.values()].filter((r) => r.status === 'pending' && r.due <= now && r.expires <= now).slice(0, 1).map((r) => ({ ...r }));
          } });
        } finally { release(); }
      },
    },
  });
  return { rows, writes, store, advance: (ms) => { now += ms; }, setAvailable: (value) => { available = value; } };
}

test('durable enqueue is idempotent, including after a notification has been sent', async () => {
  const { store, rows } = storeHarness();
  await store.enqueueSubagentResumeNotification('child', 'round');
  await store.enqueueSubagentResumeNotification('child', 'round');
  assert.equal(rows.size, 1);
  const job = await store.claimSubagentNotification();
  await store.finishSubagentNotification(job, true);
  await store.enqueueSubagentResumeNotification('child', 'round');
  assert.equal(await store.claimSubagentNotification(), null);
});

test('claims exclude live leases, recover expired leases and reject stale acknowledgements', async () => {
  const { store, advance } = storeHarness();
  await store.enqueueSubagentResumeNotification('child', 'round');
  const claims = await Promise.all([store.claimSubagentNotification(), store.claimSubagentNotification()]);
  const first = claims.find(Boolean);
  assert.equal(claims.filter(Boolean).length, 1);
  advance(120_001);
  const recovered = await store.claimSubagentNotification();
  assert.notEqual(recovered.lease_token, first.lease_token);
  await store.finishSubagentNotification(first, true);
  await store.finishSubagentNotification(recovered, false);
  assert.equal(await store.claimSubagentNotification(), null);
  advance(10_001);
  assert.equal((await store.claimSubagentNotification()).attempts, 3);
});

test('optional migration permits old startup but refuses unsafe enqueue', async () => {
  const { store, setAvailable } = storeHarness();
  setAvailable(false);
  assert.equal(await store.claimSubagentNotification(), null);
  await assert.rejects(store.enqueueSubagentResumeNotification('child', 'round'), /migration missing/);
});

test('failed delivery retries in the background while another round can still send', async () => {
  const h = storeHarness();
  await h.store.enqueueSubagentResumeNotification('child', 'failed');
  await h.store.enqueueSubagentResumeNotification('child', 'good');
  let fail = true;
  const attempts = [];
  const worker = () => load('module/bot/subagent-notification-runtime.ts', {
    './subagent-notification-outbox': h.store,
    './subagent-notifier': { notifySubagentResumed: async (_chat, id) => {
      attempts.push(id);
      if (id === 'failed' && fail) throw new Error('temporary Lark failure');
    } },
  });
  await worker().drainSubagentNotifications();
  assert.deepEqual(attempts, ['failed', 'good']);
  assert.equal(h.rows.get('failed').status, 'pending');
  assert.equal(h.rows.get('good').status, 'sent');
  h.advance(5001);
  fail = false;
  await worker().drainSubagentNotifications(); // new runtime instance, same durable rows
  assert.deepEqual(attempts, ['failed', 'good', 'failed']);
  assert.equal(h.rows.get('failed').status, 'sent');
});

test('hung Lark attempts time out and remain pending for retry', async () => {
  const h = storeHarness();
  await h.store.enqueueSubagentResumeNotification('child', 'hung');
  const worker = load('module/bot/subagent-notification-runtime.ts', {
    './subagent-notification-outbox': h.store,
    './subagent-notifier': { notifySubagentResumed: () => new Promise(() => {}) },
  }, { setTimeout: (fn) => { queueMicrotask(fn); return { unref() {} }; }, clearTimeout() {} });
  await worker.drainSubagentNotifications();
  assert.equal(h.rows.get('hung').status, 'pending');
  assert.equal(h.rows.get('hung').lease_token, null);
});

test('started callback acknowledges durable enqueue even while the notifier cannot finish', async () => {
  const h = storeHarness();
  let published = false;
  let notifierCalls = 0;
  const route = load('app/api/callback/route.ts', {
    'next/server': { NextResponse: { json: (body, init) => ({ ...body, status: init?.status ?? 200 }) } },
    '@/app/lib/claudeAutoContinue.mjs': { isClaudeAutoContinueFailure: () => false },
    '@/app/lib/appServerHistory.mjs': { shouldPersistChatCallback: () => false },
    '@/module/tasks/chat-operation-requests': { acceptChatOperationCallback: async () => {} },
    '@/module/tasks/chat-callback-runtime': {
        chatCallbackPolicy: async () => ({ accept: true, temporary: false }),
      isDuplicateChatCallback: () => false, observeChatCallback() {}, rememberChatCallback() {},
    },
    '@/module/tasks/subagent-injection-control': { acknowledgeSubagentInjectionResume: async () => {} },
    '@/module/user-bot-gateway/turn-controls': { refreshStartedTurnControl: async () => {} },
    '@/module/tasks/chat-status-lifecycle': { updateChatStatusFromCallback: async () => {} },
    '@/module/tasks/bus': { publishChatEvent: () => { published = true; } },
    '@/module/bot/scheduled-task-notifier': { notifyScheduledTaskTriggered: async () => {} },
    '@/module/tasks/subagent-callback': { settleSubagentCallback: async () => ({}) },
    '@/module/bot/subagent-notification-outbox': h.store,
    '@/module/bot/subagent-notifier': { notifySubagentResumed: () => { notifierCalls++; return new Promise(() => {}); } },
  });
  const request = () => new Request('http://local/callback', { method: 'POST', headers: { authorization: 'Bearer test-gateway' }, body: JSON.stringify({ agentId: 'agent',
    actionType: 'task-chat-send-codex', type: 'started', actionId: 'subagent-resume-round',
    payload: { chatId: 'child', taskId: 'task' },
  }) });
  h.setAvailable(false);
  assert.equal((await route.POST(request())).status, 500);
  assert.equal(h.rows.size, 0); // failed enqueue must remain retryable by the Agent
  h.setAvailable(true);
  const result = await route.POST(request());
  assert.equal(result.status, 200);
  assert.equal(published, true);
  assert.equal(h.rows.size, 1);
  assert.equal(notifierCalls, 0);
});

test('outbox migration has an exact checksum gate and uses the Weacon allowlist', () => {
  const sql = fs.readFileSync(new URL('../module/rds/migrations/060_user_session_references.sql', import.meta.url), 'utf8');
  const schema = fs.readFileSync(new URL('../module/rds/schema.ts', import.meta.url), 'utf8');
  const index = fs.readFileSync(new URL('../module/rds/index.ts', import.meta.url), 'utf8');
  assert.ok(schema.includes(crypto.createHash('sha256').update(sql).digest('hex')));
  assert.match(index, /'weacon_subagent_notification_outbox'/);
  assert.match(sql, /PRIMARY KEY \(`action_id`\)/);
});
