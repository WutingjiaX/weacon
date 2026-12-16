import assert from 'node:assert/strict';
import test from 'node:test';

import {
	compactionStatus,
	terminalChatActionStatuses,
} from '../app/chat-compaction-state.ts';

test('a terminal chat callback settles a compaction missing item/completed', () => {
	const terminalActions = terminalChatActionStatuses([
		{ actionId: 'turn-1', stage: 'progress' },
		{ actionId: 'turn-1', stage: 'chat-done' },
	]);

	assert.equal(compactionStatus('item.started', 'turn-1', terminalActions), 'success');
});

test('an active turn keeps its started compaction running', () => {
	const terminalActions = terminalChatActionStatuses([
		{ actionId: 'turn-1', stage: 'progress' },
	]);

	assert.equal(compactionStatus('item.started', 'turn-1', terminalActions), 'running');
	assert.equal(compactionStatus('item.completed', 'turn-1', terminalActions), 'success');
});

test('a different turn terminal callback does not settle the active compaction', () => {
	const terminalActions = terminalChatActionStatuses([
		{ actionId: 'turn-2', stage: 'chat-failed' },
	]);

	assert.equal(compactionStatus('item.started', 'turn-1', terminalActions), 'running');
});

test('a failed turn stops its own compaction without marking it successful', () => {
	const terminalActions = terminalChatActionStatuses([
		{ actionId: 'turn-1', stage: 'chat-failed' },
	]);

	assert.equal(compactionStatus('item.started', 'turn-1', terminalActions), 'error');
});

test('native compaction failure and cancellation stay errors live and after refresh', () => {
	for (const status of ['failed', 'error', 'interrupted', 'cancelled', 'canceled']) {
		for (const terminal of [undefined, 'chat-done', 'chat-failed']) {
			const actions = terminalChatActionStatuses(terminal ? [{ actionId: 'turn', stage: terminal }] : []);
			assert.equal(compactionStatus('item.completed', 'turn', actions, status), 'error');
			// Replayed native rows have a different action id and no completion callback.
			assert.equal(compactionStatus('item.completed', 'native-dsh:session', actions, status), 'error');
		}
	}
	assert.equal(compactionStatus('item.completed', 'turn', new Map(), 'completed'), 'success');
	assert.equal(compactionStatus('item.started', 'turn', new Map(), 'completed'), 'running');
});
