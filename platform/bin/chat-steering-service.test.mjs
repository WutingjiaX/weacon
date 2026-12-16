import * as chatMentions from '../app/lib/chatMentions.mjs';
import { isCodexPlatformCommand } from '../app/lib/composerSubmitIntent.mjs';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import ts from 'typescript';

const read = (file) => readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
const messageId = '12345678-1234-1234-1234-123456789abc';
function fixture(overrides = {}) {
  let row = null;
  const dispatched = [];
  const settled = [];
  const chat = { chat_id: 'chat', task_id: 'task', owner_sso_id: 'owner', provider: 'claude-code', session_id: 'session', settings_json: '{}' };
  const task = { task_id: 'task', agent_id: 'agent' };
  const registry = {
    getChatById: async () => chat, getTaskForChatOwner: async () => task,
    getChatForViewer: async () => chat, touchChatUserMessage: async () => {}, ...overrides.registry,
  };
  const ledger = {
    reserveChatDelivery: async (input) => {
      if (row) return { ...row, created: false };
      row = { owner_sso_id: input.ownerSsoId, chat_id: input.chatId, task_id: input.taskId,
        message_id: input.messageId, run_id: input.runId, status: 'pending', attempt_id: 'attempt', resource_ids_json: input.resourceIds };
      return { ...row, created: true };
    },
    getChatDelivery: async () => row,
    settleChatDelivery: async (input) => {
      settled.push(input);
      row.status = row.status === 'accepted' ? 'accepted' : input.status;
      row.last_error = input.error;
      return { ...row };
    }, ...overrides.ledger,
  };
  const dispatchAction = async (_id, action) => {
    dispatched.push(action.payload);
    return overrides.dispatch ? overrides.dispatch(action.payload) : { ok: true, body: { result: {
      delivery: { messageId, runId: 'run', status: 'accepted' },
    } } };
  };
  const modules = {
    '../../app/lib/chatMentions.mjs': chatMentions,
    '../../app/lib/composerSubmitIntent.mjs': { isCodexPlatformCommand },
    'server-only': {}, 'node:crypto': { createHash }, '../agents/registry': { dispatchAction },
    './app-server': { chatSettings: () => ({}) }, './providers': { providerAction: () => 'task-chat-send' },
    './registry': registry, './resources': { resolveReadyResources: async () => [], markResourcesUsed: async () => {}, ...overrides.resources },
    './linked-chat-sessions': { prepareLinkedChatMentions: async ({ targetChatIds }) => {
      assert.deepEqual(targetChatIds, (overrides.linked ?? []).map((row) => row.chatId)); return overrides.linked ?? [];
    } },
    './chat-message-attributions': { recordMessageAttribution: async () => {}, attributeChatEvents: async (_chatId, events) => events, messageActor: async () => undefined },
    './chat-session-transfer': { downloadChatSession: async () => {} }, './chat-delivery-ledger': ledger,
  };
  const exports = {};
  const code = ts.transpileModule(read('module/tasks/chat-steering.ts'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  new Function('exports', 'require', code)(exports, (name) => {
    assert.ok(Object.hasOwn(modules, name), `unexpected module ${name}`);
    return modules[name];
  });
  return { api: exports, dispatched, settled, row: () => row };
}
const input = { ownerSsoId: 'owner', viewerSsoId: 'owner', chatId: 'chat', messageId, expectedRunId: 'run',
  payload: { text: 'supplement', resourceIds: [], mentions: [] } };

test('repeated request queries persisted receipt without redispatching the user content', async () => {
  const { api, dispatched } = fixture();
  assert.equal((await api.steerChatMessage(input)).delivery, 'accepted');
  assert.equal((await api.steerChatMessage(input)).delivery, 'accepted');
  assert.deepEqual(dispatched.map((p) => p.operation), ['steer']);
});

test('temporary steering derives its reservation fence from the server Chat kind', async () => {
  for (const kind of ['temporary-chat', 'task-chat']) {
    let reservation;
    const f = fixture({ registry: { getChatById: async () => ({ chat_id: 'chat', task_id: 'task',
      owner_sso_id: 'owner', provider: 'claude-code', session_id: 'session', settings_json: '{}', chat_kind: kind }) },
      ledger: { reserveChatDelivery: async (value) => { reservation = value; throw new Error('stop after reservation'); } } });
    assert.equal((await f.api.steerChatMessage(input)).delivery, 'rejected');
    assert.equal(reservation.temporaryChat, kind === 'temporary-chat');
  }
});

test('mismatched run receipt cannot accept another target; polling never resends', async () => {
  const { api, dispatched } = fixture({ dispatch: async () => ({ ok: true, body: { result: {
    delivery: { messageId, runId: 'other-run', status: 'accepted' },
  } } }) });
  assert.equal((await api.steerChatMessage(input)).delivery, 'unknown');
  assert.equal((await api.queryChatSteering('owner', 'chat', messageId)).delivery, 'unknown');
  assert.deepEqual(dispatched.map((p) => p.operation), ['steer', 'steer-status']);
});

test('pre-dispatch resource failure rejects; post-dispatch timeout remains unknown', async () => {
  const resources = fixture({ resources: { resolveReadyResources: async () => { throw new Error('not owned'); } } });
  assert.equal((await resources.api.steerChatMessage(input)).delivery, 'rejected');
  assert.equal(resources.dispatched.length, 0);
  const timeout = fixture({ dispatch: async () => { throw new Error('timeout'); } });
  assert.equal((await timeout.api.steerChatMessage(input)).delivery, 'unknown');
  assert.equal(timeout.dispatched.length, 1);
});

test('steering drops stale chat references before lookup or transfer', async () => {
  const f = fixture();
  const payload = { ...input.payload, mentions: [{ kind: 'chat', chatId: 'chat', token: '@chat:chat' }] };
  assert.equal((await f.api.steerChatMessage({ ...input, payload })).delivery, 'accepted');
  assert.deepEqual(f.dispatched[0].mentions, []);
});

test('steering preserves the prepared main/subchat bundle without requiring child tokens', async () => {
  const linked = [{ kind: 'chat', chatId: 'another-chat', provider: 'codex', source: 'downloaded',
    subchats: [{ chatId: 'child-chat', provider: 'pi', source: 'downloaded', parentChatId: 'another-chat' }] }];
  const f = fixture({ linked });
  const result = await f.api.steerChatMessage({ ...input, payload: { ...input.payload, text: '@chat:another-chat 分析',
    mentions: [{ kind: 'chat', chatId: 'another-chat', token: '@chat:another-chat' }] } });
  assert.equal(result.delivery, 'accepted');
  assert.deepEqual(f.dispatched[0].mentions, linked);
});

test('steering rejects an explicit self reference with a parameter error before Provider I/O', async () => {
  const f = fixture();
  const result = await f.api.steerChatMessage({ ...input, payload: { ...input.payload, text: '@chat:chat',
    mentions: [{ kind: 'chat', chatId: 'chat', token: '@chat:chat' }],
  } });
  assert.equal(result.delivery, 'rejected');
  assert.equal(result.status, 400);
  assert.equal(result.code, 'CHAT_SELF_REFERENCE');
  assert.deepEqual(f.dispatched, []);
});

test('steering permits a self token quoted in logs without session lookup', async () => {
  const f = fixture();
  const text = '检查日志：`@chat:chat`';
  const result = await f.api.steerChatMessage({ ...input, payload: { ...input.payload, text } });
  assert.equal(result.delivery, 'accepted');
  assert.equal(f.dispatched[0].text, text);
  assert.deepEqual(f.dispatched[0].mentions, []);
});

test('receipt callback requires the assigned Agent and exact target run', async () => {
  const { api, row } = fixture({ dispatch: async () => ({ ok: false, body: {} }) });
  await api.steerChatMessage(input);
  await assert.rejects(api.acceptChatSteeringCallback('other', { chatId: 'chat', messageId, runId: 'run' }), /mismatch/);
  await api.acceptChatSteeringCallback('agent', { chatId: 'chat', messageId, runId: 'other' });
  assert.equal(row().status, 'unknown');
  await api.acceptChatSteeringCallback('agent', { chatId: 'chat', messageId, runId: 'run' });
  assert.equal(row().status, 'accepted');
});

test('owner mismatch cannot reserve or dispatch', async () => {
  const { api, dispatched, row } = fixture();
  assert.equal((await api.steerChatMessage({ ...input, ownerSsoId: 'other' })).delivery, 'rejected');
  assert.equal(row(), null);
  assert.equal(dispatched.length, 0);
});

test('deleted chat receipt remains unknown but is touched so it cannot starve reconciliation', async () => {
  let deleted = false;
  const chat = { chat_id: 'chat', task_id: 'task', owner_sso_id: 'owner', provider: 'claude-code', session_id: 'session' };
  const { api, settled } = fixture({
    registry: { getChatById: async () => deleted ? null : chat },
    dispatch: async () => ({ ok: false, body: {} }),
  });
  await api.steerChatMessage(input);
  const before = settled.length;
  deleted = true;
  assert.equal((await api.queryChatSteering('owner', 'chat', messageId)).delivery, 'unknown');
  assert.equal(settled.length, before + 1);
});

test('authoritative local non-dispatch rejects so the queue settlement releases steering', async () => {
  const { api, settled } = fixture({ dispatch: async () => ({
    ok: false, status: 503, notDispatched: true, body: { error: 'agent circuit is open' },
  }) });
  const result = await api.steerChatMessage({ ...input, sourceQueueId: messageId });
  assert.equal(result.delivery, 'rejected');
  assert.equal(settled.at(-1).status, 'rejected');
});

test('HTTP 503 without local proof and later unavailable status queries stay unknown', async () => {
  let unavailableQuery = false;
  const { api, dispatched } = fixture({ dispatch: async () => ({
    ok: false, status: 503, ...(unavailableQuery ? { notDispatched: true } : {}), body: { error: 'unavailable' },
  }) });
  assert.equal((await api.steerChatMessage(input)).delivery, 'unknown');
  unavailableQuery = true;
  assert.equal((await api.queryChatSteering('owner', 'chat', messageId)).delivery, 'unknown');
  assert.deepEqual(dispatched.map((payload) => payload.operation), ['steer', 'steer-status']);
});

for (const text of ['/xdev-fullstack:fullstack-prepare', '/unknown args', '/compact-extra']) {
  test(`Codex steering forwards slash prompt ${text}`, async () => {
    const f = fixture({ registry: { getChatById: async () => ({ chat_id: 'chat', task_id: 'task', owner_sso_id: 'owner', provider: 'codex', session_id: 'session' }) } });
    assert.equal((await f.api.steerChatMessage({ ...input, payload: { ...input.payload, text } })).delivery, 'accepted');
    assert.equal(f.dispatched[0].text, text);
  });
}
for (const [provider, text] of [['codex', '/compact'], ['codex', '/goal hello'], ['claude-code', '/unknown'], ['traex', '/unknown']]) {
  test(`${provider} rejects command ${text} before reserving delivery`, async () => {
    const f = fixture({ registry: { getChatById: async () => ({ chat_id: 'chat', task_id: 'task', owner_sso_id: 'owner', provider, session_id: 'session' }) } });
    assert.equal((await f.api.steerChatMessage({ ...input, payload: { ...input.payload, text } })).delivery, 'rejected');
    assert.equal(f.row(), null);
    assert.equal(f.dispatched.length, 0);
  });
}
