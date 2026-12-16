const MAX_DETAIL_LENGTH = 4000;

function text(value) {
	return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function object(value) {
	return value && typeof value === 'object' && !Array.isArray(value) ? value : undefined;
}

function redact(value) {
	return value
		.replace(/(authorization\s*[:=]\s*(?:bearer\s+)?)[^\s,;]+/gi, '$1[REDACTED]')
		.replace(/((?:api[_-]?key|token|cookie|secret)["']?\s*[:=]\s*["']?)[^"'\s,;}]+/gi, '$1[REDACTED]')
		.replace(/\/home\/[^/\s]+/g, '/home/[USER]')
		.replace(/\/data00\/home\/[^/\s]+/g, '/workspace/home/[USER]');
}

function safeDetail(value) {
	if (value == null) return undefined;
	let serialized;
	if (typeof value === 'string') serialized = value;
	else {
		try { serialized = JSON.stringify(value, null, 2); }
		catch { serialized = String(value); }
	}
	const cleaned = redact(serialized.trim());
	if (!cleaned) return undefined;
	return cleaned.length > MAX_DETAIL_LENGTH ? `${cleaned.slice(0, MAX_DETAIL_LENGTH)}…` : cleaned;
}

function classify(message, providerCode, interrupted) {
	const haystack = `${providerCode ?? ''} ${message}`.toLowerCase();
	if (interrupted || /interrupt|cancelled|canceled|终止/.test(haystack)) {
		return { code: 'interrupted', category: 'interrupted', retryable: true, suggestion: '如需继续，请重新发送消息。' };
	}
	if (/sensitive_content|content.?policy|content.?filter|safety|安全策略|敏感内容/.test(haystack)) {
		return { code: 'provider_content_policy', category: 'content_policy', retryable: false, suggestion: '请调整输入内容后重试；当前会话的历史上下文或模型生成内容也可能触发限制。' };
	}
	if (/rate.?limit|too many requests|quota|429|限流/.test(haystack)) {
		return { code: 'provider_rate_limit', category: 'rate_limit', retryable: true, suggestion: '请稍后重试。' };
	}
	if (/context.{0,20}(limit|length|window)|token.{0,20}(limit|maximum)|上下文.{0,10}(超|满)/.test(haystack)) {
		return { code: 'context_limit', category: 'context_limit', retryable: false, suggestion: '请新建对话，或缩短输入和引用内容后重试。' };
	}
	if (/unauthori[sz]ed|authentication|invalid.?key|401|登录|鉴权/.test(haystack)) {
		return { code: 'provider_authentication', category: 'authentication', retryable: false, suggestion: '请检查 Agent 登录状态或凭证配置。' };
	}
	if (/forbidden|permission denied|not permitted|403|权限/.test(haystack)) {
		return { code: 'provider_permission', category: 'permission', retryable: false, suggestion: '请检查 Agent、工作区或工具权限。' };
	}
	if (/timeout|timed out|econn|network|socket|stream disconnected|连接|网络/.test(haystack)) {
		return { code: 'provider_network', category: 'network', retryable: true, suggestion: '请检查网络或 Agent 状态后重试。' };
	}
	if (/exited with code|spawn|app-server exited|process/.test(haystack)) {
		return { code: 'agent_process_exit', category: 'process_exit', retryable: true, suggestion: '请检查 Agent 运行状态后重试。' };
	}
	return { code: providerCode || 'agent_unknown', category: 'unknown', retryable: true, suggestion: '请重试；若持续失败，请使用错误编号进入平台排查。' };
}

/** Normalize every legacy/provider-specific chat failure into one display contract. */
export function normalizeAgentError(payload, context = {}) {
	const root = object(payload) ?? {};
	const rawError = root.error ?? payload;
	const error = object(rawError);
	const nested = object(error?.error);
	const providerCode = text(error?.code) ?? text(error?.type) ?? text(root.code) ?? text(root.status);
	const originalMessage = text(rawError)
		?? text(error?.userMessage)
		?? text(error?.message)
		?? text(nested?.message)
		?? text(root.message)
		?? text(root.stderr);
	const interrupted = root.interrupted === true || context.interrupted === true;
	const fallback = interrupted ? '当前对话已终止' : 'Agent 执行失败，但未返回可识别的错误信息。';
	const sourceMessage = redact(originalMessage ?? fallback);
	const classification = classify(sourceMessage, providerCode, interrupted);
	const message = classification.category === 'content_policy'
		? `本次对话被${context.providerLabel ? ` ${context.providerLabel} ` : ' Agent '}的内容安全策略终止。`
		: sourceMessage;
	const detail = safeDetail(rawError);
	return {
		version: 1,
		...classification,
		message,
		provider: context.provider,
		providerCode,
		technicalDetail: detail && detail !== message ? detail : undefined,
		exitCode: typeof root.code === 'number' ? root.code : undefined,
		actionId: context.actionId,
	};
}

export function agentErrorText(error) {
	const parts = [error.message];
	if (error.suggestion) parts.push(`建议：${error.suggestion}`);
	if (error.actionId) parts.push(`错误编号：${error.actionId}`);
	return parts.join('\n\n');
}
