import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import * as crypto from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import ts from 'typescript';
import * as providers from '../module/tasks/providers.ts';

function load(file, modules, expose = '', globals = {}) {
  const source = readFileSync(new URL(`../module/${file}.ts`, import.meta.url), 'utf8');
  const code = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText;
  const exports = {};
  new Function('exports', 'require', ...Object.keys(globals), code + expose)(exports, name => {
    if (name === 'server-only') return {};
    assert.ok(name in modules, `unexpected import ${name}`);
    return modules[name];
  }, ...Object.values(globals));
  return exports;
}

function fixture(provider = 'codex') {
  const f = { native: [], analytics: [], cards: [], managed: [], updates: [], available: true,
    delivery: 'accepted', denied: false, runId: 'a'.repeat(64), touches: 0,
    chat: { chat_id: 'chat', task_id: 'task', owner_sso_id: 'owner', provider, chat_kind: 'local-chat', session_id: 'native' },
    row: { message_id: 'card', push_id: 'push', task_id: 'task', chat_id: 'chat', actor_sso_id: 'owner', provider,
      interaction_type: 'prompt', status: 'dispatching', submission_action_id: randomUUID(),
      answers_json: { prompt: 'next prompt' }, card_json: {}, attempt_count: 1 },
  };
  const storage = load('lark/card-interactions', { 'node:crypto': { randomUUID }, '../rds': {
    withWeaconTransaction: async fn => fn({
      queryOne: async () => structuredClone(f.row),
      execute: async (sql, args) => {
        assert.match(sql, /JSON_SET/);
        f.row.answers_json.__localRunId = args[0];
        f.updates.push('reserve');
      },
    }),
  } });
  const analytics = { analyticsEventId: (type, id) => `${type}:${id}`, recordAnalyticsBestEffort: async input => f.analytics.push(input),
    deleteAnalyticsEventBestEffort: async () => {}, markAnalyticsEventSucceededBestEffort: async () => {} };
  const tasks = { getChatById: async () => f.chat, touchChatUserMessage: async () => { f.touches++; } };
  const prompts = load('lark/local-card-prompts', {
    './card-interactions': storage, '../analytics/events': analytics, '../tasks/registry': tasks,
    '../local-chats/control': { localChatControl: async (actor, chat, operation, input) => {
      if (f.denied) throw new Error('binding revoked');
      f.native.push({ actor, chat, operation, input });
      if (operation === 'local-control') return { status: 200, body: { supported: f.available, canSend: f.available, active: true, runId: f.runId } };
      if (operation === 'local-send') {
        assert.equal(f.row.answers_json.__localRunId, input.expectedRunId, 'runtime must persist before native send');
        f.updates.push('send');
      }
      return { status: 200, body: { delivery: { messageId: input.messageId, status: f.delivery } } };
    } },
  });
  const state = {
    ...storage,
    markLarkCardInteractionDispatched: async () => { f.row.status = 'card_updating'; f.updates.push('accepted'); return true; },
    resolveLarkCardDispatchUnknown: async () => { f.row.status = 'card_updating'; f.updates.push('resolved'); return true; },
    submitLarkCardInteraction: async () => { f.row.status = 'submitted'; },
    markLarkCardDispatchUnknown: async () => { f.row.status = 'dispatch_unknown'; },
    retryLarkCardDispatchUnknown: async () => { f.row.status = 'dispatch_unknown'; },
    resetRejectedLarkCardInteraction: async () => { f.row.status = 'pending'; f.updates.push('rejected'); },
    retryLarkCardDispatch: async () => { f.row.status = 'queued'; },
    retryLarkCardUpdate: async () => { f.row.status = 'dispatched'; },
    failLarkCardInteraction: async () => { f.row.status = 'failed'; },
  };
  const worker = load('lark/card-interaction-runtime', {
    'node:fs': {}, '../tasks/chat-status-lifecycle': {}, '../tasks/resources': {}, './quoted-reply': {}, './quoted-reply-resources': {}, '../analytics/events': analytics, '../agents/registry': {
      dispatchAction: async (...args) => { f.managed.push(args); throw new Error('managed dispatch forbidden'); },
      getOwnedActionResult: async (...args) => { f.managed.push(args); throw new Error('managed result forbidden'); },
    },
    '../tasks/subagent-policy': {}, '../tasks/app-server': {}, '../tasks/subagent-injection-control': {},
    '../tasks/claude': { getInteractiveChatContext: async () => ({ chat: f.chat, task: { agent_id: 'agent' } }) },
    '../tasks/providers': providers, '../tasks/registry': tasks, './local-card-prompts': prompts,
    './cards': { buildSubmittedCard: (card, answers) => ({ ...card, submitted: answers }) },
    './card-interactions': state,
    './messages': { updateCardMessage: async (id, card) => {
      f.cards.push({ id, card }); f.updates.push('card');
      if (f.cardFailure) throw new Error('Lark temporary failure');
    } },
    './card-interaction-policy': { classifyCardDispatch: ({ ok, status }) => ok ? 'accepted' : status === 504 ? 'unknown' : 'rejected' },
  }, '\nexports.process = processInteraction;');
  return { ...f, f, storage, prompts, worker };
}

