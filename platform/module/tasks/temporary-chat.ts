import 'server-only';

import { dispatchAction } from '../agents/registry';
import { getChatById, getChatRuntimeSnapshot, type TaskRow, type TaskChatRow } from './registry';
import { CHAT_PROVIDERS } from './providers';
import {
  beginTemporaryChatReset, completeTemporaryChatReset, failTemporaryChatReset, getTemporaryChatSlot,
  TemporaryChatError, type TemporaryChatProvider, type TemporaryChatResetInput,
} from './temporary-chat-store';

const capabilityCache = new Map<string, { expiresAt: number; providers: Promise<TemporaryChatProvider[]> }>();

export async function temporaryChatProviders(agentId: string, fresh = false, byChat = false): Promise<TemporaryChatProvider[]> {
  const key = `${agentId}:${byChat}`;
  const cached = capabilityCache.get(key);
  if (!fresh && cached && cached.expiresAt > Date.now()) return cached.providers;
  if (capabilityCache.size >= 500) capabilityCache.clear();
  const providers = probeTemporaryChatProviders(agentId, byChat);
  const entry = { expiresAt: Date.now() + 15_000, providers };
  capabilityCache.set(key, entry);
  void providers.catch(() => { if (capabilityCache.get(key) === entry) capabilityCache.delete(key); });
  return providers;
}

async function probeTemporaryChatProviders(agentId: string, byChat: boolean): Promise<TemporaryChatProvider[]> {
  const reply = await dispatchAction(agentId, { type: 'aiagent-capabilities' },
    { persist: false, affectsCircuitBreaker: false, timeoutMs: 20_000 });
  const body = reply.body as { ok?: boolean; error?: string; result?: {
    temporaryChat?: number; temporaryChatByChat?: number; temporaryChatProviders?: string[];
    providers?: Record<string, { available?: boolean }>;
  } } | null;
  if (!reply.ok || body?.ok !== true) throw new TemporaryChatError(body?.error || '开发机暂不可用，请重连后重试', 503);
  if (body.result?.temporaryChat !== 1) return [];
  if (byChat && body.result.temporaryChatByChat !== 1) return [];
  return (byChat ? CHAT_PROVIDERS : ['claude-code', 'codex'] as const).filter((provider) =>
    body.result?.temporaryChatProviders?.includes(provider) && body.result.providers?.[provider]?.available === true);
}

export async function temporaryChatView(task: TaskRow, supportedProviders?: TemporaryChatProvider[], main?: TaskChatRow) {
  const slot = await getTemporaryChatSlot(task.task_id, main?.chat_id);
  const chat = slot?.chat_id ? await getChatById(slot.chat_id) : null;
  const runtime = chat ? await getChatRuntimeSnapshot(chat.chat_id) : null;
  return {
    ok: true,
    readOnly: !main || Boolean(task.archived_at || task.archive_job_id || ['deleting', 'delete_failed', 'archiving', 'archived'].includes(task.status)),
    ...(main ? { mainChat: { chatId: main.chat_id, provider: main.provider } } : {}),
    task: { taskId: task.task_id, name: task.name, repos: task.repos.map((repo) => repo.targetPath ?? repo.name), agentId: task.agent_id },
    chat: chat ? { chat_id: chat.chat_id, session_id: chat.session_id, provider: chat.provider,
      title: chat.title, running: runtime?.running ?? false, run_state: runtime?.run_state ?? 'idle' } : null,
    generation: Number(slot?.generation ?? 0), state: slot?.state ?? 'ready',
    resetRequestId: slot?.reset_request_id ?? undefined,
    pendingProvider: slot?.pending_provider ?? undefined,
    error: slot?.last_error ?? undefined,
    supportedProviders: supportedProviders ?? await temporaryChatProviders(task.agent_id, false, Boolean(main)),
  };
}

/** DB reservation and native reset are independently durable; retries keep the logical request identity. */
export async function resetTaskTemporaryChat(task: TaskRow, input: TemporaryChatResetInput, main?: TaskChatRow) {
  const providers = await temporaryChatProviders(task.agent_id, true, Boolean(input.mainChatId));
  if (!providers.includes(input.provider)) throw new TemporaryChatError('当前 Agent 不支持该临时对话，请升级 Agent 并确认 Provider 已安装');
  const slot = await beginTemporaryChatReset(input);
  // A lost HTTP response may be retried after the replacement was fully committed.
  if (slot.state === 'ready') return temporaryChatView(task, providers, main);
  try {
    const reply = await dispatchAction(task.agent_id, {
      type: 'chat-session-transfer',
      payload: { operation: 'reset-temporary', taskId: task.task_id, chatId: slot.pending_chat_id,
        provider: slot.pending_provider, requestId: input.requestId,
        temporaryChat: { generation: Number(slot.generation) + 1, ...(input.mainChatId ? { mainChatId: input.mainChatId } : {}) },
        previousChatId: slot.chat_id ?? undefined,
        previousGeneration: slot.chat_id ? Number(slot.generation) : undefined,
      },
    }, { timeoutMs: 60_000, persist: false });
    const body = reply.body as { ok?: boolean; error?: string; result?: { chatId?: string; generation?: number; mainChatId?: string; reset?: boolean } } | null;
    if (!reply.ok || body?.ok !== true || body.result?.reset !== true
      || body.result.chatId !== slot.pending_chat_id || Number(body.result.generation) !== Number(slot.generation) + 1
      || input.mainChatId && body.result.mainChatId !== input.mainChatId) {
      throw new TemporaryChatError(body?.error || '临时对话的新建结果待确认，请使用原请求重试', reply.status >= 500 ? 503 : 409);
    }
    await completeTemporaryChatReset(task.task_id, input.requestId, input.mainChatId);
  } catch (error) {
    await failTemporaryChatReset(task.task_id, input.requestId, error instanceof Error ? error.message : '临时对话重置失败', input.mainChatId);
    throw error;
  }
  return temporaryChatView(task, providers, main);
}

export function resetMainChatTemporary(task: TaskRow, main: TaskChatRow, input: { requestId: string; expectedGeneration: number }) {
  if (main.task_id !== task.task_id || !['task-chat', 'feature-chat'].includes(main.chat_kind)) {
    throw new TemporaryChatError('请选择当前工作区的主对话');
  }
  return resetTaskTemporaryChat(task, { ...input, taskId: task.task_id, mainChatId: main.chat_id, provider: main.provider }, main);
}
