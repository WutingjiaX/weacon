import { AsyncLocalStorage } from 'node:async_hooks';
import { randomBytes } from 'node:crypto';
import type { ActionRequest, ActionResult } from './actions/index.js';
import type { TaskContextProvider } from './task-context.js';

export const CHAT_CREATION_TOKEN_ENV = 'WEACON_CHAT_CREATION_TOKEN';
export const CHAT_TURN_TOKEN_HEADER = 'x-weacon-chat-turn-token';
export interface ChatCreationContext { taskId: string; chatId: string; provider: TaskContextProvider; actionId: string; messageId: string }
export type ChatTurnScope = 'owner' | 'creation' | 'orchestrator';
interface Turn {
  context: ChatCreationContext;
  ownerAuthorized: boolean;
  creationAuthorized: boolean;
  orchestratorAuthorized: boolean;
  token: string;
  expiresAt: number;
  expiry: NodeJS.Timeout;
}
const contexts = new Map<string, Turn>();
const active = new Map<string, Turn>();
const current = new AsyncLocalStorage<Turn>();
const ID = /^[A-Za-z0-9_-]{1,64}$/;
const providers: Record<string, TaskContextProvider> = {
  'task-chat-send': 'claude-code', 'task-chat-send-codex': 'codex', 'task-chat-send-traex': 'traex',
  'task-chat-send-pi': 'pi', 'task-chat-send-dsh': 'dsh', 'task-chat-send-antigravity': 'antigravity',
};

function remove(turn: Turn): void {
  clearTimeout(turn.expiry);
  contexts.delete(turn.token);
  if (active.get(turn.context.chatId) === turn) active.delete(turn.context.chatId);
}

export function revokeChatCreationTurn(chatId: string, actionId?: string): void {
  for (const turn of contexts.values()) {
    if (turn.context.chatId === chatId && (actionId === undefined || turn.context.actionId === actionId)) remove(turn);
  }
}

export function resolveChatCreationContext(token: string, scope: ChatTurnScope = 'owner'): ChatCreationContext | undefined {
  const turn = contexts.get(token);
  if (!turn || active.get(turn.context.chatId) !== turn || turn.expiresAt <= Date.now()) return;
  if (turn.ownerAuthorized || scope === 'creation' && turn.creationAuthorized || scope === 'orchestrator' && turn.orchestratorAuthorized) {
    return turn.context;
  }
}

export function chatCreationTurnConfigured(): boolean {
  const turn = current.getStore();
  return Boolean(turn && (resolveChatCreationContext(turn.token, 'creation') || resolveChatCreationContext(turn.token, 'orchestrator')));
}

/** Called after a provider reserves this Chat for an ordinary turn. */
export function admitChatCreationTurn(chatId: string, actionId?: string): void {
  const turn = current.getStore();
  const admitted = turn?.context.chatId === chatId && turn.context.actionId === actionId
    && contexts.get(turn.token) === turn ? turn : undefined;
  const previous = active.get(chatId);
  if (previous && previous !== admitted) remove(previous);
  if (admitted) active.set(chatId, admitted);
}

/** Internal association for contexts allocated before the provider admits the turn. */
export function chatCreationTurnToken(taskId: string, provider: TaskContextProvider, chatId?: string): string | undefined {
  const turn = current.getStore();
  if (turn?.context.taskId === taskId && turn.context.provider === provider && turn.context.chatId === chatId) return turn.token;
}

export function chatCreationEnv(taskId: string, provider: TaskContextProvider, chatId?: string): NodeJS.ProcessEnv {
  const token = chatCreationTurnToken(taskId, provider, chatId);
  return token && (resolveChatCreationContext(token, 'creation') || resolveChatCreationContext(token, 'orchestrator'))
    ? { [CHAT_CREATION_TOKEN_ENV]: token } : {};
}

export async function withChatCreationTurn(request: ActionRequest, dispatch: () => Promise<ActionResult>): Promise<ActionResult> {
  const provider = providers[request.type];
  const payload = request.payload as Record<string, unknown> | undefined;
  if (!provider || !payload) return dispatch();
  const { actionId } = request;
  const { taskId, chatId, messageId, operation, command } = payload;
  if (typeof chatId !== 'string' || !ID.test(chatId)) return dispatch();
  const ordinaryTurn = operation === undefined || operation === 'turn';
  // A control input may have a different actor from the original prompt.
  if (['steer', 'answer', 'answer-interaction'].includes(String(operation))
    || operation === 'command' && command === 'stop') revokeChatCreationTurn(chatId);
  const ownerAuthorized = payload.chatCreationContext === 1;
  const orchestratorAuthorized = payload.orchestratorTurnContext === 1;
  // The authenticated @Agent queue dispatch uses the child's Chat ID as its first message ID.
  // Result injections into the main Chat also use agentMentionTurn, without that first-message identity.
  const agentMentionFirstTurn = payload.agentMentionTurn === true && payload.resume === false
    && payload.subagentInjectionId === actionId && messageId === chatId;
  if ((!ownerAuthorized && !agentMentionFirstTurn && !orchestratorAuthorized) || !ordinaryTurn
    || typeof taskId !== 'string' || !ID.test(taskId) || !actionId || !ID.test(actionId)
    || typeof messageId !== 'string' || !ID.test(messageId)) return dispatch();
  const ttl = 4 * 60 * 60 * 1000;
  const turn: Turn = {
    context: { taskId, chatId, provider, actionId, messageId },
    ownerAuthorized,
    creationAuthorized: agentMentionFirstTurn,
    orchestratorAuthorized,
    token: randomBytes(32).toString('base64url'),
    expiresAt: Date.now() + ttl,
    expiry: setTimeout(() => remove(turn), ttl).unref(),
  };
  contexts.set(turn.token, turn);
  try {
    const result = await current.run(turn, dispatch);
    // Only a newly admitted ordinary turn may continue using its credential.
    if (!result.ok || (result.result as { duplicate?: boolean } | undefined)?.duplicate) remove(turn);
    return result;
  } catch (error) {
    remove(turn);
    throw error;
  }
}
