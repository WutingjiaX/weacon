import type { NormalizedMessage, ResourceDescriptor } from '@larksuiteoapi/node-sdk';
import { CHAT_RESOURCE_MAX_BYTES, CHAT_RESOURCE_MAX_COUNT } from '../tasks/resources';

import { messageFileRefs, type BotAttachmentRef } from './resource-refs';
export type { BotAttachmentRef } from './resource-refs';

export interface DownloadedBotAttachment extends BotAttachmentRef {
	bytes: Buffer;
	mimeType: string;
}

interface StoredBotMessage {
	version: 1;
	text: string;
	attachments: BotAttachmentRef[];
}

const STORED_MESSAGE_PREFIX = 'weacon-bot-message-v1:';

function imageRef(messageId: string, resource: ResourceDescriptor): BotAttachmentRef | null {
	if (resource.type !== 'image' || !resource.fileKey.trim()) return null;
	return {
		messageId,
		fileKey: resource.fileKey,
		type: 'image',
		fileName: resource.fileName,
	};
}

export function messageAttachmentRefs(message: NormalizedMessage): BotAttachmentRef[] {
	const images = message.resources
		.map((resource) => imageRef(message.messageId, resource))
		.filter((resource): resource is BotAttachmentRef => resource !== null)
		.slice(0, CHAT_RESOURCE_MAX_COUNT);
	return [...images, ...messageFileRefs(message)];
}

export function encodeBotMessage(text: string, attachments: BotAttachmentRef[]): string {
	// Escape a user-authored envelope so it remains literal text after exactly one decode.
	if (attachments.length === 0 && !text.startsWith(STORED_MESSAGE_PREFIX)) return text;
	const stored: StoredBotMessage = { version: 1, text, attachments };
	return `${STORED_MESSAGE_PREFIX}${JSON.stringify(stored)}`;
}

function decodeBotMessage(value: string): StoredBotMessage | null {
	if (!value.startsWith(STORED_MESSAGE_PREFIX)) return null;
	try {
		const parsed = JSON.parse(value.slice(STORED_MESSAGE_PREFIX.length)) as Partial<StoredBotMessage>;
		if (parsed.version !== 1 || typeof parsed.text !== 'string' || !Array.isArray(parsed.attachments)) return null;
		const attachments = parsed.attachments.filter((item): item is BotAttachmentRef => Boolean(
			item && (item.type === 'image' || (item.type === 'file' && (!('source' in item) || item.source === 'message'))) && typeof item.messageId === 'string' && typeof item.fileKey === 'string',
		));
		return { version: 1, text: parsed.text, attachments: attachments.some((item) => item.type === 'file') ? attachments : attachments.slice(0, CHAT_RESOURCE_MAX_COUNT) };
	} catch {
		return null;
	}
}

export function botMessageText(value: string): string {
	return decodeBotMessage(value)?.text ?? value;
}

export function botMessageAttachments(value: string): BotAttachmentRef[] {
	return decodeBotMessage(value)?.attachments ?? [];
}

export async function readableToLimitedBuffer(stream: NodeJS.ReadableStream, type: 'image' | 'file' = 'image'): Promise<Buffer> {
	const chunks: Buffer[] = [];
	let byteSize = 0;
	for await (const chunk of stream) {
		const bytes = Buffer.isBuffer(chunk)
			? chunk
			: typeof chunk === 'string'
				? Buffer.from(chunk)
				: Buffer.from(chunk as Uint8Array);
		byteSize += bytes.length;
		if (byteSize > CHAT_RESOURCE_MAX_BYTES) throw new Error(type === 'file' ? '飞书文件超过 10 MB，无法作为附件发送' : '飞书图片超过 10 MB，无法作为附件发送');
		chunks.push(bytes);
	}
	if (byteSize === 0) throw new Error(type === 'file' ? '飞书返回了空文件' : '飞书返回了空图片');
	return Buffer.concat(chunks, byteSize);
}

export function imageMimeType(headers: unknown): string {
	if (!headers || typeof headers !== 'object') return 'image/png';
	const record = headers as Record<string, unknown>;
	const value = record['content-type'] ?? record['Content-Type'];
	return typeof value === 'string' && value.startsWith('image/') ? value.split(';', 1)[0] : 'image/png';
}

export function imageFileName(ref: BotAttachmentRef, mimeType: string): string {
	if (ref.fileName?.trim()) return ref.fileName.trim();
	const extension = mimeType === 'image/jpeg' ? 'jpg' : mimeType.split('/')[1]?.replace(/[^a-z0-9]/gi, '') || 'png';
	return ref.type === 'file' ? `feishu-file-${ref.fileKey.slice(0, 12)}.bin` : `feishu-image-${ref.fileKey.slice(0, 12)}.${extension}`;
}

export function fileMimeType(headers: unknown): string {
	if (!headers || typeof headers !== 'object') return 'application/octet-stream';
	const record = headers as Record<string, unknown>;
	const value = record['content-type'] ?? record['Content-Type'];
	return typeof value === 'string' && value.trim() ? value.split(';', 1)[0].trim() : 'application/octet-stream';
}
