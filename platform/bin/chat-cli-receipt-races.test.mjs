import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import test from 'node:test';
import ts from 'typescript';

// Reuse the real service/store fixture without registering its other tests.
// Its transaction host serializes writes just as the operation row lock does.
const fixtureUrl = new URL('./chat-cli-operations.test.mjs', import.meta.url);
const source = fs.readFileSync(fixtureUrl, 'utf8');
const prefix = source.slice(source.indexOf('function load('), source.indexOf("test('Platform validates"))
  .replaceAll('import.meta.url', 'fixtureUrl');
const { fixture, load } = new Function('assert', 'crypto', 'fs', 'ts', 'fixtureUrl',
  prefix + '\nreturn { fixture, load };')(assert, crypto, fs, ts, fixtureUrl);

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

function pauseReceiptRead(f) {
  const reached = deferred(), resume = deferred();
  const get = f.module.getChatOperationRequest;
  let intercepted = false;
  f.module.getChatOperationRequest = async (...args) => {
    const old = await get(...args);
    if (!intercepted) {
      intercepted = true;
      reached.resolve();
      await resume.promise;
    }
    return old;
  };
  return { reached, resume, get };
}

test('a dispatch marker written after receipt reads cannot yield even one rejected response', async () => {
  const f = fixture(), input = f.input('queue-add');
  await f.service.executeChatCliOperation(input, f.identity);
  const paused = pauseReceiptRead(f);
  const polling = f.service.executeChatCliOperation(f.input('receipt', { requestId: input.requestId }), f.identity);
  await paused.reached.promise;
  await f.module.markChatQueueDispatchAttempt({ actorSsoId: 'owner', chatId: 'target', messageId: input.requestId, actionId: 'uncertain-attempt' });
  f.queueRows.set(input.requestId, { status: 'cancelled', action_id: 'uncertain-attempt', dispatched_at: null, last_error: 'unknown delivery hidden' });
  paused.resume.resolve();
  const first = await polling;
  assert.equal(first.statusCode, 202);
  assert.equal(first.body.status, 'unknown');
  assert.equal(first.body.dispatchAttemptedActionId, 'uncertain-attempt');
  assert.equal(first.body.queueDeliveryRejected, undefined);
  const stored = await paused.get('owner', input.requestId);
  assert.equal(stored.status, first.body.status);
  assert.deepEqual(f.module.chatOperationResultBody(stored), first.body);
  const second = await f.service.executeChatCliOperation(f.input('receipt', { requestId: input.requestId }), f.identity);
  assert.equal(second.statusCode, 202);
  assert.equal(second.body.status, 'unknown');
});

test('a committed negative receipt closes the logical request before any later dispatch or web retry', async () => {
  for (const status of ['failed', 'cancelled']) {
    const f = fixture(), input = f.input('queue-add');
    await f.service.executeChatCliOperation(input, f.identity);
    f.queueRows.set(input.requestId, { status, action_id: 'queue-action', dispatched_at: null, last_error: 'not sent' });
    const rejected = await f.service.executeChatCliOperation(f.input('receipt', { requestId: input.requestId }), f.identity);
    assert.equal(rejected.statusCode, 409);
    assert.equal(rejected.body.queueDeliveryRejected, true);
    await assert.rejects(f.module.markChatQueueDispatchAttempt({ actorSsoId: 'owner', chatId: 'target', messageId: input.requestId, actionId: 'late-attempt' }),
      { code: 'CLI_QUEUE_DELIVERY_REJECTED', status: 409 });
    assert.equal(f.attributions.get(input.requestId).actionId, 'queue-action');
    const row = await f.module.getChatOperationRequest('owner', input.requestId);
    // Neither an enqueue response nor a retry of the original CLI command reopens it.
    assert.equal((await f.module.finishChatOperationRequest(row, { statusCode: 202, body: { ok: true, status: 'queued' } })).statusCode, 409);
    assert.equal((await f.service.executeChatCliOperation(input, f.identity)).statusCode, 409);
    assert.equal(f.calls.filter((call) => call.operation === 'enqueue').length, 1);

    const queue = load('module/tasks/chat-message-queue.ts', {
      '../rds/schema': { ensureChatMessageQueueSchema: async () => {} },
      '../rds': { queryOneWeaconRow: async () => ({ payload_json: { messageSource: 'cli', submittedBySsoId: 'owner' } }) },
      './chat-operation-requests': f.module,
    });
    const route = load('app/api/tasks/chat/[chatId]/queue/route.ts', {
      'next/server': { NextResponse: Response },
      '@/module/tasks/chat-request-identity': { chatRequestIdentity: () => f.identity },
      '@/module/tasks/registry': { getChatForOperator: async () => ({ owner_sso_id: 'owner' }) },
      '@/module/tasks/chat-message-queue': queue,
      '@/app/lib/chatMentions.mjs': load('app/lib/chatMentions.mjs'),
    });
    const response = await route.PATCH(new Request('http://test/queue', { method: 'PATCH', body: JSON.stringify({ id: input.requestId }) }), { params: { chatId: 'target' } });
    assert.equal(response.status, 409);
    const body = await response.json();
    assert.match(body.error, /移回输入框.*新的请求 ID/);
    assert.equal(body.code, 'CLI_QUEUE_DELIVERY_REJECTED');
  }
});

