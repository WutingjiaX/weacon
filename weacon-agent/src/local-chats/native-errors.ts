import { AppServerResponseError } from '../app-server-response-error.js';

export type NativeFailureKind = 'unavailable' | 'not-loaded' | 'identity' | 'protocol' | 'timeout' | 'disconnected' | 'service';
export type NativeStage = 'socket' | 'connect' | 'initialize' | 'loaded' | 'thread' | 'turns' | 'queue' | 'send';

const reasons: Record<NativeFailureKind, string> = {
	unavailable: '本地共享服务未运行，请在原终端打开此对话并启用共享服务',
	'not-loaded': '此对话未在共享服务中加载，请在原终端重新打开此对话',
	identity: '本地服务身份校验失败，请在原终端检查共享服务与对话文件',
	protocol: '当前本地 CLI 的共享服务协议暂不兼容，请检查 CLI 与 Agent 版本',
	timeout: '本地共享服务暂时无响应，请稍后重试',
	disconnected: '本地共享服务连接已断开，请在原终端确认服务后重试',
	service: '本地共享服务检查失败，请在原终端确认服务后重试',
};

export class LocalControlRejected extends Error {}

/** Only fixed descriptions and error codes leave the native RPC boundary. */
export class LocalNativeFailure extends Error {
	constructor(readonly kind: NativeFailureKind, readonly stage: NativeStage, readonly method?: string, readonly code?: string | number) {
		super(reasons[kind]);
	}
}

export function safeErrorCode(error: unknown): string | number | undefined {
	const rawCode = error && typeof error === 'object' && 'code' in error ? error.code : undefined;
	// Never log RPC messages, paths, response bodies, prompts or credentials.
	return typeof rawCode === 'number' && Number.isFinite(rawCode) ? rawCode
		: typeof rawCode === 'string' && /^(?:E[A-Z0-9_]{1,40}|WS_ERR_[A-Z0-9_]{1,40})$/.test(rawCode) ? rawCode : undefined;
}

export function nativeFailure(error: unknown, stage: NativeStage, method?: string): LocalNativeFailure {
	if (error instanceof LocalNativeFailure) return error;
	const code = safeErrorCode(error);
	const kind: NativeFailureKind = code === 'ETIMEDOUT' ? 'timeout'
		: code === 'EACCES' || code === 'EPERM' || (stage === 'socket' && (code === 'ELOOP' || code === 'ENOTDIR')) ? 'identity'
		: (stage === 'socket' || stage === 'connect') && (code === 'ENOENT' || code === 'ECONNREFUSED') ? 'unavailable'
		: error instanceof AppServerResponseError && [-32600, -32601, -32602].includes(error.code ?? 0) ? 'protocol'
		: typeof code === 'string' && code.startsWith('WS_ERR_') ? 'protocol'
		: stage === 'connect' && code === undefined ? 'protocol'
		: code === 'ECONNRESET' || code === 'EPIPE' ? 'disconnected' : 'service';
	return new LocalNativeFailure(kind, stage, method, code);
}
