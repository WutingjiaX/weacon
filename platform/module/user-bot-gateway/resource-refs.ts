import type { NormalizedMessage } from '@larksuiteoapi/node-sdk';

/** Only Feishu-native message attachments; URLs and document links remain ordinary text. */
export interface BotAttachmentRef {
	messageId: string;
	fileKey: string;
	type: 'image' | 'file';
	fileName?: string;
	/** Set only while resolving a quoted card or merged message. Never trusted on an inbound request. */
	quotedPart?: { index: number; botUpload: boolean };
}

/** Transient metadata created only by the server's message batcher, never from message text. */
export interface NativeFileBatchMessage extends NormalizedMessage {
	weaconFileAttachments?: BotAttachmentRef[];
}

export function nativeFileRefs(messageId: string, messageType: string, content: unknown): BotAttachmentRef[] {
	if (messageType !== 'file' && messageType !== 'post') return [];
	const refs: BotAttachmentRef[] = [];
	function walk(value: unknown, root = false): void {
		if (Array.isArray(value)) { for (const child of value) walk(child); return; }
		if (!value || typeof value !== 'object') return;
		const item = value as Record<string, unknown>;
		if (((root && messageType === 'file') || item.tag === 'file')
			&& typeof item.file_key === 'string' && item.file_key.trim()) {
			refs.push({ messageId, fileKey: item.file_key, type: 'file',
				...(typeof item.file_name === 'string' ? { fileName: item.file_name } : {}) });
		}
		for (const child of Object.values(item)) if (child && typeof child === 'object') walk(child);
	}
	walk(content, true);
	return refs.filter((ref, index, all) => all.findIndex((item) => item.fileKey === ref.fileKey) === index);
}

export function messageFileRefs(message: NormalizedMessage): BotAttachmentRef[] {
	const batched = (message as NativeFileBatchMessage).weaconFileAttachments;
	if (batched) return batched.filter((item) => item.type === 'file');
	if (message.rawContentType !== 'file' && message.rawContentType !== 'post') return [];
	const refs: BotAttachmentRef[] = message.resources.flatMap((item) => item.type === 'file' && item.fileKey.trim()
		? [{ messageId: message.messageId, fileKey: item.fileKey, type: 'file' as const, fileName: item.fileName }] : []);
	const raw = message.raw as { event?: { message?: { content?: string } }; message?: { content?: string } } | undefined;
	try {
		const content: unknown = JSON.parse(raw?.event?.message?.content ?? raw?.message?.content ?? '{}');
		refs.push(...nativeFileRefs(message.messageId, message.rawContentType, content));
	} catch { /* Keep the SDK's normalized file descriptors when raw content is unavailable. */ }
	return refs.filter((ref, index, all) => all.findIndex((item) => item.fileKey === ref.fileKey) === index);
}
