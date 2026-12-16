import assert from 'node:assert/strict';
import test from 'node:test';
import { CodexAppServerManager } from '../dist/codex-app-server.js';
import { TraexAppServerManager } from '../dist/traex-app-server.js';
import { listActiveChatIds, streamCodexAppServerRun } from '../dist/actions/tasks.js';
import { listActiveTraexChatIds, streamRun as streamTraexRun } from '../dist/actions/traex-chat.js';

function forceManagerExit(Manager, label) {
	const manager = new Manager(`/tmp/weacon-${label}-exit-test`);
	const events = [];
	manager.subscribe((event) => events.push(event));
	manager.setThreadFullAccess('thread-exit', true);
	manager.child = {};
	manager.activeTurns.set('thread-exit', 'turn-exit');
	manager.pendingUserInputs.set('thread-exit:tool-exit', {
		requestId: 'thread-exit:tool-exit',
		threadId: 'thread-exit',
	});
	manager.handleExit(new Error(`${label} stream closed`));
	return events;
}

test('Codex and TraeX managers publish pending interaction state before clearing it on exit', () => {
	for (const [Manager, label] of [
		[CodexAppServerManager, 'Codex'],
		[TraexAppServerManager, 'TraeX'],
	]) {
		assert.deepEqual(forceManagerExit(Manager, label), [{
			method: 'app-server/exited',
			params: {
				threadId: 'thread-exit',
				pendingRequestIds: ['thread-exit:tool-exit'],
				error: `${label} stream closed`,
			},
		}]);
	}
});

function exitingManager(error) {
	let listener = () => {};
	return {
		subscribe(next) {
			listener = next;
			return () => { listener = () => {}; };
		},
		emitExit(threadId) {
			listener({
				method: 'app-server/exited',
				params: { threadId, pendingRequestIds: [`${threadId}:tool`], error },
			});
		},
		activeTurnId() { return undefined; },
		request() { return Promise.resolve({}); },
	};
}

test('Codex and TraeX stream loops settle and clear active chat state when app-server exits', async () => {
	const codex = exitingManager('Codex stream closed');
	await streamCodexAppServerRun({
		type: 'task-chat-send-codex', taskId: 'task-exit', chatId: 'chat-codex-exit',
		sessionId: 'thread-codex-exit', cwd: '/tmp', operation: 'turn', appServer: codex,
		startedPayload: {}, start: async () => codex.emitExit('thread-codex-exit'),
	});
	assert.equal(listActiveChatIds().includes('chat-codex-exit'), false);

	const traex = exitingManager('TraeX stream closed');
	await streamTraexRun({
		taskId: 'task-exit', chatId: 'chat-traex-exit', sessionId: 'thread-traex-exit',
		cwd: '/tmp', appServer: traex, text: 'hello',
		start: async () => traex.emitExit('thread-traex-exit'),
	});
	assert.equal(listActiveTraexChatIds().includes('chat-traex-exit'), false);
});
