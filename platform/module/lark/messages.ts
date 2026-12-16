import 'server-only';
import { larkRequest } from './client';
import { buildCardMessageRequest } from './message-request';

interface SendMessageResponse {
	code: number;
	msg?: string;
	data?: { message_id?: string };
}

interface UpdateMessageResponse {
	code: number;
	msg?: string;
}

export async function sendCardMessage(
	openId: string,
	card: Record<string, unknown>,
	idempotencyKey?: string,
): Promise<string | undefined> {
	const request = buildCardMessageRequest(openId, 'open_id', card, idempotencyKey);
	const response = await larkRequest<SendMessageResponse>(`/im/v1/messages?${request.query}`, {
		method: 'POST',
		body: JSON.stringify(request.body),
	});
	return response.data?.message_id;
}

export async function sendGroupCardMessage(
	chatId: string,
	card: Record<string, unknown>,
	idempotencyKey?: string,
): Promise<string | undefined> {
	const request = buildCardMessageRequest(chatId, 'chat_id', card, idempotencyKey);
	const response = await larkRequest<SendMessageResponse>(`/im/v1/messages?${request.query}`, {
		method: 'POST',
		body: JSON.stringify(request.body),
	});
	return response.data?.message_id;
}

export async function updateCardMessage(messageId: string, card: Record<string, unknown>): Promise<void> {
	await larkRequest<UpdateMessageResponse>(`/im/v1/messages/${encodeURIComponent(messageId)}`, {
		method: 'PATCH',
		body: JSON.stringify({ content: JSON.stringify(card) }),
	});
}

/** Plain feedback for a native reply when the original card cannot convey its status. */
export async function sendReplyNotice(openId: string, text: string, uuid: string): Promise<void> {
	await larkRequest<SendMessageResponse>('/im/v1/messages?receive_id_type=open_id', {
		method: 'POST',
		body: JSON.stringify({ receive_id: openId, msg_type: 'text', content: JSON.stringify({ text }), uuid }),
	});
}
