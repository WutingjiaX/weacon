import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { LocalNativeClient } from '../dist/local-chats/native-client.js';
import { nativeFailure } from '../dist/local-chats/native-errors.js';

test('native socket failures distinguish availability, identity, handshake and timeout', async (t) => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'weacon-socket-'));
	const socketDir = path.join(root, 'app-server-control');
	fs.mkdirSync(socketDir);
	const socketPath = path.join(socketDir, 'app-server-control.sock');
	const target = path.join(root, 'native.sock');
	fs.symlinkSync(target, socketPath);
	const locator = { provider: 'codex', realHome: root };
	const sockets = new Set();
	try {
		await t.test('missing target is unavailable', async () => {
			const client = new LocalNativeClient(locator);
			try { await assert.rejects(client.connect(), (error) => client.failure(error).kind === 'unavailable'); }
			finally { client.close(); }
		});
		for (const mode of ['close', 'stall', 'http']) await t.test(`handshake ${mode} settles and releases the connection`, async () => {
			const server = net.createServer((socket) => {
				sockets.add(socket); socket.on('close', () => sockets.delete(socket));
				if (mode === 'close') socket.end();
				if (mode === 'http') socket.end('HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n');
			});
			await new Promise((resolve) => server.listen(target, resolve));
			const client = new LocalNativeClient(locator);
			try {
				await assert.rejects(client.connect(), (error) => {
					const failure = client.failure(error);
					assert.equal(failure.stage, 'connect');
					assert.equal(failure.kind, mode === 'stall' ? 'timeout' : mode === 'http' ? 'protocol' : 'disconnected');
					return true;
				});
			} finally {
				client.close();
				for (const socket of sockets) socket.destroy();
				await new Promise((resolve) => server.close(resolve));
			}
		});
		await t.test('a stale Unix socket is unavailable', async () => {
			const server = net.createServer();
			await new Promise((resolve) => server.listen(target, resolve));
			// Preserve the inode at another name so server.close cannot unlink it.
			fs.renameSync(target, `${target}.stale`);
			await new Promise((resolve) => server.close(resolve));
			fs.renameSync(`${target}.stale`, target);
			const client = new LocalNativeClient(locator);
			try { await assert.rejects(client.connect(), (error) => client.failure(error).kind === 'unavailable'); }
			finally { client.close(); fs.unlinkSync(target); }
		});
		await t.test('regular files are identity failures', async () => {
			fs.writeFileSync(target, 'not a socket');
			const client = new LocalNativeClient(locator);
			try { await assert.rejects(client.connect(), (error) => client.failure(error).kind === 'identity'); }
			finally { client.close(); }
		});
		await t.test('permission and transport codes preserve safe diagnostics', () => {
			for (const [code, stage, kind] of [
				['EACCES', 'socket', 'identity'], ['EPERM', 'connect', 'identity'],
				['ECONNREFUSED', 'connect', 'unavailable'], ['ECONNRESET', 'thread', 'disconnected'],
				['ETIMEDOUT', 'initialize', 'timeout'], ['WS_ERR_INVALID_UTF8', 'thread', 'protocol'],
				['EIO', 'socket', 'service'], ['EMFILE', 'socket', 'service'],
			]) {
				const failure = nativeFailure(Object.assign(new Error('private native detail'), { code }), stage);
				assert.equal(failure.kind, kind);
				assert.equal(failure.code, code);
				assert.equal(failure.message.includes('private native detail'), false);
			}
			assert.equal(nativeFailure({ code: 'secret-token' }, 'thread').code, undefined);
		});
	} finally { fs.rmSync(root, { recursive: true, force: true }); }
});
