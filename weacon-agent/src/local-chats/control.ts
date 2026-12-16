import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import type { ActionResult } from '../actions/index.js';
import { AppServerResponseError } from '../app-server-response-error.js';
import { atomicJson, fingerprint, homeRegistrations, localChatsRoot, privateDirectory, readJson, type LocalLocator } from './store.js';
import { validateNativeFile } from './locator.js';
import { LocalNativeClient, LocalControlRejected } from './native-client.js';
import { safeErrorCode } from './native-errors.js';
import { logMsg } from '../logger.js';
import { isLocalPromptRelayProvider } from './providers.js';
import { LocalPromptRelayClient } from './prompt-relay.js';

interface Receipt {
	hash: string;
	delivery: { messageId: string; runId: string; status: 'pending' | 'accepted' | 'rejected' | 'unknown'; reason?: string; nativeTurnId?: string; nativeQueueId?: string; queued?: true };
}
const inflight = new Set<string>();
export const LOCAL_CONTROL_OPERATIONS = new Set(['local-control', 'local-send', 'local-receipt']);
function enabled(locator: LocalLocator): boolean {
	return locator.bindingFingerprint === fingerprint() && homeRegistrations().some((home) => home.provider === locator.provider
		&& home.providerHomeKey === locator.providerHomeKey && home.bindingFingerprint === locator.bindingFingerprint);
}
function deliveryResult(type: string, receipt: Receipt): ActionResult {
	return { ok: receipt.delivery.status === 'accepted', type, result: { delivery: receipt.delivery } };
}
function storedReceipt(file: string, messageId: string): Receipt | null {
	const value = readJson<Receipt>(file);
	if (!value || typeof value.hash !== 'string' || !value.delivery || value.delivery.messageId !== messageId
		|| typeof value.delivery.runId !== 'string' || !['pending', 'accepted', 'rejected', 'unknown'].includes(value.delivery.status)) return null;
	if (value.delivery.status === 'pending' && !inflight.has(file)) value.delivery = { ...value.delivery, status: 'unknown', reason: 'Agent 已重启或确认中断，请在本地终端核对，勿重复发送' };
	return value;
}

