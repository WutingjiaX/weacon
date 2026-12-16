export interface CardMessageRequest {
	query: URLSearchParams;
	body: {
		receive_id: string;
		msg_type: 'interactive';
		content: string;
		uuid?: string;
	};
}

export function buildCardMessageRequest(
	receiveId: string,
	receiveIdType: 'open_id' | 'chat_id',
	card: Record<string, unknown>,
	idempotencyKey?: string,
): CardMessageRequest {
	return {
		query: new URLSearchParams({ receive_id_type: receiveIdType }),
		body: {
			receive_id: receiveId,
			msg_type: 'interactive',
			content: JSON.stringify(card),
			...(idempotencyKey ? { uuid: idempotencyKey.slice(0, 50) } : {}),
		},
	};
}
