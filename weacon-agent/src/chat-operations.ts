import { getAgentId } from './identity.js';
import type { ChatCreationContext } from './chat-creation-context.js';
import type { TaskContext } from './task-context.js';

export const CHAT_OPERATIONS = ['read', 'send', 'queue-add', 'queue-list', 'queue-cancel', 'stop', 'steer', 'inspect', 'receipt'] as const;
// Read preparation can include sequential cross-DevBox transfers, unlike status queries.
export const CHAT_READ_TIMEOUT_MS = 15 * 60_000;
export type ChatOperation = typeof CHAT_OPERATIONS[number];
export interface ChatOperationInput {
  operation: ChatOperation;
  chat: string;
  text?: string;
  requestId?: string;
  messageId?: string;
}
export interface ChatOperationResponse { statusCode: number; body: Record<string, unknown> }
export class ChatOperationError extends Error {
  constructor(readonly statusCode: number, message: string) { super(message); }
}

const ID = /^[a-zA-Z0-9_-]{1,64}$/;
const NATIVE_ID = /^[a-zA-Z0-9_-]{1,128}$/;
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
export const MAX_CHAT_TEXT_BYTES = 1024 * 1024;
export function isChatMutation(operation: ChatOperation): boolean {
  return !['read', 'queue-list', 'inspect', 'receipt'].includes(operation);
}

/** Parse native IDs and existing platform deep links. Never fetch the input URL. */
export function resolveChatTarget(target: string, weaconUrl: string): string {
  if (NATIVE_ID.test(target)) return target;
  let url: URL;
  let platform: URL;
  try { url = new URL(target); platform = new URL(weaconUrl); }
  catch { throw new ChatOperationError(400, '--chat must be a native session ID or a Weacon Chat URL'); }
  const base = platform.pathname.replace(/\/+$/, '');
  if (!['http:', 'https:'].includes(url.protocol) || url.origin !== platform.origin || url.username || url.password
    || ![`${base}/tasks`, `${base}/tasks/`, `${base}/requirements`, `${base}/requirements/`].includes(url.pathname)) {
    throw new ChatOperationError(400, 'Chat URL must belong to the connected Weacon platform and base path');
  }
  const ids = url.searchParams.getAll('chat');
  if (ids.length !== 1 || !ID.test(ids[0])) throw new ChatOperationError(400, 'Chat URL must contain one valid chat parameter');
  return ids[0];
}

export function validateChatOperationInput(value: unknown): ChatOperationInput {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new ChatOperationError(400, 'invalid chat operation');
  const body = value as Record<string, unknown>;
  if (Object.keys(body).some((key) => !['operation', 'chat', 'text', 'requestId', 'messageId'].includes(key))) {
    throw new ChatOperationError(400, 'unknown chat operation field');
  }
  if (!CHAT_OPERATIONS.includes(body.operation as ChatOperation)) throw new ChatOperationError(400, 'invalid chat operation');
  const operation = body.operation as ChatOperation;
  const chat = typeof body.chat === 'string' ? body.chat.trim() : '';
  if (!chat || chat.length > 8192) throw new ChatOperationError(400, 'chat is required');
  const usesText = ['send', 'queue-add', 'steer'].includes(operation);
  if (usesText && (typeof body.text !== 'string' || !body.text.trim() || Buffer.byteLength(body.text) > MAX_CHAT_TEXT_BYTES)) {
    throw new ChatOperationError(400, 'text must be non-empty and at most 1 MiB');
  }
  if (!usesText && body.text !== undefined) throw new ChatOperationError(400, 'this operation does not accept text');
  if (isChatMutation(operation) || operation === 'receipt') {
    if (typeof body.requestId !== 'string' || !UUID.test(body.requestId)) throw new ChatOperationError(400, 'requestId must be a UUID');
  } else if (body.requestId !== undefined) throw new ChatOperationError(400, 'this operation does not accept requestId');
  if (operation === 'queue-cancel') {
    if (typeof body.messageId !== 'string' || !/^[a-zA-Z0-9_:-]{1,64}$/.test(body.messageId)) throw new ChatOperationError(400, 'messageId is required');
  } else if (body.messageId !== undefined) throw new ChatOperationError(400, 'this operation does not accept messageId');
  return { operation, chat, ...(usesText ? { text: body.text as string } : {}),
    ...(typeof body.requestId === 'string' ? { requestId: body.requestId } : {}),
    ...(typeof body.messageId === 'string' ? { messageId: body.messageId } : {}) };
}

