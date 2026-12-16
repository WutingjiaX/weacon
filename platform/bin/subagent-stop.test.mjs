import assert from 'node:assert/strict';
process.env.WEACON_AGENT_WS_GATEWAY_SECRET = 'test-gateway';
import crypto from 'node:crypto';
import test from 'node:test';

import { load, deferred, fixture, providerAction, chatSettings } from './subagent-stop-harness.mjs';

for (const provider of ['claude-code', 'codex', 'traex', 'pi']) {
  test(`${provider}: Stop fences callbacks, retries and reloads without losing either result queue`, async () => {
    const h = fixture(provider);
    await h.control.stopWithSubagentInjectionsPaused(h.main.chat_id, async () => {
      assert.ok(h.settings.subagentInjectionPauseId, 'pause precedes the Agent interrupt');
      // A fast interrupted callback attempts to drain before Stop returns.
      await h.injector.drainMainChat(h.main.chat_id);
    });
    const restarted = h.newInjector(h.newControl());
    for (let i = 0; i < 3; i++) await restarted.drainMainChat(h.main.chat_id);
    assert.deepEqual(h.events, []);
    assert.equal(h.first.length, 1);
    assert.equal(h.resumed.length, 1);
    await h.send(async () => ({ ok: true }));
    await restarted.drainMainChat(h.main.chat_id);
    await restarted.drainMainChat(h.main.chat_id);
    assert.deepEqual(h.events, ['child', 'round-2']);
    assert.equal(h.settings.model, 'retained');
    assert.equal(h.first.length + h.resumed.length, 0);
  });
}

test('Stop during asynchronous injection preparation is rechecked before dispatch', async () => {
  const h = fixture();
  const preparing = deferred(), release = deferred();
  h.prepare = async () => { preparing.resolve(); await release.promise; return true; };
  const drain = h.injector.drainMainChat(h.main.chat_id);
  await preparing.promise;
  await h.control.stopWithSubagentInjectionsPaused(h.main.chat_id, async () => {});
  release.resolve();
  await drain;
  assert.deepEqual(h.events, []);
  assert.equal(h.first.length, 1);
});

test('Stop follows an injection already in transport and blocks every later result', async () => {
  const h = fixture();
  const started = deferred(), acknowledge = deferred();
  h.inject = async () => { started.resolve(); await acknowledge.promise; h.events.push('ack'); return { ok: true }; };
  const drain = h.injector.drainMainChat(h.main.chat_id);
  await started.promise;
  const stop = h.control.stopWithSubagentInjectionsPaused(h.main.chat_id, async () => { h.events.push('stop'); });
  await Promise.resolve();
  assert.deepEqual(h.events, ['child']);
  acknowledge.resolve();
  await Promise.all([drain, stop]);
  assert.ok(h.settings.subagentInjectionPauseId);
  await h.injector.drainMainChat(h.main.chat_id);
  assert.deepEqual(h.events, ['child', 'ack', 'stop']);
  assert.equal(h.resumed.length, 1);
});

test('failed sends and an old user acknowledgement cannot clear a later Stop', async () => {
  const h = fixture();
  const stop = () => h.control.stopWithSubagentInjectionsPaused(h.main.chat_id, async () => {});
  await stop();
  for (const result of [{ ok: false, status: 409 }, { ok: false, status: 504 }]) {
    await h.send(async () => result);
    assert.ok(h.settings.subagentInjectionPauseId);
  }
  const sent = deferred(), accepted = deferred();
  const user = h.send(async () => { sent.resolve(); return accepted.promise; });
  await sent.promise;
  const oldPause = h.settings.subagentInjectionPauseId;
  await stop();
  assert.notEqual(h.settings.subagentInjectionPauseId, oldPause);
  accepted.resolve({ ok: true });
  await user;
  assert.ok(h.settings.subagentInjectionPauseId);
  await h.send(async () => ({ ok: true }));
  assert.equal(h.settings.subagentInjectionPauseId, undefined);
});

test('queued user messages capture resume permission at enqueue; pre-Stop prompts cannot resume it', async () => {
  const h = fixture();
  const rows = [];
  const tx = { queryOne: async () => null,
    execute: async (_sql, args) => { rows.push(JSON.parse(args.at(-1))); } };
  const queue = load('module/tasks/chat-message-queue.ts', {
    'node:crypto': crypto, './subagent-injection-control': h.control, './app-server': { chatSettings },
  });
  const enqueue = () => queue.enqueueChatMessageInTransaction(tx, {
    chat: h.main, ownerSsoId: 'owner', messageId: crypto.randomUUID(),
    payload: { text: 'continue', mentions: [], resourceIds: [], origin: 'user' },
  });
  await enqueue();
  await h.control.stopWithSubagentInjectionsPaused(h.main.chat_id, async () => {});
  await h.send(async () => ({ ok: true }), rows[0].subagentInjectionResumeId);
  assert.ok(h.settings.subagentInjectionPauseId);
  await enqueue();
  await h.send(async () => ({ ok: true }), rows[1].subagentInjectionResumeId);
  assert.equal(h.settings.subagentInjectionPauseId, undefined);
});

