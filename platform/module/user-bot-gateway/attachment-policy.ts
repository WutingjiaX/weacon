import type { BotAttachmentRef } from './attachments';
import { nativeFileRefs } from './resource-refs.ts';

export const GROUP_HISTORY_ITEM_MAX_BYTES = 12_000;
export const GROUP_HISTORY_TOTAL_MAX_BYTES = 48_000;
const HISTORY_TRUNCATED_SUFFIX = '\n…本条 Weacon 回复过长，已按群历史上下文上限截断。';
const HISTORY_OMITTED_LINE = '[较早群聊消息因上下文上限已省略]';
const utf8Encoder = new TextEncoder();

export function boundedUtf8(value: string, maxBytes: number, suffix = ''): string {
	if (utf8Encoder.encode(value).byteLength <= maxBytes) return value;
	const suffixBytes = utf8Encoder.encode(suffix).byteLength;
	const contentBudget = Math.max(0, maxBytes - suffixBytes);
	let bytes = 0;
	let result = '';
	for (const character of value) {
		const size = utf8Encoder.encode(character).byteLength;
		if (bytes + size > contentBudget) break;
		result += character;
		bytes += size;
	}
	return `${result}${suffix}`;
}

export interface GroupHistoryItem {
	message_id?: string;
	upper_message_id?: string;
	chat_id?: string;
	thread_id?: string;
	deleted?: boolean;
	create_time?: string;
	msg_type?: string;
	sender?: { id?: string; id_type?: string; sender_type?: string; sender_name?: string };
	mentions?: { key: string; name: string }[];
	body?: { content?: string; content_v2?: string };
}

/** Only use server-assigned numbers in the delivery note, never raw file keys or API errors. */
export function quotedAttachmentReport(
	requested: BotAttachmentRef[], selected: BotAttachmentRef[], downloaded: BotAttachmentRef[], currentCount: number,
): string {
	const parts = requested.filter((ref) => ref.quotedPart);
	if (!parts.length) return '';
	const delivered = downloaded.map((ref, i) => `引用附件 #${ref.quotedPart?.index} 对应本轮第 ${currentCount + i + 1} 个附件`);
	const unavailable = selected.filter((ref) => !downloaded.some((file) =>
		file.messageId === ref.messageId && file.fileKey === ref.fileKey));
	const omitted = parts.length - selected.length;
	if (unavailable.length) {
		delivered.push(`引用附件 ${unavailable.map((ref) => '#' + ref.quotedPart?.index).join('、')} 未能从飞书读取。合并转发和卡片中的资源可能受限。`);
	}
	if (omitted > 0) delivered.push(`因每轮附件数量限制，另有 ${omitted} 张引用图片未附上。`);
	if (unavailable.length || omitted > 0) delivered.push('不要推测缺失的内容。需要时请用户直接发送原图或原文件并 @ Bot。');
	return '\n\n' + delivered.join('\n');
}

export interface GroupHistoryContentOverride {
	content: string;
	cardState: 'queued' | 'processing' | 'conclusion' | 'error';
}

function uniqueAttachmentRefs(refs: BotAttachmentRef[]): BotAttachmentRef[] {
	return refs.filter((ref, index, all) => all.findIndex((item) => (
		item.messageId === ref.messageId && item.fileKey === ref.fileKey
	)) === index);
}

/** Preserve image selection; native files must never be silently dropped from a required input. */
export function selectRequestAttachmentRefs(
	current: BotAttachmentRef[],
	quoted: BotAttachmentRef[],
	limit = 4,
): { current: BotAttachmentRef[]; quoted: BotAttachmentRef[] } {
	const normalizedLimit = Number.isFinite(limit) ? Math.max(0, Math.trunc(limit)) : 0;
	if ([...current, ...quoted].some((ref) => ref.type === 'file')) {
		const selectedCurrent = uniqueAttachmentRefs(current);
		const selectedQuoted = uniqueAttachmentRefs(quoted).filter((ref) => !selectedCurrent.some((item) => (
			item.messageId === ref.messageId && item.fileKey === ref.fileKey
		)));
		if (selectedCurrent.length + selectedQuoted.length > normalizedLimit) throw new Error(`每轮最多 ${normalizedLimit} 个附件，请分批引用文件；本轮未执行`);
		return { current: selectedCurrent, quoted: selectedQuoted };
	}
	const selectedCurrent = uniqueAttachmentRefs(current).slice(0, normalizedLimit);
	const selectedQuoted = uniqueAttachmentRefs(quoted)
		.filter((ref) => !selectedCurrent.some((item) => (
			item.messageId === ref.messageId && item.fileKey === ref.fileKey
		)))
		.slice(0, Math.max(0, normalizedLimit - selectedCurrent.length));
	return { current: selectedCurrent, quoted: selectedQuoted };
}