test('local card replies reuse the owner-authorized service without managed runs', async () => {
  for (const provider of ['codex', 'traex', 'dsh', 'antigravity']) {
    const { f, worker } = fixture(provider);
    await worker.process(structuredClone(f.row));
    assert.equal(f.row.status, 'submitted');
    assert.deepEqual(f.updates, ['reserve', 'send', 'accepted', 'card']);
    assert.deepEqual(f.native.map(x => x.operation), ['local-control', 'local-send']);
    assert.deepEqual(f.native[1].input, { messageId: f.row.submission_action_id, text: 'next prompt', expectedRunId: 'a'.repeat(64), intent: 'send' });
    assert.equal(f.native[1].actor, 'owner');
    assert.deepEqual(f.cards[0].card.submitted, { prompt: 'next prompt' }, 'private runtime identity must not appear on the card');
    assert.equal(f.managed.length, 0);
    assert.ok(f.analytics.some(x => x.eventName === 'prompt_submitted' && x.properties.origin === 'lark_card'));
    assert.ok(f.analytics.some(x => x.eventName === 'bot_answer_submitted'));
  }
});

test('lease recovery freezes both message UUID and runtime identity before any native I/O', async () => {
  const { f, prompts } = fixture();
  const initial = structuredClone(f.row);
  await prompts.dispatchLocalCardPrompt(initial, 'next prompt');
  f.runId = 'b'.repeat(64); // another native turn started before worker recovery
  await prompts.dispatchLocalCardPrompt(structuredClone(f.row), 'next prompt');
  assert.equal(f.native.filter(x => x.operation === 'local-control').length, 1);
  const sends = f.native.filter(x => x.operation === 'local-send');
  assert.deepEqual(sends[0].input, sends[1].input);
  assert.equal(sends[1].input.expectedRunId, 'a'.repeat(64));
});

test('a changed reservation refuses sending, and concurrent reservations retain the first native runtime', async () => {
  const { f, storage, prompts } = fixture();
  const original = structuredClone(f.row);
  const first = await storage.reserveLocalPromptRun(original, 'a'.repeat(64));
  const second = await storage.reserveLocalPromptRun(original, 'b'.repeat(64));
  assert.equal(first, second);
  delete f.row.answers_json.__localRunId;
  f.row.submission_action_id = randomUUID();
  await assert.rejects(prompts.dispatchLocalCardPrompt(original, 'next prompt'), /reservation_changed/);
  assert.equal(f.native.filter(x => x.operation === 'local-send').length, 0);
});

test('unknown dispatch only queries the original receipt, including after restart', async () => {
  const { f, worker } = fixture();
  f.delivery = 'unknown';
  await worker.process(structuredClone(f.row));
  assert.equal(f.row.status, 'dispatch_unknown');
  assert.equal(f.cards.length, 0);
  const sends = f.native.filter(x => x.operation === 'local-send').length;
  f.row.status = 'checking_unknown';
  await worker.process(structuredClone(f.row));
  assert.equal(f.row.status, 'dispatch_unknown');
  f.delivery = 'accepted'; f.row.status = 'checking_unknown';
  await worker.process(structuredClone(f.row));
  assert.equal(f.row.status, 'submitted');
  assert.equal(f.native.filter(x => x.operation === 'local-send').length, sends);
  assert.equal(f.native.at(-1).operation, 'local-receipt');
  assert.deepEqual(f.native.at(-1).input, { messageId: f.row.submission_action_id });
  assert.equal(f.managed.length, 0);
});