test('a user request still preparing when Stop arrives cannot acquire permission to resume it', async () => {
  const h = fixture();
  const earlierChat = structuredClone(h.main);
  await h.control.stopWithSubagentInjectionsPaused(h.main.chat_id, async () => {});
  await h.send(async () => ({ ok: true }), earlierChat.settings_json.subagentInjectionPauseId ?? null);
  assert.ok(h.settings.subagentInjectionPauseId);
  let queued;
  const queue = load('module/tasks/chat-message-queue.ts', {
    'node:crypto': crypto, './app-server': { chatSettings },
  });
  await queue.enqueueChatMessageInTransaction({ queryOne: async () => null,
    execute: async (_sql, args) => { queued = JSON.parse(args.at(-1)); },
  }, { chat: earlierChat, ownerSsoId: 'owner', messageId: crypto.randomUUID(),
    payload: { text: 'older prompt', mentions: [], resourceIds: [] } });
  await h.send(async () => ({ ok: true }), queued.subagentInjectionResumeId);
  assert.ok(h.settings.subagentInjectionPauseId);
});

test('both settings writers preserve the server Stop fence, including against forged snapshots', async () => {
  const writes = [];
  const registry = load('module/tasks/registry.ts', {
    '../rds': { executeWeacon: async (...args) => { writes.push(args); } },
    './session-state-store.mjs': { createSessionStateStore: () => ({}) },
  });
  await registry.updateChatSettingsById('chat', { subagentInjectionPauseId: 'forged', subagentInjectionStopState: { aliases: { forged: 'previous' } }, model: 'new' });
  await registry.updateChatSettings('owner', 'chat', {});
  for (const [sql] of writes) {
    assert.match(sql, /'subagentInjectionPauseId', JSON_EXTRACT\(settings_json, '\$\.subagentInjectionPauseId'\)/);
    assert.match(sql, /'subagentInjectionStopState', JSON_EXTRACT\(settings_json, '\$\.subagentInjectionStopState'\)/);
    assert.match(sql, /'subagentInjectionResumeRequests', JSON_EXTRACT\(settings_json, '\$\.subagentInjectionResumeRequests'\)/);
    assert.match(sql, /JSON_REMOVE\(\?, '\$\.subagentInjectionResumeRequests', '\$\.subagentInjectionStopState', '\$\.chatTreeDeleting'\)/);
  }
});

test('Stop still interrupts on write failure, fences result retries locally and retries persistence', async () => {
  const h = fixture();
  h.failPauseWrites = 2;
  let stopped = 0;
  const result = await h.control.stopWithSubagentInjectionsPaused(h.main.chat_id, async () => {
    stopped++;
    return { ok: true };
  });
  assert.equal(result.ok, true);
  assert.equal(stopped, 1);
  assert.equal(h.settings.subagentInjectionPauseId, undefined);
  await h.injector.drainMainChat(h.main.chat_id);
  assert.deepEqual(h.events, []);
  await h.control.retryPendingSubagentStops();
  assert.equal(h.settings.subagentInjectionPauseId, undefined);
  await h.control.retryPendingSubagentStops();
  assert.ok(h.settings.subagentInjectionPauseId);
  await h.newInjector(h.newControl()).drainMainChat(h.main.chat_id);
  assert.deepEqual(h.events, []);
});

test('a newer Stop supersedes a failed pause write and cannot be overwritten by its retry', async () => {
  const h = fixture();
  h.failPauseWrites = 1;
  await h.control.stopWithSubagentInjectionsPaused(h.main.chat_id, async () => {});
  await h.control.stopWithSubagentInjectionsPaused(h.main.chat_id, async () => {});
  const latestPause = h.settings.subagentInjectionPauseId;
  await h.control.retryPendingSubagentStops();
  assert.equal(h.settings.subagentInjectionPauseId, latestPause);
});

test('immediate continuation resumes a local Stop fence without letting later persistence re-pause it', async () => {
  const h = fixture();
  const oldSnapshot = h.control.captureSubagentInjectionPause(h.main.chat_id, null);
  h.failPauseWrites = 1;
  await h.control.stopWithSubagentInjectionsPaused(h.main.chat_id, async () => {});
  await h.send(async () => ({ ok: true }), oldSnapshot);
  assert.ok(h.control.captureSubagentInjectionPause(h.main.chat_id, null));
  await h.send(async () => ({ ok: true }));
  await h.control.retryPendingSubagentStops();
  assert.equal(h.settings.subagentInjectionPauseId, undefined);
  assert.equal(h.control.captureSubagentInjectionPause(h.main.chat_id, null), null);
  await h.injector.drainMainChat(h.main.chat_id);
  assert.deepEqual(h.events, ['child']);
});

