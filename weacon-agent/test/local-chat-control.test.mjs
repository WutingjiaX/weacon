import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { createHash, randomUUID } from 'node:crypto';
import { WebSocketServer } from 'ws';
import { atomicJson, configureHome, fingerprint, homeRegistrations, localChatsRoot, readJson, saveLocator } from '../dist/local-chats/store.js';
import { localChatAction } from '../dist/local-chats/actions.js';
import { readActionHistory } from '../dist/logger.js';
import { publishLocalControl } from '../dist/local-control.js';
import { startLocalPromptRelay } from '../dist/local-chats/prompt-relay.js';
import { LocalControlRejected } from '../dist/local-chats/native-errors.js';

test('local control attaches only to the registered native daemon and durably deduplicates messages', async (t) => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'weacon-native-control-'));
	const previousHome = process.env.HOME;
	process.env.HOME = root;
	try {
		for (const provider of ['codex', 'traex']) await t.test(provider, async (t) => {
			const providerHome = path.join(root, `${provider} home`);
			const nativeRoot = path.join(providerHome, ...(provider === 'traex' ? ['cli'] : []));
			const sessionId = randomUUID();
			const storage = path.join(nativeRoot, 'sessions');
			fs.mkdirSync(storage, { recursive: true });
			const nativeFile = path.join(storage, `rollout-${sessionId}.jsonl`);
			fs.writeFileSync(nativeFile, `${JSON.stringify({ type: 'session_meta', payload: { id: sessionId, source: 'cli', cwd: root } })}\n`);
			configureHome(provider, providerHome, true);
			const stat = fs.statSync(nativeFile);
			const locator = { ...homeRegistrations().find((row) => row.provider === provider), locatorId: (provider === 'codex' ? 'a' : 'b').repeat(64),
				sessionId, nativeFile, nativeInode: stat.ino, nativeDevice: stat.dev, cwd: root, realCwd: root, sequence: 1,
				taskId: `task_${provider}`, chatId: `chat_${provider}` };
			saveLocator(locator);
			const payload = { taskId: locator.taskId, chatId: locator.chatId, sessionId };
			const action = `task-chat-send-${provider}`;
			const call = (operation, extra = {}, actionId) => localChatAction(action, { ...payload, operation, ...extra }, actionId);
			const absent = await call('local-control');
			assert.equal(absent.result.supported, false);
			assert.match(absent.result.reason, /共享服务未运行/);
			const socketDir = path.join(nativeRoot, 'app-server-control');
			fs.mkdirSync(socketDir);
			const server = http.createServer();
			const wss = new WebSocketServer({ server });
			const calls = [];
			let loaded = true;
			let status = { type: 'idle' };
			let turnId = 'native-turn-1';
			let drop = false;
			let reject = false;
			let mismatchedPath = false;
			let revoke = false;
			let raceAfterRead = false;
			let queueSupported = true;
			let pagination = false;
			let fault;
			wss.on('connection', (socket) => socket.on('message', (raw) => {
				const request = JSON.parse(raw);
				if (request.id === undefined) return;
				calls.push(request);
				if (request.method === fault?.method) {
					if (fault.drop) socket.terminate();
					else if (fault.raw) socket.send(fault.raw);
					else if (!fault.stall) socket.send(JSON.stringify({ id: request.id, ...fault.response }));
					return;
				}
				let result;
				if (request.method === 'initialize') result = {};
				else if (request.method === 'thread/loaded/list') result = pagination && !request.params.cursor
					? { data: ['another-session'], nextCursor: 'second-page' } : { data: loaded ? [sessionId] : [], nextCursor: null };
				else if (request.method === 'thread/read') {
					if (revoke) { revoke = false; configureHome(provider, providerHome, false); }
					result = { thread: { id: sessionId, path: mismatchedPath ? root : nativeFile, status, updatedAt: 1,
						turns: request.params.includeTurns ? [{ id: turnId, status: 'inProgress' }] : [] } };
				} else if (request.method === 'thread/turns/list') result = { data: [{ id: turnId, status: 'inProgress' }] };
				else if (request.method === 'thread/queue/list') {
					if (!queueSupported) { socket.send(JSON.stringify({ id: request.id, error: { code: -32601, message: 'unsupported' } })); return; }
					result = { data: [], nextCursor: null };
				} else if (['thread/queue/add', 'turn/steer'].includes(request.method)) {
					if (drop) { drop = false; socket.terminate(); return; }
					if (reject) { reject = false; socket.send(JSON.stringify({ id: request.id, error: { code: -32600, message: 'busy' } })); return; }
					// A server request can reuse a numeric id. It is never an RPC response.
					socket.send(JSON.stringify({ id: request.id, method: 'item/commandExecution/requestApproval', params: {} }));
					result = request.method === 'turn/steer' ? { turnId } : { queuedSubmission: {
						id: `queued-${request.params.clientUserMessageId}`, clientUserMessageId: request.params.clientUserMessageId,
					} };
				} else throw new Error(`unexpected native method: ${request.method}`);
				socket.send(JSON.stringify({ id: request.id, result }));
				if (raceAfterRead && request.method === 'thread/queue/list') {
					raceAfterRead = false;
					status = { type: 'active', activeFlags: [] }; turnId = 'concurrent-terminal-turn';
				}
			}));
			const socketTarget = path.join(root, `${provider}.sock`);
			await new Promise((resolve) => server.listen(socketTarget, resolve));
			fs.symlinkSync(socketTarget, path.join(socketDir, 'app-server-control.sock'));
			const writes = () => calls.filter((request) => request.method === 'thread/queue/add' || request.method.startsWith('turn/'));
			try {
				await t.test('idle send and retry keep the original runtime and do not change configuration', async () => {
					const state = (await call('local-control')).result;
					assert.equal(state.canSend, true);
					const input = { messageId: randomUUID(), text: 'platform message', expectedRunId: state.runId, intent: 'send' };
					const concurrent = await Promise.all([call('local-send', input), call('local-send', input)]);
					assert.ok(concurrent.every((value) => ['accepted', 'pending'].includes(value.result.delivery.status)));
					assert.equal((await call('local-send', input)).result.delivery.status, 'accepted');
					assert.equal(writes().length, 1);
					assert.equal(writes()[0].method, 'thread/queue/add');
					assert.deepEqual(writes()[0].params, { threadId: sessionId, input: [{ type: 'text', text: input.text }],
						clientUserMessageId: input.messageId });
					assert.equal((await call('local-send', { ...input, text: 'different' })).ok, false);
					assert.equal((await call('local-receipt', { messageId: input.messageId })).result.delivery.status, 'accepted');
				});
				await t.test('steer uses the active turn precondition and rejects a changed turn', async () => {
					status = { type: 'active', activeFlags: [] };
					const state = (await call('local-control')).result;
					assert.equal(state.canSteer, true);
					const input = { messageId: randomUUID(), text: 'insert', intent: 'steer', expectedRunId: state.runId };
					assert.equal((await call('local-send', input)).ok, true);
					assert.equal(writes().at(-1).params.expectedTurnId, turnId);
					turnId = 'native-turn-2';
					assert.equal((await call('local-send', { ...input, messageId: randomUUID() })).result.delivery.status, 'rejected');
					assert.equal(writes().length, 2);
				});
				await t.test('active normal sends enter the native queue and never steer', async () => {
					const state = (await call('local-control')).result;
					assert.equal(state.active, true);
					assert.equal(state.canSend, true);
					const result = await call('local-send', { messageId: randomUUID(), text: 'next prompt', intent: 'send', expectedRunId: state.runId });
					assert.equal(result.result.delivery.status, 'accepted');
					assert.equal(result.result.delivery.queued, true);
					assert.equal(writes().at(-1).method, 'thread/queue/add');
				});
				await t.test('transport ambiguity remains unknown and the same message never replays', async () => {
					const state = (await call('local-control')).result;
					const input = { messageId: randomUUID(), text: 'uncertain', intent: 'steer', expectedRunId: state.runId };
					drop = true;
					assert.equal((await call('local-send', input)).result.delivery.status, 'unknown');
					assert.equal((await call('local-send', input)).result.delivery.status, 'unknown');
					assert.equal((await call('local-receipt', { messageId: input.messageId })).result.delivery.status, 'unknown');
					assert.equal(writes().length, 4);
				});
				await t.test('native rejections are distinct from transport ambiguity', async () => {
					const state = (await call('local-control')).result;
					reject = true;
					const result = await call('local-send', { messageId: randomUUID(), text: 'reject', intent: 'steer', expectedRunId: state.runId });
					assert.equal(result.result.delivery.status, 'rejected');
				});
				await t.test('a terminal turn starting after the idle check cannot turn normal sending into steering', async () => {
					status = { type: 'idle' };
					const state = (await call('local-control')).result;
					const before = writes().length;
					raceAfterRead = true;
					const input = { messageId: randomUUID(), text: 'wait for a separate turn', intent: 'send', expectedRunId: state.runId };
					const result = await call('local-send', input);
					assert.equal(status.type, 'active');
					assert.equal(result.result.delivery.status, 'accepted');
					assert.equal(result.result.delivery.queued, true);
					assert.equal(result.result.delivery.nativeQueueId, `queued-${input.messageId}`);
					assert.equal(result.result.delivery.nativeTurnId, undefined);
					assert.equal(writes().length, before + 1);
					assert.equal(writes().at(-1).method, 'thread/queue/add');
					assert.ok(!calls.some((request) => request.method === 'turn/start'));
				});
				await t.test('older queue-less runtimes keep safe sending disabled', async () => {
					status = { type: 'idle' }; queueSupported = false;
					const state = (await call('local-control')).result;
					assert.equal(state.canSend, false);
					const before = writes().length;
					const result = await call('local-send', { messageId: randomUUID(), text: 'no fallback', intent: 'send', expectedRunId: state.runId });
					assert.equal(result.result.delivery.status, 'rejected');
					assert.equal(writes().length, before);
					queueSupported = true;
				});
				await t.test('loaded threads after the first page can continue through the same daemon', async () => {
					pagination = true;
					try {
						const state = (await call('local-control')).result;
						assert.equal(state.canSend, true);
						const result = await call('local-send', { messageId: randomUUID(), text: 'page two', intent: 'send', expectedRunId: state.runId });
						assert.equal(result.result.delivery.status, 'accepted');
						assert.ok(calls.some((request) => request.method === 'thread/loaded/list' && request.params.cursor === 'second-page'));
					} finally { pagination = false; }
				});
				await t.test('capability failures retain safe stages and RPC codes without leaking native errors', async () => {
					const secret = 'secret-prompt-and-token';
					const scenarios = [
						{ method: 'initialize', response: { error: { code: -32601, message: secret } }, stage: 'initialize', kind: 'protocol', code: -32601 },
						{ method: 'thread/read', response: { error: { code: -32602, message: secret } }, stage: 'thread', kind: 'protocol', code: -32602 },
						{ method: 'thread/read', response: { error: { code: -32603, message: secret } }, stage: 'thread', kind: 'service', code: -32603 },
						{ method: 'initialize', response: { result: null }, stage: 'initialize', kind: 'protocol' },
						{ method: 'thread/loaded/list', response: { result: { data: [] } }, stage: 'loaded', kind: 'not-loaded' },
						{ method: 'thread/loaded/list', response: { result: { data: [], nextCursor: 'loop' } }, stage: 'loaded', kind: 'protocol' },
						{ method: 'thread/loaded/list', response: { result: { data: {} } }, stage: 'loaded', kind: 'protocol' },
						{ method: 'thread/read', response: { result: {} }, stage: 'thread', kind: 'protocol' },
						{ method: 'thread/read', response: { result: { thread: { id: sessionId, path: '/missing/native/file' } } }, stage: 'thread', kind: 'identity' },
						{ method: 'thread/queue/list', response: { result: null }, stage: 'queue', kind: 'protocol' },
						{ method: 'thread/queue/list', raw: secret, stage: 'queue', kind: 'protocol' },
						{ method: 'thread/read', drop: true, stage: 'thread', kind: 'disconnected' },
						{ method: 'thread/queue/list', stall: true, stage: 'queue', kind: 'timeout' },
					];
					try {
						for (const scenario of scenarios) {
							fault = scenario;
							const actionId = randomUUID();
							const value = await call('local-control', {}, actionId);
							assert.equal(value.result.supported, false, JSON.stringify(scenario));
							assert.equal(value.result.canSend, false);
							assert.equal(value.result.canSteer, false);
							const history = await readActionHistory(actionId);
							const diagnostic = history.find((row) => row.payload?.stage === scenario.stage)?.payload;
							assert.equal(diagnostic?.kind, scenario.kind, JSON.stringify(history));
							assert.equal(diagnostic?.method, scenario.method);
							assert.equal(diagnostic?.code, scenario.code);
							assert.equal(JSON.stringify([value, history]).includes(secret), false);
						}
					} finally { fault = undefined; }
				});
				await t.test('preflight failures keep their diagnosis and never reach native sending', async () => {
					const before = writes().length;
					fault = { method: 'initialize', response: { error: { code: -32601, message: 'not supported' } } };
					try {
						const value = await call('local-send', { messageId: randomUUID(), text: 'blocked before I/O', intent: 'send', expectedRunId: 'previous-run' });
						assert.equal(value.result.delivery.status, 'rejected');
						assert.match(value.result.delivery.reason, /协议暂不兼容/);
						assert.equal(writes().length, before);
					} finally { fault = undefined; }
				});
				await t.test('socket owner and directory checks stay enforced', async () => {
					fs.chmodSync(root, 0o777);
					try { assert.match((await call('local-control')).result.reason, /身份校验失败/); }
					finally { fs.chmodSync(root, 0o700); }
				});
				await t.test('no resume, approvals, mismatched source, commands or managed fallback', async () => {
					const before = writes().length;
					status = { type: 'active', activeFlags: ['waitingOnApproval'] };
					assert.equal((await call('local-control')).result.canSteer, false);
					status = { type: 'idle' };
					loaded = false;
					assert.equal((await call('local-control')).result.supported, false);
					loaded = true; mismatchedPath = true;
					assert.equal((await call('local-control')).result.supported, false);
					mismatchedPath = false;
					assert.equal((await call('local-send', { messageId: randomUUID(), text: '/compact', expectedRunId: 'fake', intent: 'send' })).ok, false);
					assert.equal((await call('turn', { text: 'old path' })).ok, false);
					assert.equal((await localChatAction(action, { ...payload, chatId: 'managed-chat', operation: 'local-send' })).ok, false);
					assert.equal(writes().length, before);
					assert.ok(!calls.some((request) => request.method === 'thread/resume' || request.method.startsWith('config/')));
				});
				await t.test('revocation during preflight is checked again before provider I/O', async () => {
					const state = (await call('local-control')).result;
					const before = writes().length;
					revoke = true;
					const result = await call('local-send', { messageId: randomUUID(), text: 'revoked', intent: 'send', expectedRunId: state.runId });
					assert.equal(result.result.delivery.status, 'rejected');
					assert.equal(writes().length, before);
					assert.equal((await call('local-control')).ok, false);
				});
				assert.equal(fs.existsSync(path.join(root, '.weacon', 'tasks')), false);
				assert.equal(locator.bindingFingerprint, fingerprint());
			} finally { for (const socket of wss.clients) socket.terminate(); await new Promise((resolve) => server.close(resolve)); wss.close(); }
		});
	} finally {
		if (previousHome === undefined) delete process.env.HOME; else process.env.HOME = previousHome;
		fs.rmSync(root, { recursive: true, force: true });
	}
});