/** Called only after local authentication. Context is resolved by the resident Agent. */
export async function requestChatOperation(input: ChatOperationInput, context?: TaskContext, sourceTurn?: ChatCreationContext): Promise<ChatOperationResponse> {
  const weaconUrl = process.env.WEACON_URL;
  const auth = process.env.WEACON_AUTH;
  if (!weaconUrl || !auth) throw new ChatOperationError(503, 'weacon-agent is not connected to Weacon Platform');
  const request = validateChatOperationInput(input);
  const { chat, ...operation } = request;
  const chatId = resolveChatTarget(chat, weaconUrl);
  const nativeTarget = NATIVE_ID.test(chat);
  try {
    const signal = AbortSignal.timeout(request.operation === 'read' ? CHAT_READ_TIMEOUT_MS : 30_000);
    const payload = { ...operation, ...(nativeTarget ? { sessionId: chatId } : { chatId }), agentId: getAgentId(),
      ...(context ? { sourceContext: { taskId: context.taskId, provider: context.provider,
        ...(context.chatId ? { chatId: context.chatId } : {}) } } : {}) };
    const send = async (turn?: ChatCreationContext) => {
      const response = await fetch(`${weaconUrl.replace(/\/+$/, '')}/api/agents/chats/operations`, {
        method: 'POST', redirect: 'error',
        headers: { authorization: `Bearer ${auth}`, 'content-type': 'application/json' },
        body: JSON.stringify(turn ? { ...payload, sourceTurn: turn } : payload),
        signal,
      });
      const body: unknown = await response.json();
      if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('invalid Platform response');
      return { response, body: body as Record<string, unknown> };
    };
    let { response, body } = await send(sourceTurn);
    // This exact legacy response comes from input validation before any dispatch.
    if (sourceTurn && response.status === 400 && body.ok === false && body.error === 'unknown chat operation field'
      && Object.keys(body).length === 2) {
      ({ response, body } = await send());
    }
    if (request.operation === 'read' && response.ok && body.ok === true) {
      const { resolveChatReadContext } = await import('./chat-read-context.js');
      try {
        const result = body as { chatId?: unknown; sessions?: { sessionId?: unknown }[] };
        if (nativeTarget && (typeof result.chatId !== 'string' || !ID.test(result.chatId))) throw new Error('invalid resolved Chat identity');
        const resolvedId = nativeTarget ? result.chatId as string : chatId;
        if (nativeTarget && resolvedId !== chatId && result.sessions?.[0]?.sessionId !== chatId) throw new Error('Chat read returned a different native session');
        return { statusCode: response.status, body: await resolveChatReadContext(body, resolvedId) };
      }
      catch (error) { return { statusCode: 502, body: { ok: false, ...(nativeTarget ? { sessionId: chatId } : { chatId }),
        error: error instanceof Error ? error.message : 'Chat session paths are unavailable' } }; }
    }
    return { statusCode: response.status, body: { ...body,
      ...(request.requestId ? { requestId: request.requestId } : {}) } };
  } catch {
    // A failed HTTP exchange cannot prove a mutation was not received. Keep its receipt ID.
    return { statusCode: 502, body: { ok: false, status: isChatMutation(request.operation) ? 'unknown' : 'unavailable',
      error: isChatMutation(request.operation) ? 'Weacon Platform response unavailable; query the receipt before retrying'
        : 'Weacon Platform response unavailable; retry the read operation',
      ...(request.requestId ? { requestId: request.requestId } : {}), ...(nativeTarget ? { sessionId: chatId } : { chatId }) } };
  }
}
