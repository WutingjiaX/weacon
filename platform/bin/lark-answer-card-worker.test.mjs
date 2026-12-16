import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import ts from 'typescript';
import { classifyCardDispatch } from '../module/lark/card-interaction-policy.ts';
import * as providers from '../module/tasks/providers.ts';

const source = readFileSync(new URL('../module/lark/card-interaction-runtime.ts', import.meta.url), 'utf8');
const runtime = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText;

function fixture(provider = 'antigravity') {
  const state = { dispatches: [], receipts: [], transitions: [], reply: null, receipt: null };
  const chat = {
    chat_id: 'chat', task_id: 'task', session_id: 'native-session', owner_sso_id: 'chat-owner', provider, chat_kind: 'task-chat',
  };
  const task = { task_id: chat.task_id, agent_id: 'shared-devbox', owner_sso_id: 'devbox-owner' };
  const row = {
    message_id: 'card', action_id: 'original-turn', push_id: 'push', provider, interaction_type: 'answer', status: 'dispatching',
    actor_sso_id: chat.owner_sso_id, task_id: chat.task_id, chat_id: chat.chat_id, request_id: 'native-request',
    submission_action_id: 'answer-submission', answers_json: { choice: 'Option A' }, card_json: {},
  };
  const transition = (name) => async () => { state.transitions.push(name); return true; };
  const modules = {
    'server-only': {},
    'node:fs': {}, '../tasks/chat-status-lifecycle': {}, '../tasks/resources': {}, './quoted-reply': {}, './quoted-reply-resources': {},
    '../analytics/events': {
      analyticsEventId: (name) => name,
      recordAnalyticsBestEffort: async () => {},
      deleteAnalyticsEventBestEffort: async () => {},
    },
    '../agents/registry': {
      dispatchAction: async (...args) => { state.dispatches.push(args); return state.reply; },
      getAgentActionResult: async (...args) => { state.receipts.push(args); return state.receipt; },
      getOwnedActionResult: async () => assert.fail('answer receipt must be scoped to the authorized DevBox'),
    },
    '../tasks/subagent-policy': {},
    '../tasks/app-server': {},
    '../tasks/subagent-injection-control': {},
    '../tasks/claude': { getInteractiveChatContext: async () => ({ chat, task }) },
    '../tasks/providers': providers,
    '../tasks/registry': {
      getChatById: async () => chat,
      getTaskForChatOwner: async (owner, taskId) => {
        assert.equal(owner, chat.owner_sso_id);
        assert.equal(taskId, task.task_id);
        return task;
      },
    },
    './local-card-prompts': {},
    './cards': { buildSubmittedCard: (_card, answers) => ({ answers }) },
    './card-interactions': {
      quotedReply: () => null, parseCardJson: (value) => value,
      parseAnswersJson: (value) => value ?? {},
      markLarkCardInteractionDispatched: transition('accepted'),
      submitLarkCardInteraction: transition('submitted'),
      retryLarkCardUpdate: transition('retry-update'),
      failLarkCardInteraction: async (_messageId, code) => { state.transitions.push(code); return true; },
      markLarkCardDispatchUnknown: transition('unknown'),
      retryLarkCardDispatchUnknown: transition('query-again'),
      resolveLarkCardDispatchUnknown: transition('resolved'),
      resetRejectedLarkCardInteraction: transition('pending'),
    },
    './messages': { updateCardMessage: transition('update-card') },
    './card-interaction-policy': { classifyCardDispatch },
  };
  const exports = {};
  new Function('exports', 'require', `${runtime}\nexports.processInteraction = processInteraction;`)(exports, (name) => {
    assert.ok(Object.hasOwn(modules, name), `unexpected import ${name}`);
    return modules[name];
  });
  return { ...exports, chat, task, row, state };
}

const antigravityAction = 'task-chat-send-antigravity';
const acceptedAnswer = { ok: true, type: antigravityAction, result: { answered: true } };
const expiredAnswer = { ok: false, type: antigravityAction, code: 'INTERACTION_EXPIRED' };

test('Antigravity card answers reach the original pending question and update the card after acceptance', async () => {
  const { processInteraction, chat, task, row, state } = fixture();
  state.reply = { ok: true, status: 200, body: acceptedAnswer };
  await processInteraction(row);
  const request = { operation: 'answer-interaction', taskId: chat.task_id, chatId: chat.chat_id,
    sessionId: chat.session_id, requestId: row.request_id };
  assert.deepEqual(state.dispatches, [[task.agent_id, {
    type: antigravityAction, payload: { ...request, answers: row.answers_json },
  }, { actionId: row.submission_action_id, persist: true, persistedRequestPayload: request }]]);
  assert.deepEqual(state.transitions, ['accepted', 'update-card', 'submitted']);
  await processInteraction({ ...row, status: 'card_updating' });
  assert.equal(state.dispatches.length, 1);
});