test('an explicit launcher accepts a plain prompt once and fences concurrent turns and revoked binding', async () => {
	const previousHome = process.env.HOME;
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'weacon-prompt-relay-test-'));
	process.env.HOME = root;
	const provider = 'antigravity';
	const providerHome = path.join(root, 'antigravity');
	const sessionId = randomUUID();
	const nativeFile = path.join(providerHome, 'brain', sessionId, '.system_generated', 'logs', 'transcript.jsonl');
	fs.mkdirSync(path.dirname(nativeFile), { recursive: true });
	fs.writeFileSync(nativeFile, '{}\n');
	const stat = fs.statSync(nativeFile);
	configureHome(provider, providerHome, true);
	const registration = homeRegistrations()[0];
	const locator = { ...registration, locatorId: 'a'.repeat(64), chatId: 'chat', taskId: 'task', sessionId, cwd: root,
		realCwd: root, sequence: 1, nativeFile, nativeDevice: stat.dev, nativeInode: stat.ino };
	saveLocator(locator);
	publishLocalControl(59999, undefined, registration.bindingFingerprint);
	const identity = { provider, sessionId, providerHomeKey: registration.providerHomeKey, bindingFingerprint: registration.bindingFingerprint };
	const call = (operation, extra = {}) => localChatAction('task-chat-send-antigravity', {
		chatId: locator.chatId, taskId: locator.taskId, sessionId, operation, ...extra,
	});
	const messages = [];
	const sent = Promise.withResolvers();
	const endTurn = Promise.withResolvers();
	const preflightAborted = Promise.withResolvers();
	const lateAcceptance = Promise.withResolvers();
	const nativeAccepted = Promise.withResolvers();
	let relay;
	try {
		assert.equal((await call('local-control')).result.supported, false);
		relay = await startLocalPromptRelay(identity, async (text, accept, authorize, admissionSignal) => {
			if (text === 'rejected input') throw new Error('input rejected by launcher');
			if (text === 'slow preflight') {
				await new Promise(resolve => admissionSignal.addEventListener('abort', resolve, { once: true }));
				try { authorize(); preflightAborted.resolve(false); }
				catch { preflightAborted.resolve(true); }
				return;
			}
			authorize();
			if (text === 'uncertain input') throw new Error('native transport failed');
			if (text === 'native rejection') throw new LocalControlRejected('provider rejected request before admission');
			if (text === 'late acceptance') {
				await lateAcceptance.promise;
				accept();
				nativeAccepted.resolve();
				return;
			}
			accept();
			messages.push(text);
			sent.resolve();
			await endTurn.promise;
		});
		const relayId = createHash('sha256').update(JSON.stringify([identity.bindingFingerprint, provider, identity.providerHomeKey, sessionId])).digest('hex');
		const leases = path.join(localChatsRoot(), 'prompt-relays', relayId);
		const manifest = path.join(leases, fs.readdirSync(leases).find(name => name.endsWith('.json')));
		const lease = readJson(manifest);
		const { protocolVersion, ...oldLease } = lease;
		assert.equal(protocolVersion, 2);
		atomicJson(manifest, oldLease);
		assert.equal((await call('local-control')).result.supported, false, 'legacy launchers must reopen to authorize and settle correctly');
		atomicJson(manifest, lease);
		const ambiguousLauncher = await startLocalPromptRelay(identity, async () => assert.fail('ambiguous launcher received a message'));
		try { assert.equal((await call('local-control')).result.supported, false); }
		finally { await ambiguousLauncher.close(); }
		const before = (await call('local-control')).result;
		assert.equal(before.canSend, true);
		assert.equal(before.canSteer, false);
		const rejected = await call('local-send', { text: 'rejected input', messageId: randomUUID(), expectedRunId: before.runId, intent: 'send' });
		assert.equal(rejected.result.delivery.status, 'rejected');
		const uncertainState = (await call('local-control')).result;
		const uncertain = { text: 'uncertain input', messageId: randomUUID(), expectedRunId: uncertainState.runId, intent: 'send' };
		assert.equal((await call('local-send', uncertain)).result.delivery.status, 'unknown');
		assert.equal((await call('local-receipt', { messageId: uncertain.messageId })).result.delivery.status, 'unknown');
		const next = async text => ({ text, messageId: randomUUID(), intent: 'send', expectedRunId: (await call('local-control')).result.runId });
		const nativeRejected = await next('native rejection');
		assert.equal((await call('local-send', nativeRejected)).result.delivery.status, 'rejected');
		const slow = await next('slow preflight');
		const timedOut = (await call('local-send', slow)).result.delivery;
		assert.equal(timedOut.status, 'rejected');
		assert.match(timedOut.reason, /权限检查超时/);
		assert.equal(await preflightAborted.promise, true);
		assert.equal((await call('local-receipt', { messageId: slow.messageId })).result.delivery.status, 'rejected');
		const delayed = await next('late acceptance');
		assert.equal((await call('local-send', delayed)).result.delivery.status, 'unknown');
		lateAcceptance.resolve();
		await nativeAccepted.promise;
		assert.equal((await call('local-receipt', { messageId: delayed.messageId })).result.delivery.status, 'accepted');
		assert.equal((await call('local-send', delayed)).result.delivery.status, 'accepted');
		const idle = (await call('local-control')).result;
		const submission = { text: 'next native round', messageId: randomUUID(), expectedRunId: idle.runId, intent: 'send' };
		assert.equal((await call('local-send', submission)).result.delivery.status, 'accepted');
		await sent.promise;
		assert.equal((await call('local-send', submission)).result.delivery.status, 'accepted');
		assert.equal((await call('local-receipt', { messageId: submission.messageId })).result.delivery.status, 'accepted');
		const busy = (await call('local-control')).result;
		assert.equal(busy.active, true);
		assert.equal(busy.canSend, false);
		assert.equal((await call('local-send', { ...submission, messageId: randomUUID(), expectedRunId: busy.runId })).result.delivery.status, 'rejected');
		assert.equal((await call('local-send', { ...submission, messageId: randomUUID(), expectedRunId: busy.runId, intent: 'steer' })).result.delivery.status, 'rejected');
		endTurn.resolve();
		configureHome(provider, providerHome, false);
		assert.equal((await call('local-control')).ok, false);
		assert.deepEqual(messages, ['next native round']);
	} finally {
		endTurn.resolve();
		lateAcceptance.resolve();
		await relay?.close();
		if (previousHome === undefined) delete process.env.HOME; else process.env.HOME = previousHome;
		fs.rmSync(root, { recursive: true, force: true });
	}
});
