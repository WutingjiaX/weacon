import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { configureHome, homeRegistrations, saveLocator } from '../dist/local-chats/store.js';
import { localChatAction } from '../dist/local-chats/actions.js';
import { LocalNativeClient } from '../dist/local-chats/native-client.js';
import { readActionHistory, flushActionLogs } from '../dist/logger.js';

test('local delivery storage failures have their own diagnosis and preserve delivery safety', async (t) => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'weacon-receipt-storage-'));
	const previousHome = process.env.HOME;
	process.env.HOME = root;
	try {
		for (const provider of ['codex', 'traex']) {
			const providerHome = path.join(root, provider);
			const storage = path.join(providerHome, ...(provider === 'traex' ? ['cli'] : []), 'sessions');
			fs.mkdirSync(storage, { recursive: true });
			const sessionId = randomUUID();
			const nativeFile = path.join(storage, `rollout-${sessionId}.jsonl`);
			fs.writeFileSync(nativeFile, `${JSON.stringify({ type: 'session_meta', payload: { id: sessionId, source: 'cli' } })}\n`);
			configureHome(provider, providerHome, true);
			const stat = fs.statSync(nativeFile);
			const locator = { ...homeRegistrations().find((row) => row.provider === provider), locatorId: (provider === 'codex' ? 'c' : 'd').repeat(64),
				sessionId, nativeFile, nativeInode: stat.ino, nativeDevice: stat.dev, cwd: root, realCwd: root, sequence: 1,
				taskId: `storage-task-${provider}`, chatId: `storage-chat-${provider}` };
			saveLocator(locator);
			const action = `task-chat-send-${provider}`;
			const call = (operation, input, actionId) => localChatAction(action, {
				taskId: locator.taskId, chatId: locator.chatId, sessionId, operation, ...input,
			}, actionId);
			for (const [step, code] of [['mkdir', 'EACCES'], ['open', 'ENOSPC'], ['write', 'EIO'], ['fsync', 'ENOSPC'], ['save', 'EIO']]) {
				await t.test(`${provider}: ${step} ${code}`, async (t) => {
					let connections = 0;
					let sends = 0;
					let receiptFd;
					let injected = false;
					const privateDetail = 'private prompt credential and path';
					const fail = (operation) => {
						if (step !== operation || injected) return;
						injected = true;
						throw Object.assign(new Error(privateDetail), { code });
					};
					t.mock.method(LocalNativeClient.prototype, 'connect', async () => { connections++; });
					t.mock.method(LocalNativeClient.prototype, 'inspect', async () => ({ runId: 'run', canSend: true, active: false }));
					t.mock.method(LocalNativeClient.prototype, 'verifySocket', () => {});
					t.mock.method(LocalNativeClient.prototype, 'request', async (_method, params) => {
						sends++;
						return { queuedSubmission: { id: 'queue-id', clientUserMessageId: params.clientUserMessageId } };
					});
					const { mkdirSync, openSync, writeFileSync, fsyncSync, renameSync } = fs;
					t.mock.method(fs, 'mkdirSync', (dir, ...args) => {
						if (String(dir).includes('/deliveries/')) fail('mkdir');
						return mkdirSync(dir, ...args);
					});
					t.mock.method(fs, 'openSync', (file, flags, ...args) => {
						const receipt = String(file).includes('/deliveries/') && String(file).endsWith('.json') && flags === 'wx';
						if (receipt) fail('open');
						const fd = openSync(file, flags, ...args);
						if (receipt) receiptFd = fd;
						return fd;
					});
					t.mock.method(fs, 'writeFileSync', (file, ...args) => {
						if (typeof file === 'number' && file === receiptFd) fail('write');
						return writeFileSync(file, ...args);
					});
					t.mock.method(fs, 'fsyncSync', (fd) => {
						if (fd === receiptFd) fail('fsync');
						return fsyncSync(fd);
					});
					t.mock.method(fs, 'renameSync', (source, destination) => {
						if (String(destination).includes('/deliveries/')) fail('save');
						return renameSync(source, destination);
					});
					const actionId = randomUUID();
					const input = { messageId: randomUUID(), text: 'message', expectedRunId: 'run', intent: 'send' };
					const result = await call('local-send', input, actionId);
					assert.equal(injected, true);
					assert.equal(result.result.delivery.status, step === 'save' ? 'unknown' : 'rejected');
					assert.match(result.result.delivery.reason, step === 'save' ? /保存失败.*勿重复发送/ : /创建失败.*尚未发送.*存储空间和目录权限/);
					assert.equal(connections, step === 'save' ? 1 : 0);
					assert.equal(sends, step === 'save' ? 1 : 0);
					const history = await readActionHistory(actionId);
					const diagnostic = history.find((row) => row.payload?.kind === 'storage')?.payload;
					assert.equal(diagnostic?.stage, step === 'save' ? 'receipt-save' : 'receipt-reserve');
					assert.equal(diagnostic?.code, code);
					assert.equal(diagnostic?.method, undefined);
					assert.equal(JSON.stringify([result, history]).includes(privateDetail), false);
					if (step === 'save') {
						assert.equal((await call('local-receipt', input)).result.delivery.status, 'unknown');
						assert.equal((await call('local-send', input)).result.delivery.status, 'unknown');
						assert.equal(sends, 1, 'receipt persistence failure must never replay accepted native input');
					}
				});
			}
		}
	} finally {
		await flushActionLogs();
		if (previousHome === undefined) delete process.env.HOME; else process.env.HOME = previousHome;
		fs.rmSync(root, { recursive: true, force: true });
	}
});
