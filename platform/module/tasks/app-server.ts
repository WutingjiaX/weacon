import 'server-only';
import { dispatchAction } from '../agents/registry';
import { getChatForOperator, getTaskForChatOwner, type ChatSettings } from './registry';
import { isAppServerProvider, providerAction } from './providers';

const OPTIONS_TTL_MS = 30_000;
interface ResourceLimits { maxCountPerTurn?: number; maxBytesPerResource?: number; acceptedMimeTypes?: string[] }
interface AppServerOptions {
  models: unknown[];
  skills: unknown[];
  resourceKinds: string[];
  resourceLimits?: ResourceLimits;
  defaultModel?: string;
  defaultModelProviderId?: string;
  defaultEffort?: string;
  currentModel?: string;
  currentEffort?: string;
}
const optionCache = new Map<string, { expiresAt: number; options: AppServerOptions }>();

export function chatSettings(value: unknown): ChatSettings {
  if (!value) return {};
  if (typeof value === 'string') {
    try {
      return JSON.parse(value) as ChatSettings;
    } catch {
      return {};
    }
  }
  return typeof value === 'object' ? value as ChatSettings : {};
}

export async function getInteractiveAppServerContext(ssoId: string, chatId: string) {
  const chat = await getChatForOperator(ssoId, chatId, { allowSharedContinue: true });
  if (!chat || !isAppServerProvider(chat.provider)) throw new Error('App-server chat not found');
  const task = await getTaskForChatOwner(chat.owner_sso_id, chat.task_id);
  if (!task) throw new Error('task not found');
  return { chat, task };
}

export async function queryAppServerOptions(ssoId: string, chatId: string, cwdRepo?: string, cwdPath?: string) {
  const { chat, task } = await getInteractiveAppServerContext(ssoId, chatId);
  const selectedRepo = cwdRepo && task.repos.some((repo) => repo.name === cwdRepo) ? cwdRepo : undefined;
  const selectedPath = String(cwdPath ?? '.').trim() || '.';
  const sessionScoped = ['codex', 'traex', 'antigravity'].includes(chat.provider);
  const cacheKey = `${chat.provider}:${task.agent_id}:${task.task_id}:${selectedRepo ?? ''}:${selectedPath}${sessionScoped ? `:${chat.chat_id}:${chat.session_id ?? ''}` : ''}`;
  const cached = optionCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) {
    return { chat, task, cwdRepo: selectedRepo, ...cached.options };
  }
  const dispatch = await dispatchAction(task.agent_id, {
    type: providerAction(chat.provider),
    payload: {
      operation: 'options',
      taskId: task.task_id,
      chatId: chat.chat_id,
      ...(sessionScoped ? { sessionId: chat.session_id } : {}),
      cwdRepo: selectedRepo,
      cwdPath: selectedPath,
    },
  });
  const body = (dispatch.body ?? {}) as { ok?: boolean; result?: Partial<AppServerOptions>; error?: string };
  if (!dispatch.ok || body.ok !== true) throw new Error(body.error ?? `Provider options failed (status ${dispatch.status})`);
  const options = {
    models: body.result?.models ?? [],
    skills: body.result?.skills ?? [],
    resourceKinds: body.result?.resourceKinds ?? [],
    resourceLimits: body.result?.resourceLimits,
    defaultModel: body.result?.defaultModel,
    defaultModelProviderId: body.result?.defaultModelProviderId,
    defaultEffort: body.result?.defaultEffort,
    currentModel: body.result?.currentModel,
    currentEffort: body.result?.currentEffort,
  };
  optionCache.set(cacheKey, { expiresAt: Date.now() + OPTIONS_TTL_MS, options });
  return { chat, task, cwdRepo: selectedRepo, ...options };
}
