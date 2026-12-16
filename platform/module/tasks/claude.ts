import 'server-only';
import type { SkillOrigin } from '../../app/lib/skillOrigin.mjs';
import { dispatchAction } from '../agents/registry';
import { getChatForOperator, getTaskForChatOwner } from './registry';

const OPTIONS_TTL_MS = 30_000;

export interface ClaudeComposerCommand {
  name: string;
  description?: string;
  kind?: string;
  source?: string;
  dispatch?: 'claude';
  origin?: SkillOrigin;
}

interface ResourceLimits { maxCountPerTurn?: number; maxBytesPerResource?: number; acceptedMimeTypes?: string[] }
export interface ClaudeComposerModel { id: string; displayName?: string }
interface ClaudeOptions {
  expiresAt: number;
  commands: ClaudeComposerCommand[];
  skills: string[];
  plugins: string[];
  models: ClaudeComposerModel[];
  currentModel: string;
  efforts: string[];
  currentEffort: string;
  mentionKinds: string[];
  resourceKinds: string[];
  resourceLimits?: ResourceLimits;
}
// Command and Composer routes can live in different Next bundles.
const OPTIONS_KEY = Symbol.for('weacon.claude-composer-options');
const state = globalThis as typeof globalThis & {
  [OPTIONS_KEY]?: { cache: Map<string, ClaudeOptions>; requests: Map<string, symbol> };
};
const { cache: optionCache, requests: optionRequests } = state[OPTIONS_KEY] ??= { cache: new Map(), requests: new Map() };

export function invalidateClaudeOptions(agentId: string, chatId: string): void {
  for (const key of optionCache.keys()) {
    if (key.startsWith(`${agentId}:${chatId}:`)) optionCache.delete(key);
  }
  for (const key of optionRequests.keys()) {
    if (key.startsWith(`${agentId}:${chatId}:`)) optionRequests.delete(key);
  }
}

export async function getInteractiveChatContext(ssoId: string, chatId: string) {
  const chat = await getChatForOperator(ssoId, chatId, { allowSharedContinue: true });
  if (!chat) throw new Error('chat not found');
  const task = await getTaskForChatOwner(chat.owner_sso_id, chat.task_id);
  if (!task) throw new Error('task not found');
  return { chat, task };
}

export async function queryClaudeOptions(ssoId: string, chatId: string, cwdRepo?: string, cwdPath?: string) {
  const { chat, task } = await getInteractiveChatContext(ssoId, chatId);
  if (chat.provider !== 'claude-code') throw new Error('Claude chat not found');
  const selectedRepo = cwdRepo && task.repos.some((repo) => repo.name === cwdRepo) ? cwdRepo : undefined;
  const selectedPath = String(cwdPath ?? '.').trim() || '.';
  const cacheKey = `${task.agent_id}:${chat.chat_id}:${task.task_id}:${selectedRepo ?? ''}:${selectedPath}`;
  const cached = optionCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) return { chat, task, cwdRepo: selectedRepo, ...cached };

  const request = Symbol(cacheKey);
  optionRequests.set(cacheKey, request);
  try {
    const dispatch = await dispatchAction(task.agent_id, {
      type: 'task-chat-send',
      payload: {
        operation: 'options',
        taskId: task.task_id,
        chatId: chat.chat_id,
        sessionId: chat.session_id,
        cwdRepo: selectedRepo,
        cwdPath: selectedPath,
      },
    }, {
      // Agent runtime discovery intentionally allows its Claude subprocess up to
      // 10s. Keep the platform deadline above that ceiling, and do not let this
      // optional composer metadata probe poison the machine-wide circuit breaker.
      timeoutMs: 15_000,
      affectsCircuitBreaker: false,
    });
    const body = (dispatch.body ?? {}) as {
      ok?: boolean;
      result?: { commands?: ClaudeComposerCommand[]; skills?: string[]; plugins?: string[]; models?: ClaudeComposerModel[]; currentModel?: string; efforts?: string[]; currentEffort?: string; mentionKinds?: string[]; resourceKinds?: string[]; resourceLimits?: ResourceLimits };
      error?: string;
    };
    if (!dispatch.ok || body.ok !== true) throw new Error(body.error ?? `Claude options failed (status ${dispatch.status})`);
    const options = {
      expiresAt: Date.now() + OPTIONS_TTL_MS,
      commands: body.result?.commands ?? [],
      skills: body.result?.skills ?? [],
      plugins: body.result?.plugins ?? [],
      models: body.result?.models ?? [],
      currentModel: body.result?.currentModel ?? 'default',
      efforts: Array.isArray(body.result?.efforts) ? body.result.efforts.filter((value): value is string => typeof value === 'string') : [],
      currentEffort: typeof body.result?.currentEffort === 'string' ? body.result.currentEffort : 'default',
      mentionKinds: body.result?.mentionKinds ?? ['file'],
      resourceKinds: body.result?.resourceKinds ?? [],
      resourceLimits: body.result?.resourceLimits,
    };
    // A preference save may invalidate an optional probe while it is in flight.
    // Its response can finish, but must never repopulate the cache with old values.
    if (optionRequests.get(cacheKey) === request) optionCache.set(cacheKey, options);
    return { chat, task, cwdRepo: selectedRepo, ...options };
  } finally {
    if (optionRequests.get(cacheKey) === request) optionRequests.delete(cacheKey);
  }
}