test('definite expiry is terminal while Agent validation and pre-dispatch rejection keep the form retryable', async () => {
  for (const [reply, expected] of [
    [{ ok: false, status: 400, body: expiredAnswer }, 'interaction_expired'],
    [{ ok: false, status: 400, body: { ok: false, type: antigravityAction, error: 'Antigravity 问答选项无效' } }, 'pending'],
    [{ ok: false, status: 503, notDispatched: true, body: { error: 'agent offline' } }, 'pending'],
  ]) {
    const { processInteraction, row, state } = fixture();
    state.reply = reply;
    await processInteraction(row);
    assert.deepEqual(state.transitions, [expected]);
  }
});

test('incomplete or uncertain transport results remain unknown without displaying acceptance', async () => {
  for (const reply of [
    { ok: true, status: 200, body: { ok: true, type: antigravityAction } },
    { ok: true, status: 202, deduplicated: true, body: { ok: true, deduplicated: true } },
    { ok: false, status: 502, body: null },
    { ok: false, status: 504, body: { error: 'timed out' } },
  ]) {
    const { processInteraction, row, state } = fixture();
    state.reply = reply;
    await processInteraction(row);
    assert.deepEqual(state.transitions, ['unknown']);
  }
});

test('a shared DevBox answer timeout only queries the original receipt and waits for a valid outcome', async () => {
  const { processInteraction, task, row, state } = fixture();
  const checking = { ...row, status: 'checking_unknown' };
  for (const receipt of [
    { status: 'failed', responseStatus: 504, result: { error: 'reverse SSE timed out' } },
    { status: 'failed', responseStatus: 502, result: null },
    { status: 'accepted', responseStatus: 200, result: { ok: true, type: antigravityAction } },
    { status: 'accepted', responseStatus: 200, result: { ...acceptedAnswer, type: 'task-chat-send-codex' } },
  ]) {
    state.receipt = { ...receipt, actionType: antigravityAction };
    await processInteraction(checking);
  }
  assert.deepEqual(state.transitions, ['query-again', 'query-again', 'query-again', 'query-again']);
  state.receipt = { status: 'accepted', responseStatus: 200, actionType: antigravityAction, result: JSON.stringify(acceptedAnswer) };
  await processInteraction(checking);
  assert.deepEqual(state.transitions.slice(-3), ['resolved', 'update-card', 'submitted']);
  assert.deepEqual(state.receipts, Array.from({ length: 5 }, () => [task.agent_id, row.submission_action_id]));
  assert.deepEqual(state.dispatches, []);
});

test('answer reconciliation checks ownership and treats a late definitive expiry as terminal', async () => {
  const { processInteraction, task, row, state } = fixture();
  const checking = { ...row, status: 'checking_unknown' };
  state.receipt = { status: 'failed', responseStatus: 400, actionType: antigravityAction, result: expiredAnswer };
  await processInteraction({ ...checking, actor_sso_id: 'someone-else' });
  assert.deepEqual(state.receipts, []);
  assert.deepEqual(state.transitions, ['interaction_context_invalid']);

  await processInteraction(checking);
  assert.deepEqual(state.receipts, [[task.agent_id, row.submission_action_id]]);
  assert.deepEqual(state.transitions, ['interaction_context_invalid', 'interaction_expired']);
  assert.deepEqual(state.dispatches, []);
});

test('an answer for an existing provider keeps its action and an Antigravity prompt never starts a turn', async () => {
  const codex = fixture('codex');
  const action = 'task-chat-send-codex';
  codex.state.reply = { ok: true, status: 200, body: { ok: true, type: action, result: { requestId: codex.row.request_id } } };
  await codex.processInteraction(codex.row);
  assert.equal(codex.state.dispatches[0][1].type, action);
  assert.deepEqual(codex.state.transitions, ['accepted', 'update-card', 'submitted']);

  const antigravity = fixture();
  await antigravity.processInteraction({ ...antigravity.row, interaction_type: 'prompt' });
  assert.deepEqual(antigravity.state.transitions, ['interaction_context_invalid']);
  assert.deepEqual(antigravity.state.dispatches, []);
});
