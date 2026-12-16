import { sanitizeLocalImageMarkdown } from '../lark/response-image-content.ts';
const EMAIL_ADDRESS = /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi;
const EMAIL_VALUE = /^[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}$/i;
const EMAIL_MENTION = /^<at\s+email\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s"'<>]+))\s*>\s*<\/at\s*>$/i;

/**
 * Redact prose emails, but keep Feishu's native email mention syntax intact.
 * Replacing an attribute value with prose makes the entire card invalid.
 * https://open.feishu.cn/document/feishu-cards/feishu-card-cardkit/components/markdown
 */
export function sanitizeUserBotCardMarkdown(value: string): string {
	return sanitizeLocalImageMarkdown(value)
		.split(/(<at\b[^>]*>[\s\S]*?<\/at\s*>)/gi)
		.map((part) => {
			const mention = EMAIL_MENTION.exec(part);
			if (mention && EMAIL_VALUE.test(mention[1] ?? mention[2] ?? mention[3])) return part;
			// Malformed email mentions must not leave an unusable <at> tag behind.
			if (/^<at\b[^>]*\bemail\s*=[^>]*>[\s\S]*?<\/at\s*>$/i.test(part)) return '〔无效的邮箱提及，请进入平台查看〕';
			return part.replace(EMAIL_ADDRESS, '〔邮箱地址已隐藏，请进入平台查看〕');
		}).join('');
}

interface FeishuErrorLike {
	response?: { status?: number; data?: { code?: number } };
}

export function assertFeishuCardUpdateSucceeded(result: { code?: number; msg?: string }): void {
	if (result.code === 0) return;
	// Match SDK errors so existing content fallback and Outbox retry handling apply.
	throw Object.assign(new Error(`飞书更新卡片失败 (${result.code ?? 'unknown'}): ${result.msg ?? '接口未返回成功状态'}`), {
		response: { data: { code: result.code, msg: result.msg } },
	});
}

export function isFeishuCardContentRejection(error: unknown): boolean {
	if (!error || typeof error !== 'object') return false;
	const response = (error as FeishuErrorLike).response;
	return response?.data?.code === 230028 || response?.data?.code === 230099;
}

export function isPermanentFeishuClientError(error: unknown): boolean {
	if (!error || typeof error !== 'object') return false;
	const response = (error as FeishuErrorLike).response;
	const status = response?.status;
	if (response?.data?.code === 230028 || response?.data?.code === 230099) return true;
	return typeof status === 'number'
		&& status >= 400
		&& status < 500
		&& status !== 408
		&& status !== 409
		&& status !== 425
		&& status !== 429;
}
