import { appServerUserMessageGroups, isCanonicalUserStart, redundantAppServerStarts } from './appServerUserMessages.mjs';
import { reconcileAcceptedUserMessages } from './acceptedUserMessages.mjs';
import { appServerUserClientMessageIds } from './appServerUserMessageIds.mjs';
import { matchesDevboxTargetSubmission, parseDevboxTargetMessage } from './chatDevboxTarget.mjs';

export function canonicalUserCount(messages) {
	return messages.filter((message) => message?.kind === 'user').length;
}

function canonicalUserProjection(events) {
	const ordered = [...events].sort(compareChatEvents);
	const groups = appServerUserMessageGroups(ordered);
	const redundant = redundantAppServerStarts(ordered, groups);
	const canonical = new Map(groups.filter((group) => group.canonical).map((group) => [group.canonical, group]));
	const order = new Map(ordered.map((row, index) => [row, index]));
	const starts = ordered.filter((event) => isCanonicalUserStart(event) && !redundant.has(event)).map((event, index) => ({
		key: `start:${index}`, kind: 'user', text: String(event.payload.text ?? '').trim(),
		actionId: event.actionId, clientMessageIds: [...new Set([...appServerUserClientMessageIds(event.payload), ...(canonical.get(event)?.clientIds ?? [])])], sourceOrder: order.get(event),
		resources: event.payload.resources, occurredAt: event.createdAt,
		threadId: event.payload.sessionId, native: event.payload.native === true,
		nativeMessageIds: canonical.get(event)?.ids
			?? [event.payload.nativeMessageId, event.payload.messageId].filter(Boolean),
	}));
	const native = groups.filter((group) => !group.canonical).map((group) => ({
		key: group.key, kind: 'user', text: group.text, occurredAt: group.occurredAt,
		actionId: group.row.actionId, clientMessageIds: group.clientIds, sourceOrder: order.get(group.row),
		threadId: group.threadId, native: true, nativeMessageIds: group.ids.filter(Boolean),
	}));
	return reconcileAcceptedUserMessages([...starts, ...native].sort((left, right) => left.sourceOrder - right.sourceOrder), ordered);
}

export function canonicalUserEventCount(events) {
	return canonicalUserProjection(events).length;
}

/** Exact acknowledgement first; only newly added legacy inputs without client
 * aliases retain the old count fallback. An identified C never confirms B.
 */
export function confirmedPendingUser(pending, messages) {
	const baseline = Number(pending.baselineUserCount);
	if (!Number.isSafeInteger(baseline) || baseline < 0) return false;
	const users = messages.filter((message) => message?.kind === 'user' && message.localSubmission !== true);
	if (pending.requestId && users.some((message) => message.actionId === pending.requestId
		|| (message.nativeMessageIds ?? []).includes(pending.requestId)
		|| (message.clientMessageIds ?? []).includes(pending.requestId))) return true;
	if (Array.isArray(pending.mentions) && pending.mentions.some((mention) => mention?.kind === 'devbox')) {
		return users.slice(baseline).some((message) => matchesDevboxTargetSubmission(
			parseDevboxTargetMessage(message.text), pending.requestId, pending.mentions));
	}
	return users.slice(baseline).some((message) => !(message.clientMessageIds?.length));
}

/** Native history supersedes an optimistic/live started event once its user-turn baseline advances. */
export function isConfirmedLocalSubmission(event, events) {
	if (event?.stage !== 'started' || event.payload?.localSubmission !== true) return false;
	const baseline = Number(event.payload?.baselineUserCount);
	if (!Number.isSafeInteger(baseline) || baseline < 0) return false;
	const groups = appServerUserMessageGroups(events);
	if (groups.some((group) => group.submission === event && (group.attributionMatched || !event.payload.messageId))) return true;
	// An accepted insertion is visible immediately, but cannot acknowledge a
	// different ordinary send before its native user record arrives.
	return confirmedPendingUser({ requestId: event.payload.messageId ?? event.actionId, baselineUserCount: baseline, mentions: event.payload.mentions },
		canonicalUserProjection(events.filter((row) => row.stage !== 'message-accepted')));
}

/** Show an accepted same-turn steer immediately until native history confirms it. */
export function steeredUserEvent({ requestId, text, resources, mentions, baselineUserCount, receivedOrder, createdAt }) {
	return {
		actionId: requestId,
		createdAt,
		receivedOrder,
		stage: 'started',
		payload: {
			seq: 0,
			text,
			resources,
			...(mentions ? { mentions } : {}),
			localSubmission: true,
			steered: true,
			baselineUserCount,
		},
	};
}

/** Live started must replace its optimistic event, while native turns sharing a session action id remain distinct. */
export function startedEventIdentity(event) {
	if (event?.stage !== 'started' || !event.actionId) return null;
	return `turn-start:${event.actionId}:${event.payload?.seq ?? 0}`;
}

/** Provider seq is authoritative within one turn and must beat cross-device clocks. */
export function compareChatEvents(left, right) {
	if (left?.actionId && left.actionId === right?.actionId) {
		const seqDiff = (left.payload?.seq ?? Number.MAX_SAFE_INTEGER)
			- (right.payload?.seq ?? Number.MAX_SAFE_INTEGER);
		if (seqDiff !== 0) return seqDiff;
	}
	if (left?.callbackId != null && right?.callbackId != null && left.callbackId !== right.callbackId) {
		return left.callbackId - right.callbackId;
	}
	if (left?.createdAt && right?.createdAt && left.createdAt !== right.createdAt) {
		return left.createdAt.localeCompare(right.createdAt);
	}
	return (left?.receivedOrder ?? 0) - (right?.receivedOrder ?? 0);
}

/**
 * A pending turn is canonical only after history contains one more user turn
 * than existed when it was submitted. This is independent of prompt text, so
 * repeated prompts and provider-side mention transformations are safe.
 */
export function reconcilePendingUsers(pending, messages) {
	return pending.filter((message) => !confirmedPendingUser(message, messages));
}

/** Remove only the optimistic message acknowledged by this live started event. */
export function acknowledgePendingUser(pending, actionId, payload) {
	const id = String(actionId ?? '').trim();
	const hasCanonicalUser = String(payload?.text ?? '').trim()
		|| (Array.isArray(payload?.resources) && payload.resources.length > 0);
	if (!id || !hasCanonicalUser) return pending;
	return pending.filter((message) => message.requestId !== id);
}

/** A synchronous dispatch failure may remove only its own optimistic message. */
export function removePendingUser(pending, requestId) {
	return pending.filter((message) => message.requestId !== requestId);
}

/** Keep an asynchronously rejected prompt visible, but stop showing it as sending. */
export function failPendingUser(pending, requestId) {
	const id = String(requestId ?? '').trim();
	if (!id) return pending;
	return pending.map((message) => message.requestId === id ? { ...message, status: 'failed' } : message);
}
