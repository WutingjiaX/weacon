import { inlineImagesWithoutResources } from './chatInlineImageResources.mjs';

/** Feed HTTP/storage acceptance into the same timeline as reliable callbacks. */
export function acceptUserMessage(events, receipt, receivedOrder) {
	if (receipt.delivery !== 'accepted' || (!receipt.text && !receipt.resources?.length)) return events;
	const index = events.findIndex((event) => event.stage === 'message-accepted' && event.payload?.messageId === receipt.messageId);
	const previous = events[index];
	const payload = { ...previous?.payload, messageId: receipt.messageId,
		text: receipt.text, ...(receipt.actor ? { actor: receipt.actor } : {}), ...(receipt.origin ? { origin: receipt.origin } : {}), resources: receipt.resources, mentions: receipt.mentions,
		...(receipt.nativeMessageId ? { nativeMessageId: receipt.nativeMessageId } : {}) };
	if (previous && JSON.stringify(previous.payload) === JSON.stringify(payload)) return events;
	const event = { ...previous, stage: 'message-accepted', payload,
		createdAt: previous?.createdAt ?? receipt.acceptedAt,
		receivedOrder: previous?.receivedOrder ?? receivedOrder };
	return index < 0 ? [...events, event] : events.map((item, at) => at === index ? event : item);
}

function aliases(value) {
	return [value.messageId, value.nativeMessageId, ...(value.nativeMessageIds ?? [])].filter((id) => typeof id === 'string' && id);
}

/** Accepted delivery is authoritative; text matching below only merges display sources. */
export function reconcileAcceptedUserMessages(messages, events) {
	const accepted = new Map();
	for (const event of events) {
		if (event.stage !== 'message-accepted' || typeof event.payload?.messageId !== 'string') continue;
		const previous = accepted.get(event.payload.messageId);
		accepted.set(event.payload.messageId, { ...previous, ...event.payload,
			createdAt: previous?.createdAt ?? event.createdAt,
			resources: event.payload.resources?.length ? event.payload.resources : previous?.resources ?? [],
			mentions: event.payload.mentions?.length ? event.payload.mentions : previous?.mentions ?? [] });
	}
	let result = messages;
	const claimed = new Set();
	for (const receipt of accepted.values()) {
		if (!receipt.text && !receipt.resources.length) continue;
		const ids = new Set(aliases(receipt));
		const matching = new Set();
		for (const message of result) {
			if (claimed.has(message.key) || (receipt.sessionId && message.threadId && receipt.sessionId !== message.threadId)) continue;
			if ((message.kind === 'user' || (message.kind === 'image' && message.role === 'user'))
				&& aliases(message).some((id) => ids.has(id))) matching.add(message);
		}
		const stableMatches = new Set(matching);
		// Older native snapshots lack IDs on canonical started records. Pair at
		// most one such record, never use this fallback to acknowledge a delivery.
		const legacy = result.filter((message) => {
			if (receipt.actor || receipt.origin || message.kind !== 'user' || claimed.has(message.key) || matching.has(message)) return false;
			if (receipt.sessionId && message.threadId && receipt.sessionId !== message.threadId) return false;
			if (aliases(message).length && receipt.nativeMessageId) return false;
			if (matching.size && aliases(message).length) return false;
			if (!message.native) return false;
			if (String(message.text ?? '').trim() !== String(receipt.text ?? '').trim()) return false;
			if (receipt.resources.length && message.resources?.length
				&& !receipt.resources.some((resource) => message.resources.some((item) => item.resourceId === resource.resourceId))) return false;
			if (!receipt.text && !receipt.resources.some((resource) => message.resources?.some((item) => item.resourceId === resource.resourceId))) return false;
			const delta = Math.abs(Date.parse(message.occurredAt) - Date.parse(receipt.createdAt));
			return Number.isFinite(delta) && delta <= 2_000;
		}).sort((left, right) => Math.abs(Date.parse(left.occurredAt) - Date.parse(receipt.createdAt))
			- Math.abs(Date.parse(right.occurredAt) - Date.parse(receipt.createdAt)))[0];
		if (legacy) matching.add(legacy);
		const first = result.find((message) => matching.has(message));
		// Native history explicitly reports current resource availability, including
		// an empty list. Cached receipts must not resurrect deleted image metadata.
		// The snapshot marker distinguishes validated history from live placeholders.
		const snapshots = [...stableMatches].filter((message) => message.nativeResourceSnapshot === true && Array.isArray(message.resources));
		const resourceSources = snapshots.length ? snapshots.flatMap((message) => message.resources)
			: [...matching].flatMap((message) => message.resources ?? []).concat(receipt.resources);
		const resources = [...new Map(resourceSources.map((resource) => [resource.resourceId, resource])).values()];
		const stableImages = [...stableMatches].flatMap((message) => message.images ?? []);
		const legacyImages = [...matching].filter((message) => !stableMatches.has(message)).flatMap((message) => message.images ?? []);
		const images = [...new Map(inlineImagesWithoutResources(stableImages, resources).concat(legacyImages)
			.map((image) => [image.dataUrl, image])).values()];
		const bubble = { ...first, key: `steering-user:${receipt.messageId}`, kind: 'user',
			clientMessageIds: [...new Set([receipt.messageId, ...[...matching].flatMap((message) => message.clientMessageIds ?? [])])],
			text: receipt.text ?? first?.text ?? '', resources, images,
			nativeResourceSnapshot: snapshots.length > 0,
			actor: receipt.actor ?? first?.actor,
			origin: first?.origin ?? receipt.origin,
			mentions: receipt.mentions.length ? receipt.mentions : first?.mentions ?? [],
			nativeMessageIds: [...new Set([...ids, ...[...matching].flatMap(aliases)])],
			occurredAt: receipt.createdAt ?? first?.occurredAt };
		claimed.add(bubble.key);
		if (first) {
			result = result.flatMap((message) => message === first ? [bubble] : matching.has(message) ? [] : [message]);
		} else {
			const at = result.findIndex((message) => message.occurredAt && receipt.createdAt && message.occurredAt > receipt.createdAt);
			const index = at < 0 ? result.length : at;
			result = [...result.slice(0, index), bubble, ...result.slice(index)];
		}
	}
	return result;
}
