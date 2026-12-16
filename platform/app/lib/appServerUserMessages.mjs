import { isAgentInjectedUserMessage, isHiddenAppServerUserMessage } from './appServerMessageRole.mjs';
import { appServerUserMessageIds, appServerUserClientMessageIds } from './appServerUserMessageIds.mjs';
import { matchesDevboxTargetSubmission, parseDevboxTargetMessage } from './chatDevboxTarget.mjs';

const TRAEX_PROTOCOL = 'traex-app-server-v2';
const TRAEX_TURN_METADATA = new Set(['warning', 'configWarning', 'thread/tokenUsage/updated']);

function threadId(row) {
	const event = row.payload?.event;
	return event?.params?.threadId ?? event?.thread_id ?? row.payload?.sessionId;
}

function scope(row) {
	return threadId(row) ?? row.actionId;
}

function identity(row, item = row.payload) {
	const [id] = appServerUserMessageIds(item);
	const thread = scope(row);
	return typeof id === 'string' && id && thread ? JSON.stringify([thread, id]) : null;
}

function traexParentProgress(row) {
	const { protocol, native, sessionId, seq, event } = row.payload ?? {};
	if (row.stage !== 'progress' || protocol !== TRAEX_PROTOCOL || native === true
		|| !row.actionId || !sessionId || !Number.isSafeInteger(seq) || event?.params?.threadId !== sessionId) return undefined;
	return event;
}

function isTraexFirstInput(row, turnCallbacks) {
	const event = traexParentProgress(row);
	const turnId = event?.params?.turnId;
	const callbacks = turnCallbacks.get(row.actionId);
	if (!callbacks || typeof turnId !== 'string' || !turnId) return false;
	// A missing callback or an earlier input breaks the sequence. Only known
	// metadata callbacks can appear between turn start and its opening input.
	let seq = row.payload.seq - 1;
	let prior = callbacks.get(seq);
	while (prior && TRAEX_TURN_METADATA.has(prior.method) && prior.params.threadId === event.params.threadId
		&& (!prior.params.turnId || prior.params.turnId === turnId)) prior = callbacks.get(--seq);
	return prior?.method === 'turn/started' && prior.params.turn?.id === turnId
		&& prior.params.threadId === event.params.threadId;
}

export function isCanonicalUserStart(row) {
	const text = String(row.payload?.text ?? '').trim();
	return row.stage === 'started' && row.payload?.localSubmission !== true
		&& !isHiddenAppServerUserMessage(text)
		&& Boolean(text || row.payload?.resources?.length);
}

