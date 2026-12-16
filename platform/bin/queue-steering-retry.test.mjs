import * as chatMentions from '../app/lib/chatMentions.mjs';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import test from 'node:test';
import ts from 'typescript';

function fixture() {
  const queue = { message_id: 'source-queue', chat_id: 'chat', status: 'queued', payload_json: { text: '补充', resourceIds: [], mentions: [] } };
  const deliveries = new Map();
  const calls = [];
  let nextStatus = 'rejected';
  const result = (id) => ({ ok: deliveries.get(id).status === 'accepted', status: 200,
    messageId: id, delivery: deliveries.get(id).status });
  const exports = {};
  const modules = {
    'server-only': {}, 'node:crypto': { randomUUID },
    '../rds': { queryOneWeaconRow: async () => queue, withWeaconTransaction: async () => null },
    '../rds/schema': { ensureChatMessageQueueSchema: async () => {} },
    './chat-delivery-ledger': { getChatDelivery: async (_owner, _chat, id) => deliveries.get(id) ?? null },
    './chat-steering': {
      validMessageId: (id) => /^[a-f0-9-]{36}$/.test(id),
      queryChatSteering: async (_owner, _chat, id) => result(id),
      steerChatMessage: async (input) => {
        calls.push(input);
        deliveries.set(input.messageId, { source_queue_id: input.sourceQueueId, status: nextStatus });
        queue.status = nextStatus === 'rejected' ? 'queued' : nextStatus === 'accepted' ? 'cancelled' : 'steering';
        queue.payload_json.steeringMessageId = input.messageId;
        return result(input.messageId);
      },
    },
  };
  const source = fs.readFileSync(new URL('../module/tasks/chat-message-queue.ts', import.meta.url), 'utf8');
  const code = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  new Function('exports', 'require', code)(exports, (name) => modules[name] ?? {});
  return { api: exports, calls, deliveries, queue, setStatus(value) { nextStatus = value; } };
}

test('a new delivery after definite rejection retries the same FIFO item, while replaying a request only queries', async () => {
  const f = fixture();
  const first = randomUUID(), retry = randomUUID();
  const send = (id, run) => f.api.steerQueuedChatMessage('owner', 'chat', 'source-queue', run, 'owner', id);
  assert.equal((await send(first, 'run-1')).delivery, 'rejected');
  assert.equal((await send(first, 'run-1')).delivery, 'rejected');
  assert.equal(f.calls.length, 1);
  f.setStatus('accepted');
  assert.equal((await send(retry, 'run-2')).delivery, 'accepted');
  assert.deepEqual(f.calls.map((call) => [call.sourceQueueId, call.messageId, call.expectedRunId]), [
    ['source-queue', first, 'run-1'], ['source-queue', retry, 'run-2'],
  ]);
  assert.equal((await send(retry, 'run-2')).delivery, 'accepted');
  assert.equal(f.calls.length, 2);
});

test('a different attempt cannot claim an unresolved queue delivery and cannot query another FIFO item', async () => {
  const f = fixture();
  const first = randomUUID(), second = randomUUID();
  f.setStatus('unknown');
  await f.api.steerQueuedChatMessage('owner', 'chat', 'source-queue', 'run', 'owner', first);
  assert.equal((await f.api.steerQueuedChatMessage('owner', 'chat', 'source-queue', 'run', 'owner', second)).delivery, 'rejected');
  assert.equal(f.calls.length, 1);
  f.deliveries.set(second, { source_queue_id: 'other-queue', status: 'accepted' });
  await assert.rejects(f.api.steerQueuedChatMessage('owner', 'chat', 'source-queue', 'run', 'owner', second), /不属于/);
});

test('queue API does not misreport a failed receipt lookup as proof of rejection', async () => {
  class ChatQueueSteeringError extends Error {}
  class DevboxAccessError extends Error {}
  let failure = new Error('database unavailable while reading an existing delivery');
  const exports = {};
  const modules = {
    'node:crypto': { randomUUID },
    '@/module/tasks/chat-request-identity': { chatRequestIdentity: (_request, browserIdentity) => browserIdentity(), chatRequestSource: () => 'web', chatRequestOrigin: () => undefined },
    'next/headers': { cookies: () => ({ get: () => ({ value: 'session' }) }) },
    'next/server': { NextResponse: { json: (body, init) => ({ body, status: init?.status ?? 200 }) } },
    '@/module/tasks/subagent-injection-control': { captureSubagentInjectionPause: (_id, value) => value },
    '@/module/tasks/app-server': { chatSettings: (value) => value ?? {} },
    '@/app/lib/chatMentions.mjs': chatMentions,
    '@/module/auth': { parseSession: () => ({ ssoId: 'owner' }) },
    '@/module/tasks/registry': {
      getChatForOperator: async () => ({ owner_sso_id: 'owner', task_id: 'task' }),
      getTaskForChatOwner: async () => ({ agent_id: 'agent' }),
    },
    '@/module/agents/access': { DevboxAccessError, requireDevboxUse: async () => {} },
    '@/module/tasks/chat-message-queue': {
      ChatQueueSteeringError,
      steerQueuedChatMessage: async () => { throw failure; },
    },
    '@/module/tasks/resources': {},
    '@/module/tasks/chat-message-origin': { resolveMessageOrigins: async () => new Map() },
  };
  const source = fs.readFileSync(new URL('../app/api/tasks/chat/[chatId]/queue/route.ts', import.meta.url), 'utf8');
  const code = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  new Function('exports', 'require', code)(exports, (name) => {
    assert.ok(Object.hasOwn(modules, name), name);
    return modules[name];
  });
  const requestId = randomUUID();
  const req = { json: async () => ({ id: 'queue', requestId, operation: 'steer' }) };
  const unknown = await exports.PATCH(req, { params: { chatId: 'chat' } });
  assert.equal(unknown.status, 503);
  assert.equal(unknown.body.delivery, 'unknown');
  assert.equal(unknown.body.messageId, requestId);
  failure = new ChatQueueSteeringError('invalid message');
  const rejected = await exports.PATCH(req, { params: { chatId: 'chat' } });
  assert.equal(rejected.status, 409);
  assert.equal(rejected.body.delivery, 'rejected');
  modules['@/module/tasks/chat-message-queue'].steerQueuedChatMessage = async () => ({
    ok: true, status: 200, delivery: 'accepted', messageId: requestId,
    payload: { text: 'original', resourceIds: [], messageOrigin: { chatId: 'private-source', taskId: 'private-task' } },
  });
  modules['@/module/tasks/chat-message-origin'].resolveMessageOrigins = async () => new Map([['private-source', { title: null }]]);
  const accepted = await exports.PATCH(req, { params: { chatId: 'chat' } });
  assert.equal(accepted.body.payload.text, 'original');
  assert.deepEqual(accepted.body.origin, { title: null });
  assert.doesNotMatch(JSON.stringify(accepted.body), /private-source|private-task|messageOrigin/);
});
