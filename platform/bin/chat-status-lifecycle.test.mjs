import { callbackPolicyForFixture } from './local-callback-test-modules.mjs';
import assert from 'node:assert/strict';
process.env.WEACON_AGENT_WS_GATEWAY_SECRET = 'test-gateway';
import fs from 'node:fs';
import test from 'node:test';
import ts from 'typescript';

function load(file, modules = {}) {
  const source = fs.readFileSync(new URL('../' + file, import.meta.url), 'utf8');
  const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  const exports = {};
  const localCallbackPolicy = file === 'app/api/callback/route.ts' ? callbackPolicyForFixture(modules) : null;
  new Function('exports', 'require', compiled)(exports, (name) => name === '@/module/local-chats/callback-policy' ? localCallbackPolicy : modules[name] ?? {});
  return exports;
}

function harness(provider = 'codex', initialStatus = 'done') {
  let row = { status: initialStatus, settings_json: { model: 'existing' } };
  let writes = 0;
  let failWrite = false;
  let tail = Promise.resolve();
  const modules = {
    '../rds/schema': { ensureChatStatusSchema: async () => {} },
    '../rds': { withWeaconTransaction: async (fn) => {
      const previous = tail;
      let release;
      tail = new Promise((resolve) => { release = resolve; });
      await previous;
      try {
        return await fn({
          queryOne: async (sql, args) => {
            assert.match(sql, /FOR UPDATE/);
            assert.match(sql, /tc.provider = \? AND t.agent_id = \?/);
            return JSON.stringify(args) === JSON.stringify(['chat', 'task', provider, 'agent']) ? structuredClone(row) : null;
          },
          execute: async (sql, [status, cursor, chatId]) => {
            if (failWrite) throw new Error('database unavailable');
            assert.equal(chatId, 'chat');
            assert.match(sql, /status = COALESCE\(\?, status\)/);
            assert.match(sql, /JSON_SET\(COALESCE\(settings_json, JSON_OBJECT\(\)\), '\$\.chatStatusLifecycle'/);
            row.status = status ?? row.status;
            row.settings_json.chatStatusLifecycle = JSON.parse(cursor);
            writes += 1;
          },
        });
      } finally { release(); }
    } },
  };
  const service = load('module/tasks/chat-status-lifecycle.ts', modules);
  const callback = (stage, actionId = 'first', second = 1, extra = {}) => ({
    agentId: 'agent', actionId, createdAt: new Date(Date.UTC(2026, 9, 19, 0, 0, second)).toISOString(),
    provider, stage, payload: { chatId: 'chat', taskId: 'task' }, ...extra,
  });
  return {
    update: (input) => service.updateChatStatusFromCallback(input), callback, service,
    get row() { return row; }, get writes() { return writes; },
    set failWrite(value) { failWrite = value; },
    restart: () => { Object.assign(service, load('module/tasks/chat-status-lifecycle.ts', modules)); },
  };
}

for (const provider of ['claude-code', 'codex', 'traex', 'pi']) {
  test(`${provider}: every new turn enters in_progress and completes in_review`, async () => {
    const h = harness(provider);
    for (const [actionId, second] of [['first', 1], ['next', 3]]) {
      await h.update(h.callback('started', actionId, second));
      assert.equal(h.row.status, 'in_progress');
      await h.update(h.callback('progress', actionId, second));
      await h.update(h.callback('response-ready', actionId, second));
      await h.update(h.callback('interaction-request', actionId, second));
      assert.equal(h.row.status, 'in_progress');
      await h.update(h.callback('chat-done', actionId, second + 1));
      assert.equal(h.row.status, 'in_review');
    }
    assert.equal(h.row.settings_json.model, 'existing');
    assert.equal(h.writes, 4);
  });
}

test('historical unset status starts following the lifecycle without a backfill', async () => {
  const h = harness('pi', null);
  assert.equal(h.row.status, null);
  await h.update(h.callback('started'));
  assert.equal(h.row.status, 'in_progress');
  await h.update(h.callback('chat-done', 'first', 2));
  assert.equal(h.row.status, 'in_review');
});

test('completed turn bounds remain available after a queued turn starts and fails', async () => {
  const h = harness();
  const completed = h.callback('chat-done', 'first', 2);
  const started = h.callback('started', 'first', 1);
  await h.update(started);
  await h.update(completed);
  await h.update(h.callback('started', 'next', 3));
  await h.update(h.callback('chat-failed', 'next', 4));
  h.restart();
  const readBounds = (id) => h.service.completedChatTurnBounds(h.row.settings_json, 'chat', id);
  assert.deepEqual(readBounds('first'), { startedAt: started.createdAt, completedAt: completed.createdAt });
  assert.equal(readBounds('next'), null);
});

test('replays after a process restart preserve explicit edits and cannot reopen a sealed turn', async () => {
  const h = harness();
  await h.update(h.callback('chat-done', 'first', 2));
  h.row.status = 'done';
  h.restart();
  await h.update(h.callback('started'));
  await h.update(h.callback('chat-done', 'first', 2));
  assert.equal(h.row.status, 'done');
  assert.equal(h.writes, 1);
  await h.update(h.callback('started', 'next', 3));
  assert.equal(h.row.status, 'in_progress');
});

test('a delayed old completion cannot mark a new turn for review, even if emitted after its start', async () => {
  const h = harness();
  await h.update(h.callback('started', 'first', 1));
  await h.update(h.callback('started', 'next', 2));
  h.restart();
  await h.update(h.callback('chat-done', 'first', 3));
  await h.update(h.callback('started', 'unseen-old', 1));
  assert.equal(h.row.status, 'in_progress');
  assert.equal(h.writes, 2);
  await h.update(h.callback('chat-done', 'next', 4));
  assert.equal(h.row.status, 'in_review');
});

test('concurrent callbacks serialize on the Chat row', async () => {
  const h = harness();
  await Promise.all([h.update(h.callback('started')), h.update(h.callback('chat-done', 'first', 2))]);
  assert.equal(h.row.status, 'in_review');
});

test('a retried new start wins over an old completion emitted after the new turn began', async () => {
  const h = harness('claude-code');
  await h.update(h.callback('started', 'first', 1));
  h.failWrite = true;
  await assert.rejects(h.update(h.callback('started', 'next', 2)), /database unavailable/);
  h.failWrite = false;
  await h.update(h.callback('chat-done', 'first', 3));
  h.restart();
  await h.update(h.callback('started', 'next', 2));
  assert.equal(h.row.status, 'in_progress');
  await h.update(h.callback('chat-done', 'first', 3));
  assert.equal(h.row.status, 'in_progress');
});

test('the next turn can start in the same millisecond as the previous completion', async () => {
  const h = harness();
  await h.update(h.callback('started', 'first', 1));
  await h.update(h.callback('chat-done', 'first', 2));
  await h.update(h.callback('started', 'next', 2));
  assert.equal(h.row.status, 'in_progress');
  await h.update(h.callback('chat-done', 'first', 2));
  assert.equal(h.row.status, 'in_progress');
  await h.update(h.callback('chat-done', 'next', 2));
  assert.equal(h.row.status, 'in_review');
});

test('failure and interruption seal the run without claiming a successful response', async () => {
  for (const interrupted of [false, true]) {
    const h = harness();
    await h.update(h.callback('started'));
    await h.update(h.callback('chat-failed', 'first', 2, { payload: { chatId: 'chat', taskId: 'task', interrupted } }));
    await h.update(h.callback('started'));
    assert.equal(h.row.status, 'in_progress');
    assert.equal(h.writes, 2);
  }
});

test('commands, malformed identities and undated callbacks do not change business status', async () => {
  const h = harness();
  for (const extra of [
    { agentId: undefined }, { agentId: 'another-agent' }, { actionId: undefined },
    { createdAt: undefined }, { createdAt: 'invalid' }, { provider: 'pi' },
    { payload: { chatId: 'another-chat', taskId: 'task' } },
    { payload: { chatId: 'chat', taskId: 'another-task' } },
    { payload: { chatId: 'chat' } },
    ...['command', 'compact', 'history', 'options', 'steer'].map((operation) => ({ payload: { chatId: 'chat', taskId: 'task', operation } })),
  ]) {
    await h.update(h.callback('started', 'first', 1, extra));
  }
  assert.equal(h.row.status, 'done');
  assert.equal(h.writes, 0);
});

test('database failure propagates for outbox retry and does not lose the transition', async () => {
  const h = harness();
  h.failWrite = true;
  await assert.rejects(h.update(h.callback('started')), /database unavailable/);
  h.failWrite = false;
  await h.update(h.callback('started'));
  assert.equal(h.row.status, 'in_progress');
});

test('both composer writers preserve the server-owned cursor from stale or forged snapshots', async () => {
  const writes = [];
  const registry = load('module/tasks/registry.ts', {
    '../rds': { executeWeacon: async (sql) => { writes.push(sql); } },
    './session-state-store.mjs': { createSessionStateStore: () => ({}) },
  });
  await registry.updateChatSettingsById('chat', { model: 'new-model' });
  await registry.updateChatSettings('owner', 'chat', { model: 'new-model' });
  assert.equal(writes.length, 2);
  for (const sql of writes) assert.match(sql, /'chatStatusLifecycle', JSON_EXTRACT\(settings_json, '\$\.chatStatusLifecycle'\)/);
});

test('callback route persists status for all Providers before emitting SSE or starting queued work', async () => {
  for (const [provider, actionType] of [['claude-code', 'task-chat-send'], ['codex', 'task-chat-send-codex'], ['traex', 'task-chat-send-traex'], ['pi', 'task-chat-send-pi']]) {
    const h = harness(provider);
    let published = 0;
    const route = load('app/api/callback/route.ts', {
      'next/server': { NextResponse: { json: (body, init) => ({ ...body, status: init?.status ?? 200 }) } },
      '@/app/lib/appServerHistory.mjs': { shouldPersistChatCallback: () => false },
      '@/module/tasks/chat-operation-requests': { acceptChatOperationCallback: async () => {} },
      '@/module/tasks/chat-callback-runtime': {
        chatCallbackPolicy: async () => ({ accept: true, temporary: false }),
        isDuplicateChatCallback: () => false, observeChatCallback: () => {}, rememberChatCallback: () => {},
      },
      '@/module/tasks/subagent-injection-control': { acknowledgeSubagentInjectionResume: async () => {} },
      '@/module/user-bot-gateway/turn-controls': { refreshStartedTurnControl: async () => {} },
      '@/module/tasks/chat-status-lifecycle': h.service,
      '@/module/codex-api/dispatch': { settleCodexApiAction: async () => {} },
      '@/module/tasks/bus': { publishChatEvent: () => { assert.equal(h.row.status, published++ ? 'in_review' : 'in_progress'); } },
      '@/module/bot/scheduled-task-notifier': { notifyScheduledTaskTriggered: async () => {} },
      '@/module/tasks/subagent-callback': { settleSubagentCallback: async () => null },
      '@/module/tasks/chat-message-queue': { settleChatMessage: async () => null, drainChatMessageQueue: () => { assert.equal(h.row.status, 'in_review'); } },
      '@/module/tasks/subagent-inject': { drainMainChat: () => { assert.equal(h.row.status, 'in_review'); } },
      '@/module/analytics/events': { findPromptContext: async () => ({}), analyticsEventId: () => 'event', recordAnalyticsBestEffort: async () => {} },
      '@/app/lib/claudeAutoContinue.mjs': { isClaudeAutoContinueFailure: () => false },
      '@/module/scheduled-tasks/registry': { settleScheduledRunByActionId: async () => {} },
      '@/module/user-bot-gateway/store': { settleBotTurn: async () => null, isUserBotAction: async () => false },
      '@/module/bot/chat-notifier': Object.fromEntries(['notifyClaudeTurnComplete', 'notifyCodexTurnComplete', 'notifyTraexTurnComplete', 'notifyPiTurnComplete'].map((name) => [name, async () => {}])),
    });
    for (const [type, second] of [['started', 1], ['chat-done', 2]]) {
      const input = h.callback(type, 'first', second);
      const response = await route.POST(new Request('http://test/callback', {
        method: 'POST', headers: { authorization: 'Bearer test-gateway' }, body: JSON.stringify({ agentId: 'agent', ...input, type, actionType, version: '0.0.99', payload: { ...input.payload, answer: 'Complete.' } }),
      }));
      assert.equal(response.status, 200);
      assert.equal(response.ok, true);
    }
    assert.equal(published, 2);
  }
});