function collectHistoryParts(value: unknown, text: string[], imageKeys: string[]): void {
	if (Array.isArray(value)) {
		for (const item of value) collectHistoryParts(item, text, imageKeys);
		return;
	}
	if (!value || typeof value !== 'object') return;
	const record = value as Record<string, unknown>;
	if (typeof record.text === 'string') text.push(record.text);
	if (typeof record.image_key === 'string' && record.image_key.trim()) imageKeys.push(record.image_key);
	for (const [key, child] of Object.entries(record)) {
		if (key !== 'text' && key !== 'image_key') collectHistoryParts(child, text, imageKeys);
	}
}

export function parseGroupHistoryItem(
	item: GroupHistoryItem,
	override?: GroupHistoryContentOverride,
	options: { fullContent?: boolean } = {},
): { line: string; attachments: BotAttachmentRef[] } {
	const sender = item.sender?.id ?? 'unknown';
	if (item.msg_type === 'interactive' && override) {
		const stateLabel = override.cardState === 'conclusion'
			? '处理完成'
			: override.cardState === 'error'
				? '处理失败'
				: override.cardState === 'queued' ? '排队中' : '正在处理';
		return {
			line: `[${item.create_time ?? ''}] ${sender} [Weacon · ${stateLabel}]: ${options.fullContent ? override.content : boundedUtf8(
				override.content,
				GROUP_HISTORY_ITEM_MAX_BYTES,
				HISTORY_TRUNCATED_SUFFIX,
			)}`,
			attachments: [],
		};
	}
	const payloads = [item.body?.content, item.body?.content_v2]
		.filter((payload): payload is string => Boolean(payload))
		.filter((payload, index, all) => all.indexOf(payload) === index);
	const raw = payloads[0] ?? '';
	const text: string[] = [];
	const imageKeys: string[] = [];
	const files: BotAttachmentRef[] = [];
	const acceptsImages = item.msg_type === 'image' || item.msg_type === 'post';
	for (const payload of payloads) {
		try {
			const parsed: unknown = JSON.parse(payload);
			collectHistoryParts(parsed, text, acceptsImages ? imageKeys : []);
			if (item.message_id) files.push(...nativeFileRefs(item.message_id, item.msg_type ?? '', parsed));
		} catch {
			text.push(payload);
		}
	}
	const images = item.message_id ? [...new Set(imageKeys)].map((fileKey) => ({
		messageId: item.message_id as string,
		fileKey,
		type: 'image' as const,
	})) : [];
	const attachments = [...images, ...uniqueAttachmentRefs(files)];
	const content = `${text.join('')}${images.length > 0 ? ` [${images.length} 张图片]` : ''}${files.length > 0 ? ` [文件：${uniqueAttachmentRefs(files).map((file) => file.fileName || '附件').join('、')}]` : ''}`.trim() || raw;
	return { line: `[${item.create_time ?? ''}] ${sender}: ${content}`, attachments };
}

/** Bound the combined history while retaining the newest complete messages. */
export function boundedGroupHistoryText(lines: string[]): string {
	const selected: string[] = [];
	let bytes = 0;
	for (let index = lines.length - 1; index >= 0; index -= 1) {
		const line = lines[index] as string;
		const separatorBytes = selected.length > 0 ? 1 : 0;
		const lineBytes = utf8Encoder.encode(line).byteLength;
		if (bytes + separatorBytes + lineBytes > GROUP_HISTORY_TOTAL_MAX_BYTES) break;
		selected.unshift(line);
		bytes += separatorBytes + lineBytes;
	}
	if (selected.length === lines.length) return selected.join('\n');
	let bounded = [HISTORY_OMITTED_LINE, ...selected].join('\n');
	while (selected.length > 0 && utf8Encoder.encode(bounded).byteLength > GROUP_HISTORY_TOTAL_MAX_BYTES) {
		selected.shift();
		bounded = [HISTORY_OMITTED_LINE, ...selected].join('\n');
	}
	return bounded;
}

/** Keep only messages strictly older than the triggering @ message, preserving newest-first order. */
export function priorGroupHistoryItems<T extends GroupHistoryItem>(
	items: T[],
	triggerMessageId: string,
	triggerCreateTime?: string,
): T[] {
	const trigger = items.find((item) => item.message_id === triggerMessageId);
	const cutoff = triggerCreateTime || trigger?.create_time;
	return items.filter((item) => {
		if (item.upper_message_id || item.message_id === triggerMessageId) return false;
		if (!cutoff || !item.create_time) return true;
		try {
			return BigInt(item.create_time) < BigInt(cutoff);
		} catch {
			return item.create_time < cutoff;
		}
	});
}

export async function bestEffortMap<T, R>(
	items: T[],
	operation: (item: T) => Promise<R>,
	onRejected?: (item: T, error: unknown) => void,
): Promise<R[]> {
	const settled = await Promise.allSettled(items.map(operation));
	return settled.flatMap((result, index) => {
		if (result.status === 'fulfilled') return [result.value];
		onRejected?.(items[index] as T, result.reason);
		return [];
	});
}

export function strictMap<T, R>(items: T[], operation: (item: T) => Promise<R>): Promise<R[]> {
	return Promise.all(items.map(operation));
}
