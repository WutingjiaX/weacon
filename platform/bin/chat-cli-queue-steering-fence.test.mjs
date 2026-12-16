import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import test from 'node:test';
import ts from 'typescript';

const fixtureUrl = new URL('./chat-cli-operations.test.mjs', import.meta.url);
const source = fs.readFileSync(fixtureUrl, 'utf8');
const prefix = source.slice(source.indexOf('function load('), source.indexOf("test('Platform validates")).replaceAll('import.meta.url', 'fixtureUrl');
const { fixture, load } = new Function('assert', 'crypto', 'fs', 'ts', 'fixtureUrl', prefix + '\nreturn { fixture, load };')(assert, crypto, fs, ts, fixtureUrl);

async function queueFixture(t, mode = 'accepted') {
  const f = fixture(), original = f.input('queue-add');
  await f.service.executeChatCliOperation(original, f.identity);
  const queued = { id: 1, message_id: original.requestId, chat_id: 'target', owner_sso_id: 'owner', task_id: 'task-target',
    action_id: 'queue-action', status: 'failed', dispatched_at: null, last_error: 'attachment unavailable',
    payload_json: { text: 'original CLI message', resourceIds: [], mentions: [], messageSource: 'cli', submittedBySsoId: 'owner' } };
  f.queueRows.set(original.requestId, queued);
  const dispatches = [], operations = { ...f.module };
  const db = {
    async queryOne(sql, args) {
      if (sql.includes('FROM weacon_chat_operation_requests')) return f.rows.has(args[0]) ? { ...f.rows.get(args[0]) } : null;
      if (sql.includes('FROM weacon_chat_message_deliveries')) {
        const id = args.length === 3 ? args[2] : args[1];
        return f.deliveries.has(id) ? { ...f.deliveries.get(id) } : null;
      }
      if (sql.includes('FROM weacon_chat_message_queue')) return { ...queued };
      throw new Error('Unexpected SQL: ' + sql);
    },
    async execute(sql, args) {
      if (sql.includes('INSERT INTO weacon_chat_message_deliveries')) {
        const [owner_sso_id, chat_id, task_id, message_id, run_id, payload_hash, source_queue_id, resource_ids_json, attempt_id] = args;
        if (!f.deliveries.has(message_id)) f.deliveries.set(message_id, { id: 1, owner_sso_id, chat_id, task_id,
          message_id, run_id, payload_hash, source_queue_id, resource_ids_json, attempt_id, status: 'pending' });
      } else if (sql.includes('UPDATE weacon_chat_message_deliveries')) {
        Object.assign([...f.deliveries.values()][0], { status: args[0], last_error: args[1] });
      } else if (sql.includes("SET status = 'queued'")) {
        queued.status = 'queued'; queued.last_error = null;
      } else if (sql.includes("SET status = 'steering'")) {
        queued.status = 'steering'; queued.payload_json.steeringMessageId = args[0];
      } else if (sql.includes('UPDATE weacon_chat_message_queue SET status = ?')) {
        queued.status = args[0]; delete queued.payload_json.steeringMessageId;
      } else throw new Error('Unexpected write: ' + sql);
      return { affectedRows: 1 };
    },
  };
  const rds = { withWeaconTransaction: (work) => work(db), queryOneWeaconRow: db.queryOne, executeWeacon: db.execute };
  const ledger = load('module/tasks/chat-delivery-ledger.ts', { '../rds': rds, '../rds/schema': { ensureChatDeliverySchema: async () => {} } });
  const mentions = load('app/lib/chatMentions.mjs');
  const steering = load('module/tasks/chat-steering.ts', {
    './registry': { getChatById: async () => f.chats.get('target'), getTaskForChatOwner: async () => f.tasks.get('task-target'), touchChatUserMessage: async () => {} },
    './app-server': { chatSettings: (value) => value ?? {} }, './providers': load('module/tasks/providers.ts'),
    '../../app/lib/chatMentions.mjs': mentions, '../../app/lib/composerSubmitIntent.mjs': { isCodexPlatformCommand: () => false },
    './resources': { resolveReadyResources: async () => [], markResourcesUsed: async () => {} },
    './chat-operation-requests': operations,
    './chat-message-attributions': { recordMessageAttribution: async (input) => {
      f.attributions.set(input.messageId, { actorSsoId: input.actorSsoId, chatId: input.chatId, actionId: input.actionId, origin: input.origin });
    }, messageActor: async () => undefined },
    './chat-delivery-ledger': ledger,
    '../agents/registry': { dispatchAction: async (_agentId, action) => {
      dispatches.push(action);
      return { ok: mode === 'accepted', body: { ok: mode === 'accepted', result: { delivery: {
        messageId: action.payload.messageId, runId: action.payload.expectedRunId, status: mode,
      } } } };
    } },
  });
  const queue = load('module/tasks/chat-message-queue.ts', {
    '../rds': rds, '../rds/schema': { ensureChatMessageQueueSchema: async () => {} },
    './chat-operation-requests': operations, './chat-steering': steering, './chat-delivery-ledger': ledger,
    './user-session-reference-queue-retry': { retryUserReferenceQueueMessage: async () => null },
    './chat-queue-retry': load('module/tasks/chat-queue-retry.ts', { '../../app/lib/chatMentions.mjs': mentions, './chat-operation-requests': operations }),
    '../../app/lib/chatMentions.mjs': mentions,
  });
  const key = Symbol.for('weacon.chat-message-queue.draining'), previous = globalThis[key];
  globalThis[key] = { draining: new Set(['target']), pending: new Set() };
  t.after(() => { if (previous === undefined) delete globalThis[key]; else globalThis[key] = previous; });
  const receipt = () => f.service.executeChatCliOperation(f.input('receipt', { requestId: original.requestId }), f.identity);
  const steer = (id = crypto.randomUUID()) => queue.steerQueuedChatMessage('owner', 'target', original.requestId, 'current-run', 'owner', id);
  return { f, original, queued, queue, operations, dispatches, receipt, steer };
}

