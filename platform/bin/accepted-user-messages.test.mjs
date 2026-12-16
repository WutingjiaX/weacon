import assert from 'node:assert/strict';
import test from 'node:test';
import { acceptUserMessage, reconcileAcceptedUserMessages } from '../app/lib/acceptedUserMessages.mjs';

const receipt = { messageId: 'message-a', nativeMessageId: 'native-a', delivery: 'accepted', text: '补充',
	resources: [{ resourceId: 'image-a', kind: 'image' }], mentions: [], acceptedAt: '2026-10-15T06:00:01.000Z' };

test('HTTP, callback replay and late native mapping share one accepted event', () => {
	const first = acceptUserMessage([], receipt, 4);
	assert.equal(acceptUserMessage(first, receipt, 5), first);
	const callback = { ...first[0], actionId: 'run-a', callbackId: 10, payload: { ...first[0].payload, seq: 7, sessionId: 'thread-a' } };
	const next = acceptUserMessage([callback], { ...receipt, nativeMessageId: 'mapped-a' }, 8);
	assert.equal(next.length, 1);
	assert.equal(next[0].payload.nativeMessageId, 'mapped-a');
	assert.equal(next[0].payload.seq, 7);
	assert.equal(next[0].actionId, 'run-a');
	assert.equal(next[0].createdAt, receipt.acceptedAt);
	assert.equal(next[0].receivedOrder, 4);
});

test('uncertain or rejected deliveries cannot create success bubbles', () => {
	for (const delivery of ['pending', 'unknown', 'rejected']) assert.deepEqual(acceptUserMessage([], { ...receipt, delivery }, 0), []);
});

test('accepted bubble stays before subsequent assistant replies until native history arrives', () => {
	const events = acceptUserMessage([], receipt, 1);
	const assistant = { key: 'reply', kind: 'assistant', text: '继续处理', occurredAt: '2026-10-15T06:00:02.000Z' };
	const messages = reconcileAcceptedUserMessages([assistant], events);
	assert.deepEqual(messages.map((message) => message.kind), ['user', 'assistant']);
	assert.deepEqual(messages[0].resources, receipt.resources);
});

test('identical accepted prompts and their native snapshots are paired one-to-one', () => {
	const second = { ...receipt, messageId: 'message-b', nativeMessageId: 'native-b' };
	const events = acceptUserMessage(acceptUserMessage([], receipt, 1), second, 2);
	const native = ['native-a', 'native-b'].map((id) => ({ key: id, kind: 'user', text: '补充', native: true, nativeMessageIds: [id] }));
	const messages = reconcileAcceptedUserMessages(native, events);
	assert.equal(messages.length, 2);
	assert.equal(new Set(messages.map((message) => message.key)).size, 2);
});

test('known conflicting native IDs and other threads cannot consume an accepted fallback', () => {
	const events = acceptUserMessage([], receipt, 1);
	const native = { key: 'another', kind: 'user', text: '补充', native: true,
		nativeMessageIds: ['another-id'], occurredAt: receipt.acceptedAt };
	assert.equal(reconcileAcceptedUserMessages([native], events).length, 2);
	events[0].payload.sessionId = 'thread-a';
	native.threadId = 'thread-b';
	native.nativeMessageIds = ['native-a'];
	assert.equal(reconcileAcceptedUserMessages([native], events).length, 2);
});

test('image-only native history pairs by public resources when legacy snapshots lack message IDs', () => {
	const events = acceptUserMessage([], { ...receipt, text: '' }, 1);
	const history = { key: 'image-history', kind: 'user', text: '', native: true,
		resources: receipt.resources, occurredAt: receipt.acceptedAt };
	const messages = reconcileAcceptedUserMessages([history], events);
	assert.equal(messages.length, 1);
	assert.deepEqual(messages[0].resources, receipt.resources);
});

test('equal legacy prompt text cannot merge messages with different public attachments', () => {
	const events = acceptUserMessage([], receipt, 1);
	const unrelated = { key: 'other-image', kind: 'user', text: receipt.text, native: true,
		resources: [{ resourceId: 'image-b', kind: 'image' }], occurredAt: receipt.acceptedAt };
	assert.equal(reconcileAcceptedUserMessages([unrelated], events).length, 2);
	const correct = { ...unrelated, key: 'correct-image', resources: receipt.resources };
	const messages = reconcileAcceptedUserMessages([unrelated, correct], events);
	assert.equal(messages.length, 2);
	assert.deepEqual(messages[0].resources, unrelated.resources);
	assert.deepEqual(messages[1].resources, receipt.resources);
});

test('an unidentified legacy empty snapshot cannot clear receipt attachments through text pairing', () => {
	const events = acceptUserMessage([], receipt, 1);
	const history = { key: 'legacy', kind: 'user', text: receipt.text, native: true,
		nativeResourceSnapshot: true, resources: [], occurredAt: receipt.acceptedAt };
	const [message] = reconcileAcceptedUserMessages([history], events);
	assert.deepEqual(message.resources, receipt.resources);
	assert.equal(message.nativeResourceSnapshot, false);
});