test('the queue recovery worker persists failed Stop fences before scanning runnable chats', async () => {
  const h = fixture();
  h.failPauseWrites = 1;
  await h.control.stopWithSubagentInjectionsPaused(h.main.chat_id, async () => {});
  const worker = load('module/tasks/chat-message-queue-runtime.ts', {
    './subagent-injection-control': h.control,
    './subagent-runs': { listRecoverableSubagentMainIds: async () => {
      assert.ok(h.settings.subagentInjectionPauseId);
      return [];
    } },
    './subagent-turns': { listRecoverableResumeMainIds: async () => [] },
    './chat-message-queue': { recoverOrphanedRunningChatMessages: async () => 0, listRecoverableChatQueueIds: async () => [] },
    './chat-delivery-ledger': { listUnsettledChatDeliveries: async () => [] },
  }, '\nexport { recoverChatMessageQueues as recoverTestQueues };');
  await worker.recoverTestQueues();
  assert.ok(h.settings.subagentInjectionPauseId);
});

function callbackRoute(h, control = h.control) {
  const seen = new Set();
  const route = load('app/api/callback/route.ts', {
    '@/module/user-bot-gateway/turn-controls': { refreshStartedTurnControl: async () => {} },
    'next/server': { NextResponse: { json: (body, init) => ({ body, status: init?.status ?? 200 }) } },
    '@/app/lib/appServerHistory.mjs': { shouldPersistChatCallback: () => false },
    '@/app/lib/claudeAutoContinue.mjs': { isClaudeAutoContinueFailure: () => false },
    '@/module/tasks/chat-operation-requests': { acceptChatOperationCallback: async () => {} },
    '@/module/tasks/chat-callback-runtime': {
        chatCallbackPolicy: async () => ({ accept: true, temporary: false }), isDuplicateChatCallback: (id) => seen.has(id),
      observeChatCallback() {}, rememberChatCallback: (id) => seen.add(id) },
    '@/module/tasks/chat-status-lifecycle': { updateChatStatusFromCallback: async () => {} },
    '@/module/tasks/subagent-injection-control': control,
    '@/module/tasks/bus': { publishChatEvent() {} },
    '@/module/bot/scheduled-task-notifier': { notifyScheduledTaskTriggered: async () => {} },
  });
  return (actionId, eventId = crypto.randomUUID(), stage = 'started', operation = 'turn') => route.POST({
    headers: new Headers({ authorization: 'Bearer test-gateway' }),
    json: async () => ({ actionType: providerAction(h.main.provider), type: stage, agentId: 'agent',
      actionId, eventId, version: '0.0.99', payload: { chatId: h.main.chat_id, taskId: 'task', operation } }),
  });
}

test('a failed HTTP resume is durably retried by a callback after reload; failed callbacks are not deduplicated', async () => {
  const h = fixture();
  await h.control.stopWithSubagentInjectionsPaused(h.main.chat_id, async () => {});
  const actionId = crypto.randomUUID();
  h.failClearWrites = 2;
  assert.equal((await h.send(async () => ({ ok: true }), undefined, actionId)).ok, true);
  assert.ok(h.settings.subagentInjectionPauseId);
  assert.ok(h.settings.subagentInjectionResumeRequests[actionId]);
  const callback = callbackRoute(h, h.newControl());
  const eventId = crypto.randomUUID();
  assert.equal((await callback(actionId, eventId)).status, 500);
  assert.ok(h.settings.subagentInjectionPauseId);
  assert.equal((await callback(actionId, eventId)).status, 200);
  assert.equal(h.settings.subagentInjectionPauseId, undefined);
  assert.equal(h.settings.subagentInjectionResumeRequests, undefined);
  assert.equal((await callback(actionId, eventId)).body.duplicate, true);
  await h.injector.drainMainChat(h.main.chat_id);
  assert.deepEqual(h.events, ['child']);
});

test('resume intent is durable before dispatch, handles early callbacks and never replays an unknown send', async () => {
  const h = fixture();
  await h.control.stopWithSubagentInjectionsPaused(h.main.chat_id, async () => {});
  const actionId = crypto.randomUUID();
  let sends = 0;
  const result = await h.send(async () => {
    sends++;
    assert.ok(h.settings.subagentInjectionResumeRequests[actionId]);
    await h.acknowledge(actionId);
    return { ok: false, status: 504 };
  }, undefined, actionId);
  assert.equal(result.status, 504);
  assert.equal(sends, 1);
  assert.equal(h.settings.subagentInjectionPauseId, undefined);
  h.failIntentWrites = 1;
  await h.control.stopWithSubagentInjectionsPaused(h.main.chat_id, async () => {});
  await assert.rejects(h.send(async () => { sends++; return { ok: true }; }), /intent write unavailable/);
  assert.equal(sends, 1);
});