test('web retry rechecks the same operation lock after an earlier preflight passes', async (t) => {
  const h = await queueFixture(t);
  let checked = false;
  h.operations.assertChatQueueOperationOpen = async (input, transaction) => {
    await h.f.module.assertChatQueueOperationOpen(input, transaction);
    if (!transaction && !checked) {
      checked = true;
      assert.equal((await h.receipt()).body.queueDeliveryRejected, true);
    }
  };
  await assert.rejects(h.queue.retryChatMessage('owner', 'target', h.original.requestId), { code: 'CLI_QUEUE_DELIVERY_REJECTED' });
  assert.equal(h.queued.status, 'failed');
  assert.equal(h.dispatches.length, 0);
});

test('even an already reopened queue item cannot steer past a committed original CLI request fence', async (t) => {
  const h = await queueFixture(t);
  assert.equal((await h.receipt()).body.queueDeliveryRejected, true);
  // Model an old worker/retry that has already put the row back in queued.
  h.queued.status = 'queued';
  const result = await h.steer();
  assert.equal(result.delivery, 'rejected');
  assert.match(result.error, /移回输入框.*新的请求 ID/);
  assert.equal(h.dispatches.length, 0);
  assert.equal((await h.receipt()).body.status, 'rejected');
});

test('accepted native steering confirms the original CLI request through its source queue and actor', async (t) => {
  const h = await queueFixture(t);
  h.queued.status = 'queued';
  const steeringId = crypto.randomUUID();
  assert.equal((await h.steer(steeringId)).delivery, 'accepted');
  assert.equal(h.queued.status, 'cancelled');
  const result = await h.receipt(), delivery = h.f.deliveries.get(steeringId);
  assert.equal(result.body.status, 'accepted');
  assert.equal(result.body.messageId, h.original.requestId);
  assert.equal(result.body.steeringMessageId, steeringId);
  assert.equal(result.body.actionId, delivery.attempt_id);
  assert.equal(result.body.runId, 'current-run');
  assert.notEqual(delivery.attempt_id, steeringId);
  assert.equal(h.f.module.chatOperationResultBody(await h.f.module.getChatOperationRequest('owner', h.original.requestId)).dispatchAttemptedActionId, delivery.attempt_id);
});

test('queue-to-steer keeps the originating Chat when another browser operator injects it', async (t) => {
  const h = await queueFixture(t);
  const origin = { chatId: 'source-a', taskId: 'task-source' };
  h.queued.payload_json.messageOrigin = origin;
  h.queued.status = 'queued';
  const id = crypto.randomUUID();
  assert.equal((await h.steer(id)).delivery, 'accepted');
  assert.deepEqual(h.f.attributions.get(id).origin, origin);
  assert.equal(h.dispatches[0].payload.origin, undefined, 'display metadata must not enter model input');
});

test('pending/unknown steering and an accepted delivery with another actor never falsely reject or accept the CLI request', async (t) => {
  for (const mode of ['pending', 'unknown', 'accepted']) await t.test(mode, async (t) => {
    const h = await queueFixture(t, mode);
    h.queued.status = 'queued';
    const steeringId = crypto.randomUUID();
    await h.steer(steeringId);
    h.queued.status = 'cancelled'; // User hides an uncertain delivery.
    if (mode === 'accepted') h.f.attributions.get(steeringId).actorSsoId = 'other-actor';
    const receipt = await h.receipt();
    assert.equal(receipt.statusCode, 202);
    assert.equal(receipt.body.status, 'unknown');
    assert.equal(receipt.body.queueDeliveryRejected, undefined);
  });
});
