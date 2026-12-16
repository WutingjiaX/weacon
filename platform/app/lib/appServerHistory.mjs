export function mergeNativeHistoryFailures(nativeEvents, callbackEvents) {
	const represented = new Set(nativeEvents.filter((event) => event?.type === 'chat-failed'
		&& typeof event.action_id === 'string' && event.action_id).map((event) => event.action_id));
	// Projections already contain the original failure. A delivery-time duplicate
	// must not relocate it when the Platform and DevBox clocks differ.
	const failures = callbackEvents.filter((event) => event?.type === 'chat-failed'
		&& !represented.has(event.action_id));
	// Stopping Pi during retry backoff leaves the unsuccessful attempt as the
	// last native message. The explicit interruption still owns the outcome.
	const stopped = new Set(callbackEvents.filter((event) => event?.type === 'chat-failed'
		&& event.payload?.protocol === 'pi-rpc-v1' && event.payload.interrupted === true)
		.map((event) => event.action_id));
	const history = stopped.size ? nativeEvents.map((event) =>
		event?.type === 'chat-failed' && stopped.has(event.action_id)
			? { ...event, payload: { ...event.payload, interrupted: true, error: '当前对话已终止' } }
			: event) : nativeEvents;
	return [...history, ...failures].sort((left, right) => {
		const time = String(left?.created_at ?? '').localeCompare(String(right?.created_at ?? ''));
		if (time !== 0) return time;
		return Number(left?.id ?? 0) - Number(right?.id ?? 0);
	});
}

export function shouldPersistChatCallback(persistLegacyChat, stage) {
	return persistLegacyChat || stage === 'chat-failed';
}

export function appServerErrorText(error, fallback) {
	if (typeof error === 'string' && error.trim()) return error.trim();
	if (error && typeof error === 'object' && typeof error.message === 'string' && error.message.trim()) {
		return error.message.trim();
	}
	if (error != null) {
		try {
			return JSON.stringify(error, null, 2);
		} catch {
			return String(error);
		}
	}
	return fallback;
}