/** Local-only receipts deliberately do not create a managed Task directory or callback. */
export async function localChatControl(type: string, locator: LocalLocator, payload: Record<string, unknown>, actionId?: string): Promise<ActionResult> {
	const provider = locator.provider;
	if (!['codex', 'traex'].includes(provider) && !isLocalPromptRelayProvider(provider)) return { ok: false, type, error: '当前本地 CLI 不支持平台续聊' };
	if (!enabled(locator)) return { ok: false, type, error: '本地插件已停用，请重新安装后重试' };
	const client = isLocalPromptRelayProvider(provider) ? new LocalPromptRelayClient({ ...locator, provider }) : new LocalNativeClient(locator);
	const failure = (error: unknown, storageStage?: 'receipt-reserve' | 'receipt-save') => {
		const details = storageStage ? { stage: storageStage, kind: 'storage', code: safeErrorCode(error), method: undefined,
			message: storageStage === 'receipt-reserve' ? '本地接收凭据创建失败，消息尚未发送，请检查 Agent 的存储空间和目录权限'
				: '接收凭据保存失败，请在本地终端核对，勿重复发送' } : client.failure(error);
		logMsg(actionId, type, '本地对话控制失败', { operation: payload.operation, provider: locator.provider,
			chatId: locator.chatId, sessionId: locator.sessionId, stage: details.stage, method: details.method,
			code: details.code, kind: details.kind, reason: details.message }, 'warn');
		return details.message;
	};
	if (payload.operation === 'local-control') {
		try { await client.connect(); return { ok: true, type, result: await client.inspect() }; }
		catch (error) { return { ok: true, type, result: { supported: false, active: false, canSend: false, canSteer: false,
			reason: failure(error) } }; }
		finally { client.close(); }
	}
	const messageId = typeof payload.messageId === 'string' ? payload.messageId : '';
	if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(messageId)) return { ok: false, type, error: '无效的消息 ID' };
	const file = path.join(localChatsRoot(), 'deliveries', locator.locatorId, `${messageId}.json`);
	let saved = storedReceipt(file, messageId);
	if (saved?.delivery.status === 'unknown' && client instanceof LocalPromptRelayClient && !inflight.has(file)) {
		const outcome = client.outcome(messageId, saved.delivery.runId);
		if (outcome) {
			saved = { ...saved, delivery: { messageId, runId: saved.delivery.runId, ...outcome } };
			try {
				atomicJson(file, saved);
				client.clearOutcome(messageId);
			} catch { /* The launcher outcome remains available to read. */ }
		}
	}
	if (payload.operation === 'local-receipt') return saved ? deliveryResult(type, saved)
		: { ok: false, type, result: { delivery: { messageId, status: 'unknown', reason: '尚无接收凭据，请在原终端核对，勿重复发送' } } };
	const runId = typeof payload.expectedRunId === 'string' ? payload.expectedRunId : '';
	const text = typeof payload.text === 'string' ? payload.text : '';
	if (!runId || !text.trim() || text.length > 32_000 || !['send', 'steer'].includes(String(payload.intent)) || /^\s*\//.test(text)) return { ok: false, type, error: '首版仅支持普通文本，请在本地终端执行命令' };
	const hash = createHash('sha256').update(JSON.stringify([locator.sessionId, runId, payload.intent, text])).digest('hex');
	if (saved) return saved.hash === hash ? deliveryResult(type, saved) : { ok: false, type, error: '消息 ID 已用于不同内容或运行轮次' };
	if (fs.existsSync(file)) return { ok: false, type, result: { delivery: { messageId, runId, status: 'unknown', reason: '接收凭据不可用，请在原终端核对' } } };
	const receipt: Receipt = { hash, delivery: { messageId, runId, status: 'pending' } };
	let reserved = false;
	let attempted = false;
	let reserving = true;
	try {
		privateDirectory(path.dirname(file));
		try {
			const fd = fs.openSync(file, 'wx', 0o600);
			reserved = true;
			try { fs.writeFileSync(fd, JSON.stringify(receipt)); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
			const directory = fs.openSync(path.dirname(file), 'r');
			try { fs.fsyncSync(directory); } finally { fs.closeSync(directory); }
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === 'EEXIST') return localChatControl(type, locator, payload, actionId);
			throw error;
		}
		reserving = false;
		inflight.add(file);
		await client.connect();
		const state = await client.inspect();
		if (state.runId !== runId) throw new LocalControlRejected('运行轮次已变化，请刷新后重新发送');
		if (payload.intent === 'steer' ? !state.canSteer : !state.canSend) throw new LocalControlRejected(state.reason ?? '当前运行状态不支持此操作');
		if (!enabled(locator)) throw new LocalControlRejected('本地插件已停用或设备绑定已改变');
		validateNativeFile(locator);
		if (client instanceof LocalNativeClient) client.verifySocket();
		attempted = true;
		if (client instanceof LocalPromptRelayClient) {
			await client.submit(text, messageId, runId);
			receipt.delivery = { ...receipt.delivery, status: 'accepted' };
		} else if (payload.intent === 'steer') {
			const result = await client.request<{ turnId?: string }>('turn/steer', {
				threadId: locator.sessionId, input: [{ type: 'text', text }], expectedTurnId: state.turnId,
				...(locator.provider === 'codex' ? { clientUserMessageId: messageId } : {}),
			});
			if (!result.turnId || result.turnId !== state.turnId) throw new Error('原生接收回执缺少匹配的轮次身份');
			receipt.delivery = { ...receipt.delivery, status: 'accepted', nativeTurnId: result.turnId };
		} else {
			// Native turn/start silently steers if another client starts a turn after
			// our inspection. Queue atomically instead: native scheduling waits for
			// idle and starts a separate turn without modifying the concurrent task.
			const result = await client.request<{ queuedSubmission?: { id?: string; clientUserMessageId?: string } }>('thread/queue/add', {
				threadId: locator.sessionId, input: [{ type: 'text', text }], clientUserMessageId: messageId,
			});
			const queued = result.queuedSubmission;
			if (typeof queued?.id !== 'string' || !queued.id || queued.clientUserMessageId !== messageId) throw new Error('原生队列接收回执缺少匹配的消息身份');
			receipt.delivery = { ...receipt.delivery, status: 'accepted', nativeQueueId: queued.id, queued: true };
		}
	} catch (error) {
		const known = !attempted || error instanceof LocalControlRejected || error instanceof AppServerResponseError;
		const reason = error instanceof LocalControlRejected ? error.message : failure(error, reserving ? 'receipt-reserve' : undefined);
		receipt.delivery = { ...receipt.delivery, status: known ? 'rejected' : 'unknown',
			reason: known ? reason
				: '消息接收结果待确认，请查询原凭据，勿重复发送' };
	} finally { client.close(); inflight.delete(file); }
	if (reserved) {
		try {
			atomicJson(file, receipt);
			if (receipt.delivery.status !== 'unknown' && client instanceof LocalPromptRelayClient) client.clearOutcome(messageId);
		}
		catch (error) { return { ok: false, type, result: { delivery: { messageId, runId, status: 'unknown', reason: failure(error, 'receipt-save') } } }; }
	}
	return deliveryResult(type, receipt);
}
