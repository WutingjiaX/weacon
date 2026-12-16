import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import { createHash } from 'node:crypto';
import WebSocket from 'ws';
import { AppServerResponseError } from '../app-server-response-error.js';
import type { LocalLocator } from './store.js';
import { LocalNativeFailure, nativeFailure, type NativeStage } from './native-errors.js';
export { LocalControlRejected } from './native-errors.js';

type ObjectValue = Record<string, unknown>;
function object(value: unknown): value is ObjectValue { return Boolean(value) && typeof value === 'object' && !Array.isArray(value); }
export interface LocalControlState {
	supported: boolean;
	canSend: boolean;
	canSteer: boolean;
	runId?: string;
	turnId?: string;
	active: boolean;
	reason?: string;
}

/** Connect only to an existing native daemon. Never spawn, configure or own it. */
export class LocalNativeClient {
	private pending = new Map<number, { resolve(value: unknown): void; reject(error: Error): void }>();
	private nextId = 0;
	private socket?: WebSocket;
	private identity = '';
	private socketTarget = '';
	private socketPath: string;
	private stage: NativeStage = 'socket';
	private method?: string;
	private readonly deadline = Date.now() + 12_000;
	constructor(private readonly locator: LocalLocator) {
		this.socketPath = path.join(locator.realHome, ...(locator.provider === 'traex' ? ['cli'] : []), 'app-server-control', 'app-server-control.sock');
	}
	private socketIdentity(): string {
		const alias = fs.lstatSync(this.socketPath);
		const target = fs.realpathSync(this.socketPath);
		const stat = fs.lstatSync(target);
		const parent = fs.lstatSync(path.dirname(target));
		// Native daemons shorten long Unix paths using an owner-controlled symlink.
		if (!stat.isSocket() || !parent.isDirectory() || parent.isSymbolicLink() || (parent.mode & 0o022)
			|| (process.getuid && [alias, stat, parent].some((item) => item.uid !== process.getuid!()))
			|| fs.realpathSync(path.dirname(this.socketPath)) !== path.dirname(this.socketPath)) throw new LocalNativeFailure('identity', 'socket');
		return `${alias.dev}:${alias.ino}:${alias.ctimeMs}:${target}:${stat.dev}:${stat.ino}:${stat.ctimeMs}`;
	}
	failure(error: unknown): LocalNativeFailure { return nativeFailure(error, this.stage, this.method); }
	private protocol(): LocalNativeFailure { return new LocalNativeFailure('protocol', this.stage, this.method); }
	async connect(): Promise<void> {
		this.stage = 'socket'; this.method = undefined;
		this.identity = this.socketIdentity();
		this.socketTarget = fs.realpathSync(this.socketPath);
		this.stage = 'connect';
		const socket = new WebSocket('ws://localhost', { createConnection: () => net.createConnection({ path: this.socketTarget }),
			maxPayload: 64 * 1024 * 1024 });
		this.socket = socket;
		const fail = (error: unknown) => { for (const request of this.pending.values()) request.reject(this.failure(error)); this.pending.clear(); };
		socket.on('message', (data) => {
			try {
				const message: unknown = JSON.parse(data.toString());
				if (!object(message)) throw this.protocol();
				if (typeof message.method === 'string') return; // Notifications/approvals belong to the terminal.
				if (typeof message.id !== 'number' || (!('result' in message) && !('error' in message))) throw this.protocol();
				if ('error' in message && (!object(message.error) || typeof message.error.code !== 'number'
					|| typeof message.error.message !== 'string')) throw this.protocol();
				const request = message.id === undefined ? undefined : this.pending.get(message.id);
				if (!request) return; // Notifications and approvals remain with the native terminal.
				this.pending.delete(message.id!);
				if (object(message.error)) request.reject(new AppServerResponseError(String(message.error.message), Number(message.error.code)));
				else request.resolve(message.result);
			} catch { fail(this.protocol()); socket.terminate(); }
		});
		socket.on('close', () => fail(new LocalNativeFailure('disconnected', this.stage, this.method)));
		socket.on('error', fail);
		await new Promise<void>((resolve, reject) => {
			const timer = setTimeout(() => done(new LocalNativeFailure('timeout', 'connect')), 2000);
			const done = (error?: unknown) => {
				clearTimeout(timer); socket.off('open', opened); socket.off('error', failed); socket.off('close', closed);
				if (error) reject(this.failure(error)); else resolve();
			};
			const opened = () => done();
			const failed = (error: Error) => done(error);
			const closed = () => done(new LocalNativeFailure('disconnected', 'connect'));
			socket.once('open', opened); socket.once('error', failed); socket.once('close', closed);
		});
		const initialized = await this.request<unknown>('initialize', { clientInfo: { name: 'weacon-local-chat', version: '1' }, capabilities: { experimentalApi: true } });
		if (!object(initialized)) throw this.protocol();
		socket.send(JSON.stringify({ method: 'initialized', params: {} }));
	}
	async request<T = ObjectValue>(method: string, params: unknown): Promise<T> {
		this.method = method;
		this.stage = method === 'initialize' ? 'initialize' : method === 'thread/loaded/list' ? 'loaded'
			: method === 'thread/read' ? 'thread' : method === 'thread/turns/list' ? 'turns'
			: method === 'thread/queue/list' ? 'queue' : 'send';
		if (this.socket?.readyState !== WebSocket.OPEN) throw new LocalNativeFailure('disconnected', this.stage, method);
		const remaining = this.deadline - Date.now();
		if (remaining <= 0) throw new LocalNativeFailure('timeout', this.stage, method);
		const id = ++this.nextId;
		return new Promise<T>((resolve, reject) => {
			const timer = setTimeout(() => { this.pending.delete(id); reject(new LocalNativeFailure('timeout', this.stage, method)); }, Math.min(5000, remaining));
			this.pending.set(id, { resolve: (value) => { clearTimeout(timer); resolve(value as T); }, reject: (error) => { clearTimeout(timer); reject(error); } });
			this.socket!.send(JSON.stringify({ id, method, params }), (error) => {
				if (error) { this.pending.get(id)?.reject(error); this.pending.delete(id); }
			});
		});
	}
	async inspect(): Promise<LocalControlState> {
		const { locator } = this;
		let cursor: string | undefined;
		const seen = new Set<string>();
		for (;;) {
			const loaded = await this.request<unknown>('thread/loaded/list', cursor ? { cursor } : {});
			if (!object(loaded) || !Array.isArray(loaded.data) || !loaded.data.every((id) => typeof id === 'string')
				|| (loaded.nextCursor != null && typeof loaded.nextCursor !== 'string')) throw this.protocol();
			if (loaded.data.includes(locator.sessionId)) break;
			if (!loaded.nextCursor) throw new LocalNativeFailure('not-loaded', 'loaded', this.method);
			if (seen.has(loaded.nextCursor)) throw this.protocol();
			cursor = loaded.nextCursor; seen.add(cursor);
		}
		const result = await this.request<unknown>('thread/read', { threadId: locator.sessionId, includeTurns: false });
		if (!object(result) || !object(result.thread)) throw this.protocol();
		const { thread } = result;
		if (thread.id !== locator.sessionId || thread.parentThreadId || typeof thread.path !== 'string'
			|| !this.matchesFile(thread.path)) throw new LocalNativeFailure('identity', 'thread', this.method);
		const status = thread.status as { type?: string; activeFlags?: string[] } | undefined;
		if (!object(status) || !['idle', 'active', 'notLoaded', 'systemError'].includes(String(status.type))
			|| (status.activeFlags !== undefined && (!Array.isArray(status.activeFlags) || !status.activeFlags.every((flag) => typeof flag === 'string')))) throw this.protocol();
		const active = status?.type === 'active';
		let turns: ObjectValue[] = [];
		if (active) {
			if (locator.provider === 'codex') {
				try {
					const page = await this.request<unknown>('thread/turns/list', { threadId: locator.sessionId, limit: 1, sortDirection: 'desc', itemsView: 'notLoaded' });
					if (!object(page) || !Array.isArray(page.data)) throw this.protocol();
					turns = page.data;
				} catch (error) {
					if (!(error instanceof AppServerResponseError) || error.code !== -32601) throw error;
					turns = await this.readTurns();
				}
			} else {
				turns = await this.readTurns();
			}
		}
		if (!Array.isArray(turns) || !turns.every(object)) throw this.protocol();
		const turn = [...turns].reverse().find((item) => item.status === 'inProgress');
		const turnId = typeof turn?.id === 'string' ? turn.id : undefined;
		const waiting = Boolean(status?.activeFlags?.length);
		const ready = status?.type === 'idle' || (active && Boolean(turnId) && !waiting);
		let queueSupported = true;
		if (ready) {
			try {
				const queue = await this.request<unknown>('thread/queue/list', { threadId: locator.sessionId, limit: 1 });
				if (!object(queue) || !Array.isArray(queue.data)) throw this.protocol();
			}
			catch (error) {
				if (!(error instanceof AppServerResponseError) || error.code !== -32601) throw error;
				queueSupported = false;
			}
		}
		const runId = createHash('sha256').update(JSON.stringify([locator.bindingFingerprint, this.identity, locator.sessionId,
			status?.type, turnId ?? thread.updatedAt ?? null])).digest('hex');
		return { supported: true, canSend: ready && queueSupported, canSteer: ready && active, active, runId, turnId,
			...(!queueSupported ? { reason: '当前 CLI 不支持原生排队，请升级后续聊' }
				: !ready ? { reason: waiting ? '请先在本地终端处理权限确认或问题' : '原生对话状态暂不可发送，请刷新后重试' } : {}) };
	}
	private async readTurns(): Promise<ObjectValue[]> {
		const full = await this.request<unknown>('thread/read', { threadId: this.locator.sessionId, includeTurns: true });
		if (!object(full) || !object(full.thread) || !Array.isArray(full.thread.turns)) throw this.protocol();
		return full.thread.turns;
	}
	private matchesFile(file: string): boolean {
		try { return path.isAbsolute(file) && fs.realpathSync(file) === this.locator.nativeFile; }
		catch { return false; }
	}
	verifySocket(): void {
		this.stage = 'socket'; this.method = undefined;
		if (this.identity !== this.socketIdentity()) throw new LocalNativeFailure('identity', 'socket');
	}
	close(): void { this.socket?.terminate(); }
}