test('only an authorized recorded user action can resume; a later Stop revokes every old intent', async () => {
  const h = fixture();
  await h.control.stopWithSubagentInjectionsPaused(h.main.chat_id, async () => {});
  const actionId = crypto.randomUUID();
  await h.send(async () => ({ ok: false, status: 504 }), undefined, actionId);
  for (const extra of [{ actionId: 'other-action' }, { agentId: 'other-agent' },
    { taskId: 'other-task' }, { provider: 'pi' }]) {
    await h.acknowledge(actionId, h.control, extra);
    assert.ok(h.settings.subagentInjectionPauseId);
  }
  await callbackRoute(h)(actionId, crypto.randomUUID(), 'started', 'command');
  assert.ok(h.settings.subagentInjectionPauseId);
  await h.control.stopWithSubagentInjectionsPaused(h.main.chat_id, async () => {});
  const latestPause = h.settings.subagentInjectionPauseId;
  await h.acknowledge(actionId);
  assert.equal(h.settings.subagentInjectionPauseId, latestPause);
});

test('concurrent user attempts retain independent durable receipts', async () => {
  const h = fixture();
  await h.control.stopWithSubagentInjectionsPaused(h.main.chat_id, async () => {});
  const firstId = crypto.randomUUID(), secondId = crypto.randomUUID();
  await h.send(async () => ({ ok: false, status: 504 }), undefined, firstId);
  await h.send(async () => ({ ok: false, status: 409 }), undefined, secondId);
  assert.deepEqual(Object.keys(h.settings.subagentInjectionResumeRequests).sort(), [firstId, secondId].sort());
  await h.acknowledge(firstId);
  assert.equal(h.settings.subagentInjectionPauseId, undefined);
});

test('both recovery scans exclude paused chats before applying their bounded batch limit', async () => {
  for (const [file, method] of [
    ['subagent-runs', 'listRecoverableSubagentMainIds'], ['subagent-turns', 'listRecoverableResumeMainIds'],
  ]) {
    let query;
    const store = load(`module/tasks/${file}.ts`, {
      '../rds': { queryWeaconRows: async (sql) => { query = sql; return [{ main_chat_id: 'active' }]; } },
      '../rds/schema': { subagentResumeSchemaAvailable: async () => true },
    });
    assert.deepEqual(await store[method](), ['active']);
    // Filtering only in the drainer would let 100 paused Chats starve all
    // later runnable Chats, even though their results remain recoverable.
    assert.match(query, /main_chat_id IN \(SELECT chat_id FROM weacon_task_chats\s+WHERE JSON_EXTRACT\(settings_json, '\$\.subagentInjectionPauseId'\) IS NULL\) LIMIT 100/);
  }
});

for (const provider of ['claude-code', 'codex', 'traex', 'pi']) {
  test(`${provider}: command endpoint persists pause even when Agent already has no active turn`, async () => {
    const h = fixture(provider);
    const context = async () => ({ chat: h.main, task: { task_id: 'task', agent_id: 'agent' } });
    const route = load('app/api/tasks/chat/[chatId]/command/route.ts', {
      'next/server': { NextResponse: { json: (body, init) => ({ body, status: init?.status ?? 200 }) } },
      'next/headers': { cookies: () => ({ get: () => ({ value: 'cookie' }) }) },
      '@/module/tasks/chat-request-identity': { chatRequestIdentity: (_request, browserIdentity) => browserIdentity(), chatRequestSource: () => 'web', chatRequestOrigin: () => undefined },
      '@/module/auth': { parseSession: () => ({ ssoId: 'owner' }) },
      '@/module/tasks/claude': { getInteractiveChatContext: context },
      '@/module/tasks/app-server': { chatSettings, getInteractiveAppServerContext: context },
      '@/module/tasks/providers': { providerAction },
      '@/module/tasks/subagent-injection-control': h.control,
      '@/module/tasks/chat-message-queue': { cancelInactiveRunningChatMessage: async () => true },
      '@/module/agents/registry': { dispatchAction: async (_id, action) => {
        assert.equal(action.payload.command, 'stop');
        assert.ok(h.settings.subagentInjectionPauseId);
        await h.injector.drainMainChat(h.main.chat_id);
        return { ok: true, status: 200, body: { ok: true, result: { interrupted: false } } };
      } },
    });
    const response = await route.POST({ json: async () => ({ command: 'stop' }) }, { params: { chatId: h.main.chat_id } });
    assert.equal(response.body.ok, true);
    assert.equal(response.body.reconciled, true);
    assert.deepEqual(h.events, []);
    assert.ok(h.settings.subagentInjectionPauseId);
  });
}
