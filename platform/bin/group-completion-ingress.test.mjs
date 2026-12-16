import assert from 'node:assert/strict';
import test from 'node:test';
import { load } from './polling-fixture.mjs';

const completedTurn = { agentId: 'devbox', taskId: 'task', chatId: 'chat', provider: 'codex' };

function settlementFixture(source = {}, options = {}) {
  const sourceRow = {
    id: 42, bot_id: 17, chat_type: 'group', feishu_chat_id: 'oc_source_group',
    feishu_message_id: 'om_actual_mention', status: 'dispatching', trigger_source: 'mention',
    sender_kind: 'user', sender_sso_id: 'actual-sender', ingress_result: 'accepted', mentioned_bot: 1,
    card_action_conversation_kind: null, command: null, target_task_id: 'task',
    target_chat_id: 'chat', target_provider: 'codex', ...source,
  };
  const state = { jobs: [], replies: [], failEnqueue: options.failEnqueue, status: sourceRow.status };
  const store = load('module/user-bot-gateway/store.ts', {
    'server-only': {}, '../rds/schema': {}, 'node:crypto': {}, './commands': {}, './command-policy': {},
    './attachments': {}, './external-app-policy.mjs': {},
    './logs': { recordUserBotLogBestEffort() {}, userBotTraceId() {} },
    '../analytics/bot-links': { createTrackedBotLink: () => ({ url: 'https://weacon.example/tasks' }) },
    '../user-bots/credentials': { encryptBotSecret: (value) => value },
    '../rds': {
      async withWeaconTransaction(run) {
        const staged = { jobs: [], replies: [], status: state.status };
        const tx = {
          async queryOne(sql, params) {
            if (sql.includes('FROM weacon_user_bot_messages')) {
              assert.match(sql, /FOR UPDATE/);
              assert.deepEqual(params, ['turn']);
              return { ...sourceRow, status: state.status };
            }
            assert.match(sql, /FROM weacon_task_chats/);
            assert.deepEqual(params.slice(0, 3), ['chat', 'task', 'codex']);
            return params[3] === 'devbox' ? { chat_id: 'chat' } : null;
          },
          async execute(sql, params) {
            if (sql.includes('INSERT INTO weacon_user_bot_outbox')) staged.replies.push(params);
            else if (sql.includes('INSERT INTO weacon_group_bot_completion_outbox')) staged.jobs.push(params[0]);
            else if (sql.includes('UPDATE weacon_user_bot_messages')) staged.status = params[0];
          },
        };
        const result = await run(tx);
        state.jobs.push(...staged.jobs);
        state.replies.push(...staged.replies);
        state.status = staged.status;
        return result;
      },
    },
    '../bot/group-completion-outbox': {
      groupCompletionSchemaAvailable: async () => options.schemaReady !== false,
      async enqueueGroupCompletion(tx, job) {
        if (state.failEnqueue) throw new Error('temporary queue write failure');
        await tx.execute('INSERT INTO weacon_group_bot_completion_outbox', [job]);
      },
    },
  });
  return { ...store, state };
}

test('the real group completion settles the existing group card and queues one DM to the original sender', async () => {
  const f = settlementFixture({ status: 'queued_chat' });
  for (let attempt = 0; attempt < 2; attempt++) {
    assert.equal(await f.settleBotTurn('turn', { answer: '本轮回复', completedTurn }), true);
  }
  assert.equal(f.state.status, 'succeeded');
  assert.equal(f.state.replies.length, 1);
  assert.deepEqual(f.state.replies[0].slice(3, 6), ['oc_source_group', 'om_actual_mention', '本轮回复']);
  assert.deepEqual(f.state.jobs, [{ actionId: 'turn', sourceMessageId: 42,
    recipientSsoId: 'actual-sender', taskId: 'task', chatId: 'chat', provider: 'codex', answer: '本轮回复' }]);
});

test('only accepted real group mentions get the new DM', async () => {
  const exclusions = [
    { chat_type: 'p2p' }, { trigger_source: 'topic_created' }, { sender_kind: 'app' },
    { sender_sso_id: null }, { mentioned_bot: 0 }, { command: 'tasks' }, { card_action_conversation_kind: 'resume_chat' },
    { feishu_message_id: 'card-action:fake' }, { ingress_result: 'rejected' }, { status: 'failed' },
  ];
  for (const source of exclusions) {
    const f = settlementFixture(source);
    await f.settleBotTurn('turn', { answer: '回复', completedTurn });
    assert.deepEqual(f.state.jobs, [], JSON.stringify(source));
  }
  const acknowledgement = settlementFixture();
  await acknowledgement.settleBotTurn('turn', { answer: '已插入本轮' });
  assert.deepEqual(acknowledgement.state.jobs, []);
  const oldSchema = settlementFixture({}, { schemaReady: false });
  await oldSchema.settleBotTurn('turn', { answer: '回复', completedTurn });
  assert.deepEqual(oldSchema.state.jobs, []);
  assert.equal(oldSchema.state.replies.length, 1);
});

test('mismatched terminal delivery leaves the inbox open for the correct callback', async () => {
  const f = settlementFixture();
  await f.settleBotTurn('turn', { completedTurn: { ...completedTurn, provider: 'pi' } });
  await f.settleBotTurn('turn', { completedTurn: { ...completedTurn, agentId: 'different-device' } });
  assert.deepEqual(f.state.jobs, []);
  assert.deepEqual(f.state.replies, []);
  assert.equal(f.state.status, 'dispatching');
  await f.settleBotTurn('turn', { completedTurn });
  assert.equal(f.state.status, 'succeeded');
  assert.equal(f.state.jobs.length, 1);
  assert.equal(f.state.jobs[0].answer, undefined);
});

test('a failed private enqueue is retried with the same group settlement', async () => {
  const f = settlementFixture({}, { failEnqueue: true });
  await assert.rejects(f.settleBotTurn('turn', { completedTurn }), /temporary queue write failure/);
  assert.equal(f.state.status, 'dispatching');
  assert.deepEqual(f.state.replies, []);
  f.state.failEnqueue = false;
  await f.settleBotTurn('turn', { completedTurn });
  assert.equal(f.state.status, 'succeeded');
  assert.equal(f.state.replies.length, 1);
  assert.equal(f.state.jobs.length, 1);
});