test('card patch retries never send the native message again', async () => {
  const { f, worker } = fixture();
  f.cardFailure = true;
  await worker.process(structuredClone(f.row));
  assert.equal(f.row.status, 'dispatched');
  f.cardFailure = false; f.row.status = 'card_updating';
  await worker.process(structuredClone(f.row));
  assert.equal(f.row.status, 'submitted');
  assert.equal(f.native.filter(x => x.operation === 'local-send').length, 1);
  assert.equal(f.cards.length, 2);
});

test('old Agents, unsupported native services and slash commands do not start another CLI', async () => {
  const { f, prompts } = fixture();
  f.available = false;
  assert.equal((await prompts.dispatchLocalCardPrompt(f.row, 'next prompt')).status, 409);
  assert.equal((await prompts.dispatchLocalCardPrompt(f.row, '/compact')).status, 400);
  assert.equal(f.native.filter(x => x.operation === 'local-send').length, 0);
});

test('rejections preserve the card; changed owner/provider or removed binding cannot dispatch or reconcile', async () => {
  for (const mutate of [f => { f.chat.owner_sso_id = 'other'; }, f => { f.chat.provider = 'traex'; },
    f => { f.chat.task_id = 'other'; }, f => { f.denied = true; }]) {
    const { f, worker } = fixture(); mutate(f);
    await worker.process(structuredClone(f.row));
    assert.equal(f.native.filter(x => x.operation === 'local-send').length, 0);
    f.row.status = 'checking_unknown';
    f.row.answers_json.__localRunId = 'a'.repeat(64);
    await worker.process(structuredClone(f.row));
    assert.equal(f.cards.length, 0);
    assert.equal(f.managed.length, 0);
  }
  const { f, worker } = fixture();
  f.delivery = 'rejected';
  await worker.process(structuredClone(f.row));
  assert.equal(f.row.status, 'pending');
  assert.equal(f.cards.length, 1);
  assert.match(JSON.stringify(f.cards[0].card), /消息尚未发送/);
});

test('the existing Lark callback enforces operator identity and duplicate clicks reserve just one native message ID', async () => {
  const f = fixture().f;
  f.row.status = 'pending'; f.row.submission_action_id = null;
  f.row.operator_open_id = 'owner-open-id'; f.row.question_count = 1;
  let tail = Promise.resolve();
  const storage = load('lark/card-interactions', { 'node:crypto': crypto, '../rds': {
    withWeaconTransaction: fn => {
      const result = tail.then(() => fn({
        queryOne: async () => structuredClone(f.row),
        execute: async (_sql, args) => {
          f.row.status = 'queued'; f.row.submission_action_id = args[0]; f.row.answers_json = JSON.parse(args[1]);
        },
      }));
      tail = result.catch(() => {});
      return result;
    },
  } });
  const route = load('../app/api/lark/card-callback/route', {
    'next/server': { NextResponse: { json: body => Response.json(body) } }, 'node:crypto': crypto,
    '@/module/analytics/events': { analyticsEventId: () => 'event', recordAnalyticsBestEffort: async () => {} },
    '@/module/lark/card-interactions': { ...storage, getLarkCardInteraction: async () => structuredClone(f.row) },
    '@/module/lark/card-interaction-input': load('lark/card-interaction-input', {}),
    '@/module/lark/config': { requireLarkCallbackConfig: () => ({ verificationToken: 'test-verification' }) },
    '@/module/lark/card-interaction-runtime': { startLarkCardInteractionRuntime: () => {} },
    '@/module/team-digital-employees/orchestrator-approvals': {},
  });
  const click = (operator, prompt) => new Request('https://fixture/api/lark/card-callback', {
    method: 'POST', body: JSON.stringify({ header: { token: 'test-verification', event_type: 'card.action.trigger' },
      event: { operator: { open_id: operator }, context: { open_message_id: 'card' },
        action: { tag: 'button', name: 'submit_prompt', form_value: { prompt } } } }),
  });
  assert.equal((await (await route.POST(click('other-user', 'forbidden'))).json()).toast.type, 'error');
  assert.equal(f.row.status, 'pending');
  await Promise.all([route.POST(click('owner-open-id', 'next prompt')), route.POST(click('owner-open-id', 'duplicate'))]);
  const firstId = f.row.submission_action_id;
  assert.match(firstId, /^[0-9a-f-]{36}$/);
  assert.equal(f.row.answers_json.prompt, 'next prompt');
  await route.POST(click('owner-open-id', 'another click'));
  assert.equal(f.row.submission_action_id, firstId);
  assert.equal(f.row.answers_json.prompt, 'next prompt');
});
