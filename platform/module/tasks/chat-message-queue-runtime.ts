import {
  drainChatMessageQueue,
  listRecoverableChatQueueIds,
  recoverOrphanedRunningChatMessages,
} from './chat-message-queue';

import { listRecoverableSubagentMainIds } from './subagent-runs';
import { listRecoverableResumeMainIds } from './subagent-turns';
import { drainMainChat } from './subagent-inject';
import { retryPendingSubagentStops } from './subagent-injection-control';
import { listUnsettledChatDeliveries } from './chat-delivery-ledger';
import { queryChatSteering } from './chat-steering';
import { recoverAgentTaskDispatches } from './agent-task-dispatch';

const KEY = Symbol.for('weacon.chat-message-queue.runtime');
type QueueRuntimeGlobal = typeof globalThis & { [KEY]?: ReturnType<typeof setInterval> };

let recovering = false;
async function recoverChatMessageQueues(): Promise<void> {
  if (recovering) return;
  recovering = true;
  try {
    await retryPendingSubagentStops();
    for (const chatId of await listRecoverableSubagentMainIds()) void drainMainChat(chatId);
    for (const chatId of await listRecoverableResumeMainIds()) void drainMainChat(chatId);
    await recoverOrphanedRunningChatMessages();
    // Status queries only: never replay an uncertain steering command.
    const deliveries = await listUnsettledChatDeliveries(20).catch(() => []);
    await Promise.allSettled(deliveries.map((row) => queryChatSteering(row.owner_sso_id, row.chat_id, row.message_id)));
    await recoverAgentTaskDispatches().catch((error: unknown) => console.warn('[weacon-agent-task-dispatch] recovery failed', error instanceof Error ? error.name : 'unknown'));
    for (const chatId of await listRecoverableChatQueueIds()) void drainChatMessageQueue(chatId);
  } catch (error) {
    console.warn('[weacon-chat-message-queue] recovery failed:', error instanceof Error ? error.message : error);
  } finally { recovering = false; }
}

export function startChatMessageQueueRuntime(): void {
  const global = globalThis as QueueRuntimeGlobal;
  if (global[KEY]) return;
  void recoverChatMessageQueues();
  const timer = setInterval(() => void recoverChatMessageQueues(), 10_000);
  timer.unref?.();
  global[KEY] = timer;
}
