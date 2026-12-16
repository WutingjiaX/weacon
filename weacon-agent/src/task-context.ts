import crypto from 'node:crypto';
import { botContextRuntime } from './bot-context-runtime.js';
import { chatCreationEnv, revokeChatCreationTurn } from './chat-creation-context.js';

export const TASK_CONTEXT_PROVIDERS = ['claude-code', 'codex', 'traex', 'pi', 'dsh', 'antigravity'] as const;
export type TaskContextProvider = typeof TASK_CONTEXT_PROVIDERS[number];

export function isTaskContextProvider(value: unknown): value is TaskContextProvider {
  return typeof value === 'string' && TASK_CONTEXT_PROVIDERS.includes(value as TaskContextProvider);
}

export interface TaskContext {
  taskId: string;
  provider: TaskContextProvider;
  chatId?: string;
  botContextTurnId?: string;
  subagentPermissions?: { fullAccess: boolean; settings: Record<string, unknown> };
  subagentTurnToken?: string;
}

const contexts = new Map<string, TaskContext>();
const tokensByContext = new Map<string, string>();

export function taskContextEnv(taskId: string, provider: TaskContextProvider, chatId?: string, fresh = false): NodeJS.ProcessEnv {
  const botContextTurnId = botContextRuntime({ taskId, provider, chatId })?.turnId;
  const key = `${provider}\0${taskId}\0${chatId ?? ''}${botContextTurnId ? `\0${botContextTurnId}` : ''}`;
  let token = fresh ? undefined : tokensByContext.get(key);
  if (!token) {
    token = crypto.randomBytes(32).toString('base64url');
    if (!fresh) tokensByContext.set(key, token);
    contexts.set(token, { taskId, provider, ...(chatId ? { chatId } : {}), ...(botContextTurnId ? { botContextTurnId } : {}) });
  }
  const localUrl = process.env.WEACON_AGENT_LOCAL_URL;
  return localUrl ? { WEACON_AGENT_LOCAL_URL: localUrl, WEACON_TASK_CONTEXT_TOKEN: token, ...chatCreationEnv(taskId, provider, chatId) } : {};
}

export function setSubagentPermissions(token: string, permissions: NonNullable<TaskContext['subagentPermissions']>, turnToken?: string): void {
  const context = contexts.get(token);
  if (context) {
    context.subagentPermissions = permissions;
    if (turnToken) context.subagentTurnToken = turnToken;
  }
}

export function resolveTaskContext(token: string): TaskContext | null {
  return contexts.get(token) ?? null;
}

export function revokeTaskContext(token: string): void {
  contexts.delete(token);
  for (const [key, value] of tokensByContext) {
    if (value === token) tokensByContext.delete(key);
  }
}

export function clearTaskContexts(): void {
  contexts.clear();
  tokensByContext.clear();
}

/** Retired temporary chats must lose all broker identities, including fresh turn tokens. */
export function revokeChatTaskContexts(taskId: string, chatId: string): void {
  revokeChatCreationTurn(chatId);
  for (const [token, context] of contexts) {
    if (context.taskId === taskId && context.chatId === chatId) revokeTaskContext(token);
  }
}
