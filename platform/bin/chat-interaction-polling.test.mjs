import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import test from 'node:test';
import * as chatMentions from '../app/lib/chatMentions.mjs';
import * as submitHelpers from '../app/lib/composerSubmitIntent.mjs';
import { flush, gate, hookFixture } from './polling-fixture.mjs';

function fixture(fetch) {
  const f = hookFixture({ fetch, crypto });
  Object.assign(f.window, {
    localStorage: { length: 0, getItem: () => null, setItem() {}, removeItem() {} },
    addEventListener() {}, removeEventListener() {},
  });
  const { useChatInteraction } = f.load('app/components/useChatInteraction.ts');
  const { useChatSteering } = f.load('app/components/useChatSteering.ts', {
    '../lib/chatMentions.mjs': chatMentions, '../lib/composerSubmitIntent.mjs': submitHelpers,
  });
  const state = { chatId: 'a', running: true, enabled: true };
  const render = () => f.render(() => {
    const interaction = useChatInteraction(state.chatId, state.enabled);
    const steering = useChatSteering({
      chatId: state.chatId, running: state.running, blocked: false, draft: { text: '', resources: [], mentions: [] },
      events: [], queueLength: 0, clearDraft() {}, normalSend: async () => {}, refreshQueue: async () => {}, notify() {},
      interactionSnapshot: interaction.snapshot, refreshInteraction: interaction.refresh,
    });
    return { interaction, steering };
  });
  return { ...f, state, render };
}
const response = (snapshot) => ({ ok: true, json: async () => snapshot });

test('question recovery and steering share one 3s poll while imperative probes join the in-flight request', async () => {
  const calls = []; let slow;
  const snapshot = { ok: true, active: true, pending: { requestId: 'question' },
    steering: { supported: true, canSteer: true, runId: 'run' } };
  const f = fixture(async (url) => { calls.push(url); if (slow) await slow.promise; return response(snapshot); });
  f.render(); await flush();
  let result = f.render(); result = f.render();
  assert.equal(result.interaction.snapshot.pending.requestId, 'question');
  assert.equal(result.steering.capability.runId, 'run');
  assert.equal(calls.length, 1);
  assert.ok([...f.timers.values()].every((timer) => timer.interval === 3_000));
  await f.tick(); assert.equal(calls.length, 2);
  slow = gate();
  const first = result.interaction.refresh(), second = result.interaction.refresh();
  await f.tick();
  assert.equal(calls.length, 3);
  slow.resolve(); await Promise.all([first, second]);
  f.unmount();
});

test('late responses cannot cross chats or restore a question from a stopped turn', async () => {
  const old = gate(), calls = [];
  const f = fixture(async (url) => {
    calls.push(url);
    if (url.includes('/a/')) await old.promise;
    return response({ ok: true, active: true, pending: { requestId: url.includes('/a/') ? 'old-question' : 'new-question' } });
  });
  f.render(); await flush();
  f.state.chatId = 'b'; f.render(); await flush();
  assert.equal(f.render().interaction.snapshot.pending.requestId, 'new-question');
  old.resolve(); await flush();
  assert.equal(f.render().interaction.snapshot.pending.requestId, 'new-question');
  f.state.enabled = false; f.state.running = false;
  assert.equal(f.render().interaction.snapshot, null);
  f.state.enabled = true; f.state.running = true;
  assert.equal(f.render().interaction.snapshot, null, 'a new turn must wait for its own response');
  await flush();
  assert.equal(f.render().interaction.snapshot.pending.requestId, 'new-question');
  f.unmount(); assert.equal(f.timers.size, 0);
  assert.equal(calls.length, 3);
});

test('a transient interaction error retries on the next shared poll without starting a steering timer', async () => {
  let calls = 0;
  const f = fixture(async () => {
    if (++calls === 1) throw new Error('offline');
    return response({ ok: true, steering: { supported: true, canSteer: true, runId: 'recovered' } });
  });
  f.render(); await flush();
  assert.equal(f.render().interaction.snapshot, null);
  await f.tick(); f.render();
  assert.equal(f.render().steering.capability.runId, 'recovered');
  assert.equal(calls, 2);
  f.unmount();
});

test('stopping during the next poll invalidates the last completed snapshot before restarting the same chat', async () => {
  const slow = gate(); let calls = 0;
  const f = fixture(async () => {
    if (++calls === 2) await slow.promise;
    return response({ ok: true, active: true, pending: { requestId: 'last-turn' } });
  });
  f.render(); await flush();
  assert.equal(f.render().interaction.snapshot.pending.requestId, 'last-turn');
  await f.tick();
  f.state.enabled = false; f.render();
  f.state.enabled = true;
  assert.equal(f.render().interaction.snapshot, null);
  slow.resolve(); await flush();
  f.unmount();
});
