import assert from 'node:assert/strict';
import test from 'node:test';
import { resolveComposerSubmitIntent, nativeSteeringMessageIds, steeringDeliveryResponse } from '../app/lib/composerSubmitIntent.mjs';

test('both direct shortcuts take priority in compact and expanded composers', () => {
  for (const expanded of [false, true]) {
    for (const modifier of ['metaKey', 'ctrlKey']) {
      assert.equal(resolveComposerSubmitIntent({ key: 'Enter', [modifier]: true }, expanded), 'steer');
      assert.equal(resolveComposerSubmitIntent({ key: 'Enter', [modifier]: true, shiftKey: true }, expanded), 'steer');
    }
  }
});
test('IME and key repeat cannot send or steer', () => {
  for (const modifier of ['metaKey', 'ctrlKey']) {
    assert.equal(resolveComposerSubmitIntent({ key: 'Enter', [modifier]: true, nativeEvent: { isComposing: true } }), 'compose');
    assert.equal(resolveComposerSubmitIntent({ key: 'Enter', [modifier]: true, keyCode: 229 }), 'compose');
    assert.equal(resolveComposerSubmitIntent({ key: 'Enter', [modifier]: true, repeat: true }), 'ignore');
  }
});
test('plain Enter queues in compact mode and inserts newlines in expanded mode', () => {
  assert.equal(resolveComposerSubmitIntent({ key: 'Enter' }), 'send');
  assert.equal(resolveComposerSubmitIntent({ key: 'Enter' }, true), 'newline');
  assert.equal(resolveComposerSubmitIntent({ key: 'Enter', shiftKey: true }), 'newline');
  assert.equal(resolveComposerSubmitIntent({ key: 'Tab' }), 'none');
});
test('native reconciliation uses exact user identities, not text, assistants, or turn IDs', () => {
  const ids = nativeSteeringMessageIds([
    { stage: 'message-accepted', payload: { messageId: 'unconfirmed' } },
    { stage: 'started', actionId: 'turn', payload: { text: 'same text', messageId: 'not-native' } },
    { stage: 'started', payload: { native: true, nativeMessageId: 'history-native', messageId: 'history-logical' } },
    { stage: 'progress', payload: { events: [{ type: 'user', uuid: 'claude-id' }, { type: 'assistant', id: 'not-user' }] } },
    { stage: 'progress', payload: { event: { params: { item: { type: 'userMessage', id: 'native-id', clientUserMessageId: 'logical-id' } } } } },
  ]);
  assert.deepEqual([...ids].sort(), ['claude-id', 'history-logical', 'history-native', 'logical-id', 'native-id']);
});

test('native user clientId confirms delivery while assistant aliases and empty IDs do not', () => {
  const ids = nativeSteeringMessageIds([
    { stage: 'progress', payload: { event: { params: { item: { type: 'userMessage', id: 'native-a', clientId: 'delivery-a' } } } } },
    { stage: 'progress', payload: { event: { item: { type: 'user_message', clientId: 'delivery-b' } } } },
    { stage: 'progress', payload: { events: [
      { params: { item: { type: 'agentMessage', id: 'assistant', clientId: 'not-user' } } },
      { params: { item: { type: 'userMessage', id: '', clientId: null } } },
    ] } },
  ]);
  assert.deepEqual([...ids].sort(), ['delivery-a', 'delivery-b', 'native-a']);
});

test('explicit server rejection settles even on HTTP conflict while timeouts never authorize resends', () => {
  assert.equal(steeringDeliveryResponse({ delivery: 'rejected' }, 409, true).delivery, 'rejected');
  for (const status of [400, 401, 403, 404, 409, 422]) {
    assert.equal(steeringDeliveryResponse({ error: 'validation' }, status).delivery, 'rejected');
  }
  for (const status of [200, 408, 500, 502, 504]) {
    assert.equal(steeringDeliveryResponse({}, status).delivery, 'unknown');
  }
  assert.equal(steeringDeliveryResponse({}, 404, true).delivery, 'unknown');
  assert.equal(steeringDeliveryResponse({ delivery: 'accepted' }, 202).delivery, 'accepted');
});
