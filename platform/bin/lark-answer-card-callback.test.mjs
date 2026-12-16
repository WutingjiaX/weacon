import assert from 'node:assert/strict';
import * as crypto from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import ts from 'typescript';
import * as inputs from '../module/lark/card-interaction-input.ts';

function load(path, modules) {
  const source = readFileSync(new URL(path, import.meta.url), 'utf8');
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  });
  const exports = {};
  new Function('exports', 'require', outputText)(exports, (name) => {
    assert.ok(Object.hasOwn(modules, name), `unexpected import ${name}`);
    return modules[name];
  });
  return exports;
}

function fixture(overrides = {}) {
  const state = {
    row: { message_id: 'card', interaction_type: 'answer', operator_open_id: 'owner', status: 'pending',
      last_error: null, question_count: 2, card_json: { [inputs.ANSWER_FIELDS_MAP_FIELD]: [
        { answerKey: 'native_choice', required: true }, { answerKey: 'native_comment', required: false },
      ] }, ...overrides },
    writes: [], failures: [], expiryUpdates: [], approvals: [], beforeLock: undefined,
  };
  let tail = Promise.resolve();
  const storage = load('../module/lark/card-interactions.ts', {
    'server-only': {}, 'node:crypto': crypto,
    '../rds': {
      executeWeacon: async (sql, params) => state.expiryUpdates.push({ sql, params }),
      queryOneWeaconRow: async () => structuredClone(state.row),
      withWeaconTransaction: (fn) => {
        const result = tail.then(() => fn({
          queryOne: async () => {
            state.beforeLock?.();
            return structuredClone(state.row);
          },
          execute: async (_sql, [actionId, answers]) => {
            state.row.status = 'queued';
            state.writes.push({ actionId, answers: JSON.parse(answers) });
          },
        }));
        tail = result.catch(() => {});
        return result;
      },
    },
  });
  const { POST } = load('../app/api/lark/card-callback/route.ts', {
    'next/server': { NextResponse: Response }, 'node:crypto': crypto,
    '@/module/analytics/events': { analyticsEventId: () => 'event', recordAnalyticsBestEffort: async (event) => state.failures.push(event.errorCode) },
    '@/module/lark/card-interactions': storage,
    '@/module/lark/card-interaction-input': inputs,
    '@/module/lark/config': { requireLarkCallbackConfig: () => ({
      appId: 'platform-bot', verificationToken: 'token', encryptKey: 'encrypted-callback-key',
    }) },
    '@/module/lark/card-interaction-runtime': { startLarkCardInteractionRuntime: () => {} },
    '@/module/team-digital-employees/orchestrator-approvals': {
      answerOrchestratorApproval: async (...args) => {
        state.approvals.push(args);
        return { type: 'success', content: '已同意', card: { elements: [] } };
      },
    },
  });
  const click = async (form, { operator = 'owner', token = 'token', name = 'submit_answers' } = {}) => {
    const response = await POST(new Request('https://fixture/api/lark/card-callback', {
      method: 'POST', body: JSON.stringify({ header: { token, event_type: 'card.action.trigger' }, event: {
        context: { open_message_id: 'card' }, operator: { open_id: operator },
        action: { tag: 'button', name, form_value: form },
      } }),
    }));
    return response.json();
  };
  return { state, storage, click, POST, writes: state.writes, failures: state.failures };
}

test('card callback handles terminal and in-flight states before reading cleared form data', async () => {
  for (const [status, copy] of Object.entries({
    failed: /检查会话/, submitted: /已经发送/, card_updating: /已经发送/, dispatched: /已经发送/,
    queued: /正在发送/, dispatching: /正在发送/, dispatch_unknown: /正在确认/, checking_unknown: /正在确认/,
  })) {
    const { click, writes, failures } = fixture({ status, card_json: '{}' });
    assert.match((await click()).toast.content, copy, status);
    assert.deepEqual(writes, [], status);
    assert.deepEqual(failures, [], status);
  }
  const { click } = fixture({ status: 'failed', last_error: 'interaction_expired', card_json: '{}' });
  assert.equal((await click()).toast.content, '这张回答卡片已失效，请打开 Weacon 继续');
});

