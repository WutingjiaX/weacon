import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { groupInitializationLoader } from './group-initialization-test-loader.mjs';

const input = {
  actionId: 'action-1', sourceMessageId: 42, recipientSsoId: 'requester',
  taskId: 'task-1', chatId: 'chat-1', provider: 'codex',
};
const job = { action_id: input.actionId, attempts: 1, lease_token: 'current-lease' };

test('enqueue checks the exact optional schema in the same transaction and encrypts the bounded snapshot', async t => {
  const previous = process.env.WEACON_BOT_CREDENTIAL_KEY;
  process.env.WEACON_BOT_CREDENTIAL_KEY = randomBytes(32).toString('hex');
  t.after(() => {
    if (previous === undefined) delete process.env.WEACON_BOT_CREDENTIAL_KEY;
    else process.env.WEACON_BOT_CREDENTIAL_KEY = previous;
  });
  const sql = readFileSync(new URL('../module/rds/migrations/077_chat_creation_links_and_group_completion.sql', import.meta.url));
  const checksum = createHash('sha256').update(sql).digest('hex');
  let migration = null;
  const writes = [];
  const tx = {
    queryOne: async (_statement, args) => {
      assert.deepEqual(args, ['077']);
      return migration;
    },
    execute: async (statement, args) => writes.push({ statement, args }),
  };
  const load = groupInitializationLoader({ 'module/rds': {}, 'module/rds/index': {} });
  const { enqueueGroupCompletion } = load('module/bot/group-completion-outbox.ts');
  const { decryptBotSecret } = load('module/user-bots/credentials.ts');
  const { prepareGroupCompletionReply } = load('module/lark/group-completion-card.ts');

  await enqueueGroupCompletion(tx, input);
  assert.deepEqual(writes, []);
  migration = { version: '077', checksum: 'mismatched' };
  await assert.rejects(enqueueGroupCompletion(tx, input), /checksum mismatch/);
  assert.deepEqual(writes, []);

  migration = { version: '077', checksum };
  const answer = `private result\n${'😀'.repeat(10_000)}`;
  await enqueueGroupCompletion(tx, { ...input, answer });
  const [{ statement, args }] = writes;
  assert.match(statement, /ON DUPLICATE KEY UPDATE action_id = action_id/);
  assert.match(statement, /INTERVAL 30 MINUTE/);
  assert.deepEqual(args.slice(0, 6), Object.values(input));
  assert.equal(decryptBotSecret(args[6]), prepareGroupCompletionReply(answer));
  assert.ok(args[6].length < answer.length);
  await enqueueGroupCompletion(tx, { ...input, answer: ' ' });
  assert.equal(writes[1].args[6], null);
});

test('claims use bounded skip-locked leases and scrub expired snapshots', async () => {
  const writes = [];
  const tx = {
    query: async (statement, args) => {
      assert.match(statement, /FOR UPDATE SKIP LOCKED/);
      assert.match(statement, /lease_expires_at <= UTC_TIMESTAMP\(3\)/);
      if (statement.includes('attempts >= ?')) return [{ action_id: 'expired' }];
      assert.match(statement, /LIMIT 5 FOR UPDATE/);
      assert.deepEqual(args, [7, 30]);
      return [{ action_id: job.action_id, attempts: 3, content_fallback: 1 }];
    },
    execute: async (statement, args) => writes.push({ statement, args }),
  };
  const load = groupInitializationLoader({
    'module/rds/schema': { groupCompletionSchemaAvailable: async () => true },
    'module/rds': { withWeaconTransaction: async (fn) => fn(tx) },
  });
  const { claimGroupCompletionJobs } = load('module/bot/group-completion-outbox.ts');
  const [claimed] = await claimGroupCompletionJobs();
  assert.equal(claimed.attempts, 4);
  assert.equal(claimed.content_fallback, true);
  assert.match(writes[0].statement, /answer_encrypted = NULL/);
  assert.deepEqual(writes[0].args, ['expired']);
  assert.match(writes[1].statement, /INTERVAL 2 MINUTE/);
  assert.deepEqual(writes[1].args, [claimed.lease_token, job.action_id]);
});

