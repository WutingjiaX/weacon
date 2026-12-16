import assert from 'node:assert/strict';
process.env.WEACON_AGENT_WS_GATEWAY_SECRET = 'test-gateway';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import ts from 'typescript';
import { mergeNativeHistoryFailures } from '../app/lib/appServerHistory.mjs';
import { chatDraftDisposition } from '../app/lib/chatQueueDispatch.mjs';

function load(file, modules) {
  const code = ts.transpileModule(readFileSync(new URL(`../${file}`, import.meta.url), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const exports = {};
  new Function('exports', 'require', code)(exports, name => modules[name] ?? {});
  return exports;
}
const response = { NextResponse: { json: (body, options) => ({ body, status: options?.status ?? 200 }) } };
const auth = { SESSION_COOKIE_NAME: 'session', parseSession: () => ({ ssoId: 'owner' }) };
const cookies = { cookies: () => ({ get: () => ({ value: 'session' }) }) };
const noop = async () => {};

test('pre-session Antigravity history reads the owning DevBox projection and keeps the failed input', async () => {
  const events = [{ action_id: 'request', type: 'started', payload: { text: 'Original input', resources: [{ resourceId: 'image' }] }, created_at: '2026-12-02T00:00:00.000Z' },
    { action_id: 'request', type: 'chat-failed', payload: { inputNotDelivered: true, sessionExists: false, error: 'Authentication required' }, created_at: '2026-12-02T00:00:01.000Z' }];
  const dispatches = [];
  const route = load('app/api/tasks/chat/[chatId]/history/route.ts', {
    'next/server': response, 'next/headers': cookies, '@/module/auth': auth,
    '@/module/tasks/registry': {
      getChatForViewer: async () => ({ chat_id: 'chat', task_id: 'task', owner_sso_id: 'owner', provider: 'antigravity', session_id: null }),
      getTaskForViewer: async () => ({ task_id: 'task', agent_id: 'device' }),
      listChatEvents: async () => { assert.fail('the error-only callback fallback must not replace an available projection'); },
      listChatFailureEvents: async () => [events[1]],
    },
    '@/module/agents/registry': { dispatchAction: async (...args) => { dispatches.push(args); return { ok: true, body: { ok: true, result: { source: 'antigravity-projection', events } } }; } },
    '@/module/tasks/providers': { providerAction: () => 'task-chat-send-antigravity' },
    '@/module/tasks/app-server': load('module/tasks/app-server.ts', {}),
    '@/app/lib/appServerHistory.mjs': { mergeNativeHistoryFailures },
    '@/module/tasks/chat-message-attributions': { attributeChatEvents: async (_chat, events) => events },
  });
  const result = await route.GET(new Request('http://test/chat/history'), { params: { chatId: 'chat' } });
  assert.equal(result.status, 200);
  assert.equal(dispatches[0][0], 'device');
  assert.deepEqual(dispatches[0][1], { type: 'task-chat-send-antigravity', payload: { operation: 'history', taskId: 'task', chatId: 'chat', sessionId: '' } });
  assert.equal(result.body.events[0].payload.text, 'Original input');
  assert.equal(result.body.events[0].payload.resources[0].resourceId, 'image');
});

test('projection action identities and original times preserve an intervening failure after history merge', () => {
  const events = [
    { action_id: 'first', type: 'started', created_at: '2026-12-02T00:00:00.000Z', payload: { text: 'first' } },
    { action_id: 'first', type: 'chat-done', created_at: '2026-12-02T00:00:01.000Z', payload: {} },
    { action_id: 'second', type: 'started', created_at: '2026-12-02T00:00:02.000Z', payload: { text: 'second' } },
    { action_id: 'second', type: 'chat-failed', created_at: '2026-12-02T00:00:03.000Z', payload: { error: 'crash' } },
    { action_id: 'third', type: 'started', created_at: '2026-12-02T00:00:04.000Z', payload: { text: 'third' } },
  ];
  const failure = { ...events[3], id: 9, created_at: '2026-12-01T23:59:59.000Z' };
  const merged = mergeNativeHistoryFailures(events, [failure]);
  assert.equal(merged[0], events[0]); assert.equal(merged.at(-1), events[4]);
  assert.equal(merged.length, events.length, 'the original failure takes precedence over its duplicate callback');
  assert.ok(merged.indexOf(events[3]) > merged.indexOf(events[1]));
  assert.ok(merged.indexOf(events[3]) < merged.indexOf(events[4]));
});

function callback(shouldFail) {
  const receipts = [];
  const route = load('app/api/callback/route.ts', {
    'next/server': response,
    '@/module/local-chats/callback-policy': { isLocalManagedCallback: async () => false },
    '@/app/lib/appServerHistory.mjs': { shouldPersistChatCallback: () => false },
    '@/module/tasks/chat-operation-requests': { acceptChatOperationCallback: noop },
    '@/module/tasks/chat-callback-runtime': { chatCallbackPolicy: async () => ({ accept: true, temporary: false }), isDuplicateChatCallback: () => false, observeChatCallback: noop, rememberChatCallback: noop },
    '@/module/tasks/chat-status-lifecycle': { updateChatStatusFromCallback: noop },
    '@/module/tasks/subagent-injection-control': { acknowledgeSubagentInjectionResume: noop },
    '@/module/codex-api/dispatch': { settleCodexApiAction: noop },
    '@/module/agent-errors.mjs': { normalizeAgentError: payload => ({ message: payload.error }), agentErrorText: error => error.message },
    '@/module/bot/scheduled-task-notifier': { notifyScheduledTaskTriggered: noop },
    '@/module/tasks/bus': { publishChatEvent: noop },
    '@/module/tasks/subagent-callback': { settleSubagentCallback: async () => null },
    '@/module/tasks/chat-message-queue': { settleChatMessage: async (...args) => { receipts.push(args); if (shouldFail) throw new Error('queue receipt unavailable'); return null; }, drainChatMessageQueue: noop },
    '@/module/tasks/subagent-inject': { drainMainChat: noop },
    '@/module/analytics/events': { findPromptContext: async () => ({}), analyticsEventId: () => 'event', recordAnalyticsBestEffort: noop },
    '@/app/lib/claudeAutoContinue.mjs': { isClaudeAutoContinueFailure: () => false },
    '@/module/scheduled-tasks/registry': { settleScheduledRunByActionId: noop },
    '@/module/user-bot-gateway/store': { settleBotTurn: async () => null, isUserBotAction: async () => false },
    '@/module/bot/chat-notifier': { notifyChatTurnFailed: noop },
  });
  return { receipts, send: (actionType, inputNotDelivered = true) => route.POST(new Request('http://test/callback', {
    method: 'POST', headers: { authorization: 'Bearer test-gateway' }, body: JSON.stringify({ agentId: 'agent', actionId: 'failed', actionType, type: 'chat-failed', version: '0.0.193',
      payload: { chatId: 'chat', operation: 'turn', error: 'Authentication required', inputNotDelivered } }),
  })) };
}

test('callback treats only supported provider proof as unsent and retries failed durable recovery receipts', async () => {
  for (const [type, proof, expected] of [['task-chat-send-antigravity', true, true], ['task-chat-send-antigravity', false, false], ['task-chat-send', true, true], ['task-chat-send-codex', true, false]]) {
    const f = callback(false), result = await f.send(type, proof);
    assert.equal(result.status, 200, JSON.stringify(result.body));
    assert.equal(f.receipts[0][4], expected);
  }
  const retry = callback(true);
  assert.equal((await retry.send('task-chat-send-antigravity')).status, 500, 'the Agent outbox must retry rather than lose the recovery receipt');
});

test('Antigravity questions retain native required flags and have a stable card identity per request', async () => {
  const cards = [];
  const { POST } = load('app/api/callback/route.ts', {
    'node:crypto': { createHash }, 'next/server': response,
    '@/module/local-chats/callback-policy': { isLocalManagedCallback: async () => false },
    '@/app/lib/appServerHistory.mjs': { shouldPersistChatCallback: () => false },
    '@/module/tasks/chat-callback-runtime': {
      chatCallbackPolicy: async () => ({ accept: true, temporary: false }), isDuplicateChatCallback: () => false,
      observeChatCallback: noop, rememberChatCallback: noop,
    },
    '@/module/tasks/chat-status-lifecycle': { updateChatStatusFromCallback: noop },
    '@/module/bot/scheduled-task-notifier': { notifyScheduledTaskTriggered: noop },
    '@/module/notifications/registry': { createChatAttentionNotification: noop },
    '@/module/bot/chat-attention-notifier': { notifyAskUserQuestion: async (card) => cards.push(card) },
  });
  const questions = [{ answerKey: 'answer', required: true }, { answerKey: 'comment', required: false }];
  const send = (requestId, fields = questions) => POST(new Request('http://test/callback', {
    method: 'POST', headers: { authorization: 'Bearer test-gateway' }, body: JSON.stringify({ agentId: 'agent', actionId: 'turn', actionType: 'task-chat-send-antigravity',
      type: 'interaction-request', version: '0.0.193', payload: { chatId: 'chat', interaction: { requestId, questions: fields } } }),
  }));
  for (const requestId of ['first', 'first', 'second']) assert.equal((await send(requestId)).status, 200);
  assert.equal((await send('old format', [{ answerKey: 'answer' }])).status, 200);
  assert.equal(cards.length, 3);
  assert.equal(cards[0].interactionKey, cards[1].interactionKey);
  assert.notEqual(cards[0].interactionKey, cards[2].interactionKey);
  assert.deepEqual(cards[0].questions.map(({ answerKey, required }) => ({ answerKey, required })), questions);
});

test('a recovered pre-session Antigravity draft can retry directly even after composer cwd was saved', () => {
  const source = readFileSync(new URL('../app/tasks-app-server-chat-panel.tsx', import.meta.url), 'utf8');
  const tree = ts.createSourceFile('panel.tsx', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  let options;
  function visit(node) {
    if (ts.isCallExpression(node) && node.expression.getText(tree) === 'chatDraftDisposition') options = node.arguments[0].getText(tree);
    ts.forEachChild(node, visit);
  }
  visit(tree); assert.ok(options);
  const selected = new Function('providerName', 'sessionId', 'sessionInitialized', 'collaborationTarget', 'running', 'messageQueue', `return ${options};`);
  assert.equal(chatDraftDisposition(selected('Antigravity', null, true, null, false, [])), 'direct');
  assert.equal(chatDraftDisposition(selected('Antigravity', 'native-session', true, null, false, [])), 'queue');
  assert.equal(chatDraftDisposition(selected('Codex', null, true, null, false, [])), 'queue');
});
