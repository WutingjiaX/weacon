import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import ts from 'typescript';
import { groupInitializationLoader } from './group-initialization-test-loader.mjs';

const load = groupInitializationLoader();
const policy = load('module/user-bot-gateway/group-initialization-policy.ts');
const { buildUserBotWorktreeCard, buildUserBotTurnCard } = load('module/user-bot-gateway/cards.ts');

// Run the production callback registration with isolated transport/worker boundaries.
const runtime = readFileSync(new URL('../module/user-bot-gateway/runtime.ts', import.meta.url), 'utf8');
const start = runtime.indexOf("  channel.on('cardAction',");
const end = runtime.indexOf("\n  channel.on('reconnecting',", start);
assert.ok(start >= 0 && end > start);
const compiled = ts.transpileModule(runtime.slice(start, end), {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
}).outputText;

function handler(result, ownsLease = true) {
  let callback;
  const calls = [], messages = [], workers = [], warnings = [];
  const act = async (input) => {
    calls.push(input);
    if (result instanceof Error) throw result;
    return result;
  };
  const dependencies = {
    channel: { on: (_name, value) => { callback = value; }, send: async (id, message) => { messages.push({ id, ...message }); } },
    config: { id: 1, ownerOpenId: 'ou_owner' }, state: { holderId: 'holder' },
    parseNotifyFormCardAction: () => null,
    ...policy,
    heartbeatBotConnection: async () => ownsLease,
    handleGroupInitializationAction: act,
    retryGroupWorktreeSetup: act,
    runOutbox: () => workers.push('outbox'), runProvisioning: () => workers.push('provisioning'),
    console: { warn: (...args) => warnings.push(args) },
  };
  new Function(...Object.keys(dependencies), compiled)(...Object.values(dependencies));
  return { click: callback, calls, messages, workers, warnings };
}

function event(action) {
  return { messageId: 'om_test', chatId: 'oc_test', operator: { openId: 'ou_operator' },
    action: { name: action, value: { action, revision: '7' } },
    raw: { event: { action: { form_value: { repository_template: '17', devbox: 'agent-b', ai_agent: 'codex' } } } } };
}

test('accepted initialization actions forward card identity and selections and wake durable workers', async () => {
  for (const action of ['confirm_group_template', 'refresh_group_templates', 'reselect_group_template', 'retry_group_worktree']) {
    const gateway = handler('accepted');
    await gateway.click(event(action));
    assert.equal(gateway.calls.length, 1);
    assert.equal(gateway.calls[0].revision, '7');
    assert.equal(gateway.calls[0].messageId, 'om_test');
    assert.equal(gateway.calls[0].operatorOpenId, 'ou_operator');
    if (action === 'confirm_group_template') {
      assert.equal(gateway.calls[0].templateId, 17);
      assert.equal(gateway.calls[0].agentId, 'agent-b');
      assert.equal(gateway.calls[0].provider, 'codex');
    }
    assert.deepEqual(gateway.workers, ['outbox', 'provisioning']);
    assert.deepEqual(gateway.messages, []);
  }
});

test('rejected and failed initialization actions give private feedback without starting workers', async () => {
  for (const action of ['confirm_group_template', 'refresh_group_templates', 'reselect_group_template', 'retry_group_worktree']) {
    for (const [result, expected] of [['forbidden', /只有 Bot 所有者/], ['ignored', /更新或失效/], [new Error('internal failure'), /失败/]]) {
      const gateway = handler(result);
      await gateway.click(event(action));
      assert.equal(gateway.messages.length, 1);
      assert.equal(gateway.messages[0].id, 'ou_operator');
      assert.match(gateway.messages[0].text, expected);
      assert.doesNotMatch(gateway.messages[0].text, /internal failure/);
      assert.deepEqual(gateway.workers, []);
    }
  }
});

test('an instance without the inbound lease does not handle initialization callbacks', async () => {
  for (const action of ['confirm_group_template', 'retry_group_worktree']) {
    const gateway = handler('accepted', false);
    await gateway.click(event(action));
    assert.deepEqual([gateway.calls, gateway.messages, gateway.workers], [[], [], []]);
  }
});

test('both User Bot form submissions configure callback behaviors and keep their form identity', () => {
  const cards = [
    [buildUserBotWorktreeCard({ state: 'processing', content: '请选择', platformUrl: '', actionRevision: '7',
      selection: { options: [{ id: 17, label: '模板' }] } }), 'confirm_group_template', { revision: '7' }],
    [buildUserBotTurnCard({ state: 'awaiting_user', content: '请回答', platformUrl: '',
      questions: [{ answerKey: 'answer', question: '你的选择？' }] }), 'submit_user_bot_answers', {}],
  ];
  for (const [card, action, value] of cards) {
    const form = card.body.elements.find((item) => item.tag === 'form');
    const submit = form.elements.find((item) => item.form_action_type === 'submit');
    assert.equal(submit.name, action);
    assert.equal(submit.value, undefined);
    assert.deepEqual(submit.behaviors, [{ type: 'callback', value: { ...value, action } }]);
  }
});