test('only a live lease can select the content fallback and scrub the snapshot', async () => {
  let affectedRows = 0;
  const load = groupInitializationLoader({
    'module/rds/schema': {},
    'module/rds': { executeWeacon: async (statement, args) => {
      assert.match(statement, /SET content_fallback = 1, answer_encrypted = NULL/);
      assert.match(statement, /WHERE action_id = \? AND lease_token = \? AND lease_expires_at > UTC_TIMESTAMP\(3\)/);
      assert.match(statement, /AND status = 'pending' AND content_fallback = 0/);
      assert.deepEqual(args, [job.action_id, job.lease_token]);
      return { affectedRows };
    } },
  });
  const { markGroupCompletionFallback } = load('module/bot/group-completion-outbox.ts');
  assert.equal(await markGroupCompletionFallback(job), false);
  affectedRows = 1;
  assert.equal(await markGroupCompletionFallback(job), true);
});

test('all final outcomes scrub answers and completion is fenced by the current lease', async () => {
  const writes = [];
  const load = groupInitializationLoader({
    'module/rds/schema': {},
    'module/rds': { executeWeacon: async (statement, args) => writes.push({ statement, args }) },
  });
  const { finishGroupCompletion } = load('module/bot/group-completion-outbox.ts');
  await finishGroupCompletion(job, 'retry');
  await finishGroupCompletion({ ...job, attempts: 7 }, 'retry');
  await finishGroupCompletion(job, { status: 'sent', messageId: 'om_sent' });
  await finishGroupCompletion(job, { status: 'skipped', reason: 'recipient_unavailable' });
  await finishGroupCompletion(job, { status: 'skipped', reason: 'sensitive unexpected detail' });

  assert.match(writes[0].statement, /next_attempt_at = DATE_ADD/);
  assert.doesNotMatch(writes[0].statement, /answer_encrypted = NULL/);
  assert.deepEqual(writes.map(({ args }) => args), [
    [5, job.action_id, job.lease_token],
    ['failed', null, 'retry_exhausted', job.action_id, job.lease_token],
    ['sent', 'om_sent', null, job.action_id, job.lease_token],
    ['skipped', null, 'recipient_unavailable', job.action_id, job.lease_token],
    ['skipped', null, 'delivery_skipped', job.action_id, job.lease_token],
  ]);
  for (const { statement } of writes) assert.match(statement, /WHERE action_id = \? AND lease_token = \?/);
  for (const { statement } of writes.slice(1)) assert.match(statement, /answer_encrypted = NULL/);
});

test('timed-out send attempts abort and retry while other jobs in the claimed batch finish', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const results = new Map();
  const sentJob = { ...job, action_id: 'other-action' };
  let hungSignal;
  const load = groupInitializationLoader({
    'module/bot/group-completion-outbox': {
      GROUP_COMPLETION_ATTEMPT_TIMEOUT_SECONDS: 30,
      claimGroupCompletionJobs: async () => [job, sentJob],
      finishGroupCompletion: async (entry, result) => results.set(entry.action_id, result),
    },
    'module/bot/group-completion-delivery': {
      deliverGroupCompletion: async (entry, signal) => {
        if (entry.action_id === sentJob.action_id) return { status: 'sent', messageId: 'om_sent' };
        hungSignal = signal;
        return new Promise(() => {});
      },
    },
  });
  const { drainGroupCompletionNotifications } = load('module/bot/group-completion-runtime.ts');
  const pending = drainGroupCompletionNotifications();
  await Promise.resolve();
  assert.equal(hungSignal.aborted, false);
  t.mock.timers.tick(30_000);
  await pending;
  assert.equal(hungSignal.aborted, true);
  assert.equal(results.get(job.action_id), 'retry');
  assert.deepEqual(results.get(sentJob.action_id), { status: 'sent', messageId: 'om_sent' });
});
