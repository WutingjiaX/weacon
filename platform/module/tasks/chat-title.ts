import 'server-only';
import { dispatchAction } from '../agents/registry';
import { publishChatEvent } from './bus';
import { normalizeChatTitle } from './chat-title-normalize.mjs';
import { completeChatTitleGeneration, failChatTitleGeneration, type ChatProvider } from './registry';

export async function generateChatTitle(input: {
  chatId: string;
  taskId: string;
  agentId: string;
  provider: ChatProvider;
  model?: string;
  modelProviderId?: string;
  text: string;
  actionId: string;
  prefix?: string;
  localSession?: import('../local-chats/types').LocalSessionLocator;
}): Promise<void> {
  try {
    // Personal API turns must not send a second prompt through global credentials.
    // Keep the reviewed source explicit and derive their title locally.
    const dispatched = input.provider === 'antigravity' || input.provider === 'dsh' || input.provider === 'codex' && input.model?.startsWith('weacon-api:')
      ? { ok: true, body: { result: { title: input.text } } }
      : await dispatchAction(input.agentId, {
      type: 'task-chat-title-generate',
      payload: {
        taskId: input.taskId,
        chatId: input.chatId,
        provider: input.provider,
        model: input.model,
        ...(input.provider === 'traex' && input.modelProviderId ? { modelProviderId: input.modelProviderId } : {}),
        ...(input.localSession ? { localSession: input.localSession } : {}),
        text: input.text,
      },
    }, { actionId: input.actionId, timeoutMs: 35_000, persist: false, affectsCircuitBreaker: false });
    const body = dispatched.body && typeof dispatched.body === 'object'
      ? dispatched.body as { result?: { title?: unknown }; error?: unknown }
      : {};
    const generatedTitle = dispatched.ok ? normalizeChatTitle(body.result?.title) : null;
    if (!generatedTitle) throw new Error(String(body.error ?? 'title provider returned an invalid name'));
    const title = input.prefix
      ? normalizeChatTitle(`${input.prefix.trim()} ${generatedTitle}`)
      : generatedTitle;
    if (!title) throw new Error('title prefix produced an invalid name');
    if (await completeChatTitleGeneration(input.chatId, input.actionId, title)) {
      publishChatEvent({ chatId: input.chatId, stage: 'chat-title-updated', payload: { title } });
    }
  } catch (error) {
    await failChatTitleGeneration(input.chatId, input.actionId).catch(() => undefined);
    console.warn('[weacon] chat title generation failed:', error instanceof Error ? error.message : error);
  }
}