test('a terminal callback racing either negative or positive queue inference retains its authoritative result', async () => {
  for (const dispatched_at of [null, '2026-10-29']) {
    const f = fixture(), input = f.input('queue-add');
    await f.service.executeChatCliOperation(input, f.identity);
    const paused = pauseReceiptRead(f);
    const polling = f.service.executeChatCliOperation(f.input('receipt', { requestId: input.requestId }), f.identity);
    await paused.reached.promise;
    await f.module.acceptChatOperationCallback({ stage: 'chat-done', actionType: 'task-chat-send-codex', agentId: 'target-agent', actionId: 'queue-action',
      payload: { chatId: 'target', taskId: 'task-target', operation: 'turn' } });
    f.queueRows.set(input.requestId, { status: 'cancelled', action_id: 'queue-action', dispatched_at, last_error: 'stale queue inference' });
    paused.resume.resolve();
    const first = await polling;
    assert.equal(first.statusCode, 200);
    assert.equal(first.body.status, 'accepted');
    assert.equal(first.body.executionStatus, 'succeeded');
    assert.equal(first.body.executionStatusSource, 'callback');
    assert.equal(first.body.executionError, undefined);
    assert.equal(first.body.error, undefined);
    const row = await paused.get('owner', input.requestId);
    const late = await f.module.finishChatOperationRequest(row, { statusCode: 202, body: { ok: false, status: 'unknown' } });
    assert.equal(late.body.executionStatus, 'succeeded');
  }
});

test('untracked historical negatives stay unknown, and normal tracked dispatch stays open until rejection is confirmed', async () => {
  const f = fixture(), input = f.input('queue-add');
  await f.service.executeChatCliOperation(input, f.identity);
  const row = [...f.rows.values()][0];
  row.result_json = JSON.stringify({ ok: true, status: 'queued' });
  f.queueRows.set(input.requestId, { status: 'failed', action_id: 'queue-action', dispatched_at: null, last_error: null });
  const receipt = await f.service.executeChatCliOperation(f.input('receipt', { requestId: input.requestId }), f.identity);
  assert.equal(receipt.body.status, 'unknown');
  assert.equal(receipt.body.queueDeliveryRejected, undefined);
  await f.module.markChatQueueDispatchAttempt({ actorSsoId: 'owner', chatId: 'target', messageId: input.requestId, actionId: 'normal-retry' });
  assert.equal(f.attributions.get(input.requestId).actionId, 'normal-retry');
  assert.equal(f.module.chatOperationResultBody(await f.module.getChatOperationRequest('owner', input.requestId)).dispatchAttemptedActionId, 'normal-retry');
});
