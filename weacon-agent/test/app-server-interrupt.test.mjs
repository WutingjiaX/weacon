import assert from 'node:assert/strict';
import test from 'node:test';
import { interruptAppServerTurnBestEffort } from '../dist/app-server-interrupt.js';

test('pending app-server stops preserve the existing interrupt request on success', async () => {
	const calls = [];
	const interrupted = await interruptAppServerTurnBestEffort({
		async request(method, params) {
			calls.push({ method, params });
		},
	}, 'thread-1', 'turn-1', 'Codex');

	assert.equal(interrupted, true);
	assert.deepEqual(calls, [{
		method: 'turn/interrupt',
		params: { threadId: 'thread-1', turnId: 'turn-1' },
	}]);
});

test('pending app-server stop failures settle without an unhandled rejection', async (t) => {
	const warnings = [];
	const originalWarn = console.warn;
	console.warn = (...args) => warnings.push(args);
	t.after(() => { console.warn = originalWarn; });

	for (const provider of ['Codex', 'TraeX']) {
		const interrupted = await interruptAppServerTurnBestEffort({
			async request() {
				throw new Error(`${provider} app-server exited`);
			},
		}, 'thread-1', 'turn-1', provider);
		assert.equal(interrupted, false);
	}

	assert.deepEqual(warnings, [
		['[weacon-agent] Codex pending turn interrupt failed:', 'Codex app-server exited'],
		['[weacon-agent] TraeX pending turn interrupt failed:', 'TraeX app-server exited'],
	]);
});
