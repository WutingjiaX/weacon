import { currentSchema } from './schema-test-contract.mjs';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { classifyCardDispatch, recoverCardInteractionLease } from '../module/lark/card-interaction-policy.ts';
import {
  parseAnswerInteractionFields,
  parseAnswerInteractionInput,
  parsePromptInteractionInput,
  parseQuestionInteractionInput,
} from '../module/lark/card-interaction-input.ts';
import { displayChatName } from '../module/lark/chat-name.mjs';

const read = (path) => readFile(new URL(`../${path}`, import.meta.url), 'utf8');

test('all regular and answer cards preserve their copy with a 50-character Chat name', async () => {
  const cards = await read('module/lark/cards.ts');
  assert.equal(displayChatName('  修复通知卡片  '), '修复通知卡片');
  assert.equal(displayChatName('😀'.repeat(50)), '😀'.repeat(50));
  assert.equal(displayChatName('😀'.repeat(51)), `${'😀'.repeat(47)}...`);
  assert.equal(Array.from(displayChatName('😀'.repeat(51))).length, 50);
  assert.equal((cards.match(/displayChatName\(input\.title\)/g) ?? []).length, 3);
  assert.match(cards, /当前 Chat「\*\*\$\{title\}\*\*」等待你的回答。/);
  assert.match(cards, /当前 Chat「\$\{title\}」有新回复/);
  assert.match(cards, /当前 Chat「\*\*\$\{title\}\*\*」执行失败/);
});

test('answer card uses Card 2.0 form components', async () => {
  const cards = await read('module/lark/cards.ts');
  assert.match(cards, /tag: 'form'/);
  assert.match(cards, /form_action_type: 'submit'/);
  assert.match(cards, /tag: 'input'/);
  assert.match(cards, /multi_select_static/);
  assert.match(cards, /CUSTOM_ANSWER_SUFFIX/);
  assert.match(cards, /其他：输入自定义回答（填写后优先）/);
  assert.match(cards, /option\.description/);
  assert.doesNotMatch(cards, /action_type: 'form_submit'/);
});

test('custom AskUser text overrides the dropdown answer under the original answer key', async () => {
  const notifier = await read('module/bot/chat-attention-notifier.ts');
  assert.deepEqual(
    parseAnswerInteractionInput(
      { q0: '固定选项', q0_custom: '自定义回答', q1: ['选项 A', '选项 B'] },
      ['topic', 'languages'],
    ),
    { topic: '自定义回答', languages: ['选项 A', '选项 B'] },
  );
  assert.match(notifier, /ANSWER_FIELDS_MAP_FIELD/);
});

test('answer field metadata permits only explicitly optional blanks', () => {
  const fields = parseAnswerInteractionFields([
    { answerKey: 'topic', required: true }, { answerKey: 'comment', required: false },
  ], 2);
  assert.deepEqual(parseQuestionInteractionInput({ q0: '  answer  ', q1: [] }, fields), { topic: 'answer' });
  assert.deepEqual(parseQuestionInteractionInput({ q0: 'answer', q1: ' extra ' }, fields), { topic: 'answer', comment: 'extra' });
  assert.equal(parseQuestionInteractionInput({ q1: 'optional only' }, fields), null);
  assert.equal(parseQuestionInteractionInput({ q0: 'answer', q02: 'unknown field' }, fields), null);
  assert.equal(parseAnswerInteractionFields(['topic', 'comment'], 2), null);
  assert.equal(parseAnswerInteractionFields(fields, 1), null);
  assert.equal(parseAnswerInteractionFields([fields[0], fields[0]], 2), null);
  assert.deepEqual(parseQuestionInteractionInput(undefined, [fields[1]]), {});
  assert.deepEqual(parseQuestionInteractionInput({ q0: 'own' }, [{ answerKey: '__proto__', required: true }]),
    { ['__proto__']: 'own' });
});

test('prompt replies and AskUser answers have independent input contracts', async () => {
  const route = await read('app/api/lark/card-callback/route.ts');
  assert.deepEqual(parsePromptInteractionInput({ prompt: '  部署 dev 环境  ' }), { prompt: '部署 dev 环境' });
  assert.equal(parsePromptInteractionInput({ q0: '错误流程' }), null);
  assert.equal(parsePromptInteractionInput({ prompt: '' }), null);
  assert.equal(parseAnswerInteractionInput({ prompt: '错误流程' }, ['question']), null);
  assert.deepEqual(parseAnswerInteractionInput({ q0: '选项 A' }, ['question']), { question: '选项 A' });
  assert.match(route, /initial\.interaction_type === 'answer'[\s\S]*parseQuestionInteractionInput[\s\S]*parsePromptInteractionInput/);
});

test('AskUser cards honor fixed choices and bound option copy', async () => {
  const cards = await read('module/lark/cards.ts');
  const callback = await read('app/api/callback/route.ts');
  assert.match(cards, /if \(item\.allowCustom !== false\)/);
  assert.match(callback, /allowCustom: question\.allowCustom !== false/);
  assert.match(cards, /description: truncateUtf8/);
  assert.match(cards, /选项说明已截断/);
  assert.doesNotMatch(
    cards,
    /tag: item\.multiSelect \? 'multi_select_static' : 'select_static',\s*name: fieldName,\s*width: 'fill',\s*label,/,
  );
});