test('card callback authenticates before exposing card status or rejecting form input', async () => {
  const { click, POST, writes, failures } = fixture({ status: 'submitted', card_json: '{}' });
  assert.match((await click(undefined, { token: 'invalid' })).error, /Invalid Lark verification token/);
  const encrypted = await POST(new Request('https://fixture/api/lark/card-callback', {
    method: 'POST', body: JSON.stringify({ encrypt: 'invalid' }),
  }));
  assert.equal(encrypted.status, 403);
  assert.match((await click(undefined, { operator: 'other' })).toast.content, /只有该会话的创建者/);
  assert.match((await click(undefined, { name: 'submit_prompt' })).toast.content, /不支持的卡片操作/);
  assert.deepEqual(writes, []);
  assert.deepEqual(failures, ['operator_mismatch', 'unsupported_card_action']);
});

test('platform Bot routes approved dispatch clicks through the verified card callback', async () => {
  const { POST, state } = fixture();
  const value = { orchestratorApprovalId: crypto.randomUUID(), decision: 'approve' };
  const click = (token, app_id) => POST(new Request('https://fixture/api/lark/card-callback', {
    method: 'POST', body: JSON.stringify({ header: { token, app_id, event_type: 'card.action.trigger' }, event: {
      context: { open_message_id: 'approval-card' }, operator: { open_id: 'owner' }, action: { tag: 'button', value },
    } }),
  }));
  assert.equal((await click('invalid', 'platform-bot')).status, 403);
  assert.equal((await (await click('token', 'another-bot')).json()).toast.type, 'error');
  assert.equal(state.approvals.length, 0);
  const result = await (await click('token', 'platform-bot')).json();
  assert.deepEqual(result, { toast: { type: 'success', content: '已同意' }, card: { type: 'raw', data: { elements: [] } } });
  assert.deepEqual(state.approvals, [[value, 'owner', 'approval-card']]);
  assert.equal(state.writes.length, 0);
});

test('legacy cards expire and current cards enqueue only one structured answer for concurrent clicks', async () => {
  const legacy = fixture({ card_json: { __weacon_answer_keys: ['a', 'b'] } });
  assert.match((await legacy.click({ q0: 'Yes', q1: 'Legacy' })).toast.content, /已失效/);
  assert.deepEqual(legacy.writes, []);
  assert.deepEqual(legacy.failures, []);

  const { click, writes, failures } = fixture();
  assert.match((await click({ q1: 'Only optional answer' })).toast.content, /必填/);
  assert.deepEqual(failures, ['invalid_answers']);
  const results = await Promise.all([click({ q0: 'Yes' }), click({ q0: 'Yes' })]);
  assert.deepEqual(results.map((item) => item.toast.type).sort(), ['success', 'warning']);
  assert.equal(writes.length, 1);
  assert.match(writes[0].actionId, /^[0-9a-f-]{36}$/);
  assert.deepEqual(writes[0].answers, { native_choice: 'Yes' });
});

test('all-optional cards accept an empty form and store an empty answer object', async () => {
  const { click, writes } = fixture({ question_count: 1, card_json: { [inputs.ANSWER_FIELDS_MAP_FIELD]: [
    { answerKey: 'native_comment', required: false },
  ] } });
  assert.equal((await click()).toast.type, 'success');
  assert.deepEqual(writes.map((write) => write.answers), [{}]);
});

test('card callback uses the current status when the row changes after the initial read', async () => {
  for (const [status, copy] of [[null, /已失效/], ['submitted', /已经发送/], ['failed', /已失效/]]) {
    const { click, state, writes } = fixture();
    state.beforeLock = () => { state.row = status ? { ...state.row, status, card_json: '{}' } : null; };
    assert.match((await click({ q0: 'Yes' })).toast.content, copy);
    assert.deepEqual(writes, []);
  }
});

test('a confirmed web answer only expires the pending card for its exact chat, question, and provider', async () => {
  const { state, storage } = fixture();
  await storage.expirePendingLarkAnswerCard({ chatId: 'chat', requestId: 'question', provider: 'antigravity' });
  assert.equal(state.expiryUpdates.length, 1);
  const { sql, params } = state.expiryUpdates[0];
  assert.match(sql, /SET status = 'failed', answers_json = NULL, card_json = JSON_OBJECT\(\)/);
  assert.match(sql, /last_error = 'interaction_expired'/);
  assert.match(sql, /WHERE chat_id = \? AND request_id = \? AND provider = \?\s+AND interaction_type = 'answer' AND status = 'pending'/);
  assert.deepEqual(params, ['chat', 'question', 'antigravity']);
});
