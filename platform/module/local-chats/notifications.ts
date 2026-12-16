import 'server-only';
import { notifyAntigravityTurnComplete, notifyClaudeTurnComplete, notifyCodexTurnComplete, notifyDshTurnComplete,
  notifyTraexTurnComplete, notifyPiTurnComplete } from '../bot/chat-notifier';
import { identityKey } from './protocol';
import type { LocalChatEvent, LocalProvider } from './types';

const notifiers: Partial<Record<LocalProvider, typeof notifyClaudeTurnComplete>> = {
  'claude-code': notifyClaudeTurnComplete, codex: notifyCodexTurnComplete, traex: notifyTraexTurnComplete, pi: notifyPiTurnComplete,
  dsh: notifyDshTurnComplete, antigravity: notifyAntigravityTurnComplete,
};

/** Use exactly the managed Chat completion notifier and its existing send/retry rules. */
export async function notifyLocalCompletion(chatId: string, event: LocalChatEvent, localPromptRelayReady = false, desktopOnly = false): Promise<void> {
  if (!event.completion) return;
  const notificationId = identityKey('local-chat-completion', chatId, event.completion.id).slice(0, 40);
  if (localPromptRelayReady && (event.provider === 'dsh' || event.provider === 'antigravity')) {
    const notify = event.provider === 'dsh' ? notifyDshTurnComplete : notifyAntigravityTurnComplete;
    await notify(chatId, notificationId, event.completion.answer, true, true);
    return;
  }
  if (desktopOnly && event.provider === 'codex') {
    await notifyCodexTurnComplete(chatId, notificationId, event.completion.answer, true, true);
    return;
  }
  await notifiers[event.provider]?.(chatId, notificationId, event.completion.answer);
}