test('Bot answer cards preserve the web interaction fallback key', async () => {
  const callback = await read('app/api/callback/route.ts');
  assert.match(callback, /typeof question\.answerKey === 'string'[\s\S]*typeof question\.id === 'string'[\s\S]*typeof question\.question === 'string'/);
  assert.match(callback, /questions: questions\.filter\(\(question\) => question\.answerKey\)/);
});

test('every chat-associated Bot card appends and registers the common reply form', async () => {
  const cards = await read('module/lark/cards.ts');
  const chat = await read('module/bot/chat-notifier.ts');
  const collaboration = await read('module/bot/collaboration-notifier.ts');
  const scheduled = await read('module/bot/scheduled-task-notifier.ts');
  assert.match(cards, /name: 'prompt_form'/);
  assert.match(cards, /name: 'submit_prompt'/);
  assert.equal((chat.match(/withBotReplyForm\(/g) ?? []).length, 2);
  assert.match(collaboration, /withBotReplyForm\(buildCollaborationRequestCard/);
  assert.match(scheduled, /withBotReplyForm\(buildScheduledTaskTriggeredCard/);
  for (const source of [chat, collaboration, scheduled]) assert.match(source, /createLarkPromptInteraction/);
});

test('Lark callback authenticates, authorizes and durably queues without waiting for Agent I/O', async () => {
  const route = await read('app/api/lark/card-callback/route.ts');
  const middleware = await read('proxy.ts');
  const instrumentation = await read('instrumentation.ts');
  const integrations = await read('module/integrations/runtime.ts');
  assert.match(route, /validSignature\(req, rawBody, config\.encryptKey\)/);
  assert.match(route, /token !== config\.verificationToken/);
  assert.match(route, /operatorOpenId !== initial\.operator_open_id/);
  assert.match(route, /enqueueLarkCardInteraction\(messageId, answers\)/);
  assert.doesNotMatch(route, /dispatchAction/);
  assert.match(route, /5 \* 60_000/);
  assert.match(route, /startLarkCardInteractionRuntime\(\)/);
  assert.match(middleware, /pathname === '\/api\/lark\/card-callback'/);
  assert.match(instrumentation, /export async function register\(\)[\s\S]*await startIntegrations\(\)/);
  assert.match(integrations, /if \(enabled\.cards\) \{[^}]*cards\.startLarkCardInteractionRuntime\(\)/);
});

test('Lark answer state is durable and schema-gated', async () => {
  const storage = await read('module/lark/card-interactions.ts');
  const migration = await read('module/rds/migrations/016_lark_card_interactions.sql');
  const schema = await read('module/rds/schema.ts');
  assert.match(storage, /FOR UPDATE/);
  assert.match(storage, /submission_action_id/);
  assert.match(storage, /INTERVAL 5 MINUTE/);
  assert.match(migration, /UNIQUE KEY `uk_lark_card_request`/);
  assert.ok(schema.includes(`EXPECTED_VERSION = '${currentSchema.version}'`));
});

test('worker dispatches queued interactions and replaces the form only after success', async () => {
  const runtime = await read('module/lark/card-interaction-runtime.ts');
  const cards = await read('module/lark/cards.ts');
  const messages = await read('module/lark/messages.ts');
  assert.match(runtime, /\[weacon-lark-card-worker\] runtime started/);
  assert.match(runtime, /claimLarkCardInteractionWork/);
  assert.match(runtime, /submitLarkCardInteraction\(row\.message_id\)/);
  assert.match(runtime, /updateCardMessage\(row\.message_id, buildSubmittedCard/);
  assert.match(cards, /elements\.slice\(0, formIndex\)/);
  assert.match(cards, /✅ \*\*已发送\*\*/);
  assert.match(messages, /method: 'PATCH'/);
});

test('dispatch outcome policy never retries an unknown Agent outcome as a fresh submission', () => {
  assert.equal(classifyCardDispatch({ ok: true, status: 200 }), 'accepted');
  assert.equal(classifyCardDispatch({ ok: false, status: 503 }), 'rejected');
  assert.equal(classifyCardDispatch({ ok: false, status: 504 }), 'unknown');
  assert.equal(classifyCardDispatch({ ok: false, status: 409, error: 'action dispatch outcome is unknown' }), 'unknown');
});

test('expired leases resume only their own phase', () => {
  assert.equal(recoverCardInteractionLease('dispatching'), 'queued');
  assert.equal(recoverCardInteractionLease('checking_unknown'), 'dispatch_unknown');
  assert.equal(recoverCardInteractionLease('card_updating'), 'dispatched');
  assert.equal(recoverCardInteractionLease('submitted'), null);
});

test('accepted Agent input persists before card update and card retries cannot dispatch again', async () => {
  const runtime = await read('module/lark/card-interaction-runtime.ts');
  const dispatchMark = runtime.indexOf('markLarkCardInteractionDispatched(row)');
  const cardPatch = runtime.indexOf('patchSubmittedCard(cardRow)');
  assert.ok(dispatchMark >= 0 && cardPatch > dispatchMark);
  assert.ok(runtime.indexOf('recordSuccess(row)', dispatchMark) < cardPatch);
  assert.match(runtime, /if \(row\.status === 'card_updating'\) await patchSubmittedCard\(row\)/);
  assert.match(runtime, /persist: true/);
  assert.match(runtime, /questionInteractionAction/);
  assert.match(runtime, /getOwnedActionResult\(row\.actor_sso_id, row\.submission_action_id\)/);
});