/** One projection for both bubbles and optimistic-message baselines. */
export function appServerUserMessageGroups(events) {
	const traexTurnCallbacks = new Map();
	for (const row of events) {
		const event = traexParentProgress(row);
		if (!event || (event.method !== 'turn/started' && !TRAEX_TURN_METADATA.has(event.method))) continue;
		const callbacks = traexTurnCallbacks.get(row.actionId) ?? new Map();
		callbacks.set(row.payload.seq, event);
		traexTurnCallbacks.set(row.actionId, callbacks);
	}
	const groups = new Map();
	for (const [index, row] of events.entries()) {
		if (row.stage !== 'progress') continue;
		const raw = row.payload?.event;
		const item = raw?.item ?? raw?.params?.item;
		if (!['userMessage', 'user_message'].includes(item?.type)) continue;
		const text = typeof item.text === 'string' ? item.text.trim() : (Array.isArray(item.content) ? item.content : [])
			.filter((part) => ['text', 'input_text', 'output_text'].includes(part?.type))
			.map((part) => part.text ?? '').join('\n').trim();
		if (isHiddenAppServerUserMessage(text) || isAgentInjectedUserMessage(text)) continue;
		const completed = ['item/completed', 'item.completed'].includes(raw.method ?? raw.type);
		const nativeKey = identity(row, item);
		const clientIds = [...new Set([item, raw, row.payload].flatMap(appServerUserClientMessageIds))];
		const traexFirstInput = Boolean(nativeKey) && isTraexFirstInput(row, traexTurnCallbacks);
		// Without an item ID there is no safe way to pair two lifecycle events.
		if (!nativeKey && !completed) continue;
		const key = nativeKey ?? JSON.stringify(['legacy-user', scope(row), row.actionId, row.callbackId ?? row.payload?.seq ?? index]);
		const previous = groups.get(key);
		if (previous) {
			previous.events.push(raw);
			previous.ids.push(...appServerUserMessageIds(item), ...appServerUserMessageIds(raw), ...appServerUserMessageIds(row.payload));
			previous.clientIds.push(...clientIds);
			if (text && (completed || !previous.completed)) previous.text = text;
			previous.completed ||= completed;
			previous.traexFirstInput ||= traexFirstInput;
			previous.occurredAt ??= row.createdAt;
		} else {
			groups.set(key, { key, nativeKey, row, text, completed, events: [raw], clientIds, traexFirstInput,
				ids: [...new Set([...appServerUserMessageIds(item), ...appServerUserMessageIds(raw), ...appServerUserMessageIds(row.payload)])],
				threadId: threadId(row), occurredAt: row.createdAt });
		}
	}
	const starts = events.filter((row) => isCanonicalUserStart(row)
		|| (row.payload?.localSubmission === true && row.payload?.steered !== true
			&& isCanonicalUserStart({ ...row, payload: { ...row.payload, localSubmission: false } })))
		.sort((left, right) => Number(left.payload.localSubmission === true) - Number(right.payload.localSubmission === true));
	const matched = new Set();
	const insertedIds = new Set(events.filter((row) => row.stage === 'message-accepted')
		.flatMap((row) => [row.payload?.messageId, row.payload?.nativeMessageId]).filter(Boolean));
	for (const group of groups.values()) {
		// Empty response rows may intentionally retain only image content in history.
		const hasImage = group.events.some((event) => {
			const content = (event.item ?? event.params?.item)?.content;
			return Array.isArray(content) && content.some((part) => ['input_image', 'image'].includes(part?.type));
		});
		if (!group.text && !hasImage) { groups.delete(group.key); continue; }
		// TraeX uses a separate native ID for the input that opens a turn.
		// The opening input can link the two IDs. Later inputs may be steers.
		const traexStart = group.traexFirstInput && !group.clientIds.length && !group.ids.some((id) => insertedIds.has(id))
			? starts.find((start) => !matched.has(start) && start.payload.localSubmission !== true
				&& start.payload.protocol === TRAEX_PROTOCOL && start.payload.native !== true && start.payload.seq === 0
				&& !start.payload.nativeMessageId && start.payload.sessionId === group.threadId && start.actionId === group.row.actionId)
			: undefined;
		let attributionMatched = Boolean(traexStart);
		const devboxTarget = parseDevboxTargetMessage(group.text);
		const source = traexStart ?? starts.find((start) => {
			if (matched.has(start)) return false;
			const startThread = threadId(start);
			if (startThread && group.threadId && startThread !== group.threadId) return false;
			const startKey = identity(start);
			if (startKey && group.nativeKey) {
				attributionMatched = (!startThread || !group.threadId || startThread === group.threadId)
					&& appServerUserMessageIds(start.payload).some((id) => group.ids.includes(id));
				if (attributionMatched) return true;
				// Old providers have native item IDs but cannot echo a client UUID.
				// Preserve their display-only attachment handoff; never actor identity.
				if (group.clientIds.length || !devboxTarget && start.payload.localSubmission !== true) return false;
			}
			if (group.ids.some((id) => insertedIds.has(id))) return false;
			if (devboxTarget) {
				const startTarget = parseDevboxTargetMessage(start.payload.text);
				return matchesDevboxTargetSubmission(devboxTarget, start.payload.messageId ?? start.actionId, start.payload.mentions)
					|| Boolean(startTarget && matchesDevboxTargetSubmission(devboxTarget, startTarget.messageId, startTarget.mentions));
			}
			// Old started/history records lack native IDs. Pair sources one-to-one,
			// never collapse separate native IDs just because their text is equal.
			if (!group.text || String(start.payload.text ?? '').trim() !== group.text) return false;
			if ((!startThread || !group.threadId) && start.actionId !== group.row.actionId) return false;
			if (start.actionId && start.actionId === group.row.actionId) return true;
			const left = Date.parse(start.createdAt);
			const right = Date.parse(group.occurredAt);
			return Number.isFinite(left) && Number.isFinite(right)
				? Math.abs(left - right) <= 2_000
				: Boolean(start.actionId && start.actionId === group.row.actionId);
		});
		// Carry attachments across optimistic/native handoff without counting the
		// optimistic event as a second canonical user message or a steer receipt.
		// Legacy text matching merges display sources only, never actor identity.
		group.attributionMatched = attributionMatched;
		group.canonical = source?.payload.localSubmission === true ? undefined : source;
		group.submission = source?.payload.localSubmission === true ? source : undefined;
		if (source) matched.add(source);
	}
	return [...groups.values()];
}

/** Share exactly the same explicit-ID source projection between visible
 * bubbles and optimistic baseline counts. Legacy text pairing never dedupes.
 */
export function redundantAppServerStarts(events, groups = appServerUserMessageGroups(events)) {
	const canonicalRows = new Set(groups.map((group) => group.canonical).filter(Boolean));
	const startsByIdentity = new Map();
	for (const row of events) {
		if (row.stage !== 'started' || row.payload?.localSubmission === true || typeof row.payload?.sessionId !== 'string') continue;
		for (const id of [row.payload.nativeMessageId, row.payload.messageId]) {
			if (typeof id !== 'string') continue;
			const key = JSON.stringify([row.payload.sessionId, id]);
			const sources = startsByIdentity.get(key) ?? new Set();
			sources.add(row); startsByIdentity.set(key, sources);
		}
	}
	const redundant = new Set();
	for (const group of groups) {
		if (!group.canonical || !group.attributionMatched || !group.threadId) continue;
		const sources = new Set(group.ids.flatMap((id) => [...(startsByIdentity.get(JSON.stringify([group.threadId, id])) ?? [])]));
		for (const row of sources) {
			if (row === group.canonical || canonicalRows.has(row)) continue;
			// Reused client aliases cannot merge different real native items.
			if (typeof row.payload.nativeMessageId === 'string' && !group.ids.includes(row.payload.nativeMessageId)) continue;
			if ([row.payload.nativeMessageId, row.payload.messageId].some((id) => typeof id === 'string' && group.ids.includes(id))) redundant.add(row);
		}
	}
	return redundant;
}
