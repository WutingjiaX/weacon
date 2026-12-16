/** Native item IDs group lifecycle events; client IDs link them to delivery receipts. */
export function appServerUserMessageIds(item) {
	return [...new Set([item?.nativeMessageId, item?.id, item?.messageId, item?.weaconMessageId,
		item?.clientUserMessageId, item?.client_user_message_id, item?.clientId]
		.filter((id) => typeof id === 'string' && id))];
}

/** Client/request aliases are distinct from provider-generated native item IDs. */
export function appServerUserClientMessageIds(item) {
	return [...new Set([item?.messageId, item?.weaconMessageId, item?.clientUserMessageId,
		item?.client_user_message_id, item?.clientId, item?.client_id]
		.filter((id) => typeof id === 'string' && id))];
}
