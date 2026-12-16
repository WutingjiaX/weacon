import 'server-only';

import type { ChatProvider as Provider } from './providers';

interface RuntimeState {
	seen: Map<string, number>;
	answers: Map<string, { answer: string; updatedAt: number }>;
}

const KEY = Symbol.for('weacon.tasks.chat-callback-runtime');
type RuntimeGlobal = typeof globalThis & { [KEY]?: RuntimeState };
const TTL_MS = 60 * 60 * 1000;
const MAX_SEEN = 20_000;

function state(): RuntimeState {
	const root = globalThis as RuntimeGlobal;
	if (!root[KEY]) root[KEY] = { seen: new Map(), answers: new Map() };
	return root[KEY];
}

function record(value: unknown): Record<string, unknown> {
	return value != null && typeof value === 'object' ? (value as Record<string, unknown>) : {};
}

function finalCodexMessage(payload: unknown): string | null {
	const event = record(record(payload).event);
	const appServerItem = record(record(event.params).item);
	if (event.method === 'item/completed' && appServerItem.type === 'agentMessage') {
		const text = typeof appServerItem.text === 'string' ? appServerItem.text.trim() : '';
		if (text) return text;
	}
	const execItem = record(event.item);
	if (event.type === 'item.completed' && execItem.type === 'agent_message') {
		const text = typeof execItem.text === 'string' ? execItem.text.trim() : '';
		if (text) return text;
	}
	return null;
}

function finalClaudeMessage(payload: unknown): string | null {
	const body = record(payload);
	const batched = Array.isArray(body.events) ? body.events : [];
	for (let index = batched.length - 1; index >= 0; index -= 1) {
		const answer = finalClaudeStreamEvent(batched[index]);
		if (answer) return answer;
	}
	return finalClaudeStreamEvent(body.event);
}

function finalClaudeStreamEvent(value: unknown): string | null {
	const event = record(value);
	// Forwarded subagent text must never replace the parent answer used by the
	// completion notification.
	if (typeof event.parent_tool_use_id === 'string' && event.parent_tool_use_id) return null;
	if (event.type === 'result' && event.is_error !== true) {
		const result = typeof event.result === 'string' ? event.result.trim() : '';
		if (result) return result;
	}
	if (event.type === 'assistant') {
		const content = Array.isArray(record(event.message).content) ? record(event.message).content as unknown[] : [];
		for (let index = content.length - 1; index >= 0; index -= 1) {
			const part = record(content[index]);
			const text = part.type === 'text' && typeof part.text === 'string' ? part.text.trim() : '';
			if (text) return text;
		}
	}
	return null;
}

function prune(): void {
	const runtime = state();
	const cutoff = Date.now() - TTL_MS;
	for (const [key, timestamp] of runtime.seen) {
		if (timestamp >= cutoff && runtime.seen.size <= MAX_SEEN) break;
		runtime.seen.delete(key);
	}
	for (const [key, value] of runtime.answers) {
		if (value.updatedAt < cutoff) runtime.answers.delete(key);
	}
}

export function isDuplicateChatCallback(eventId: string | undefined): boolean {
	prune();
	return eventId ? state().seen.has(eventId) : false;
}

export function rememberChatCallback(eventId: string | undefined): void {
	if (!eventId) return;
	state().seen.set(eventId, Date.now());
	prune();
}

export function observeChatCallback(actionId: string | undefined, provider: Provider, type: string, payload: unknown): void {
	if (!actionId || type !== 'progress') return;
	const answer = provider === 'claude-code' ? finalClaudeMessage(payload) : finalCodexMessage(payload);
	if (answer) state().answers.set(actionId, { answer, updatedAt: Date.now() });
}

export async function waitForFinalChatAnswer(actionId: string): Promise<string | null> {
	for (const delayMs of [0, 150, 400, 800]) {
		if (delayMs) await new Promise((resolve) => setTimeout(resolve, delayMs));
		const answer = state().answers.get(actionId)?.answer;
		if (answer) return answer;
	}
	return null;
}

/** Replays for retired slots must be ACKed before any persisted or live side effect. */
export async function chatCallbackPolicy(chatId: string): Promise<{ accept: boolean; temporary: boolean }> {
	const { getChatById } = await import('./registry');
	const chat = chatId ? await getChatById(chatId) : null;
	if (!chat) return { accept: false, temporary: false };
	if (chat.chat_kind !== 'temporary-chat') return { accept: true, temporary: false };
	const { isCurrentTemporaryChat } = await import('./temporary-chat-store');
	return { accept: await isCurrentTemporaryChat(chatId), temporary: true };
}
