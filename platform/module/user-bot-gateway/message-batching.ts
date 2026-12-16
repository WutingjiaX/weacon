import type { NormalizedMessage } from '@larksuiteoapi/node-sdk';
import { messageFileRefs, type NativeFileBatchMessage } from './resource-refs.ts';
import { parseBotMessageCommand } from './commands.ts';

type Handler = (message: NormalizedMessage) => Promise<void>;
interface Pending {
  messages: NormalizedMessage[];
  chars: number;
  isolateSender: boolean;
  authorizationKey?: string;
  timer?: ReturnType<typeof setTimeout>;
}

/** Match the SDK's legacy debounce only after the chat mode is known. */
export function createMessageBatcher(handle: Handler, onError: (error: unknown) => void, timings = { short: 600, long: 2000 }) {
  const pending = new Map<string, Pending>();
  const tails = new Map<string, Promise<void>>();
  let closed = false;
  function dispatch(message: NativeFileBatchMessage): Promise<void> {
    const previous = tails.get(message.chatId) ?? Promise.resolve();
    const next = previous.then(() => handle(message)).catch(onError);
    tails.set(message.chatId, next);
    void next.then(() => { if (tails.get(message.chatId) === next) tails.delete(message.chatId); });
    return next;
  }
  function flush(chatId: string): Promise<void> {
    const batch = pending.get(chatId);
    if (!batch) return tails.get(chatId) ?? Promise.resolve();
    pending.delete(chatId);
    clearTimeout(batch.timer);
    const last = batch.messages[batch.messages.length - 1];
    const fileAttachments = batch.messages.flatMap(messageFileRefs);
    const resources = new Map(batch.messages.flatMap((message) => message.resources).map((item) => [item.fileKey, item]));
    const mentions = new Map(batch.messages.flatMap((message) => message.mentions).map((item) => [item.openId ?? item.key, item]));
    return dispatch(batch.messages.length === 1 ? last : {
      ...last,
      ...(fileAttachments.length ? { weaconFileAttachments: fileAttachments } : {}),
      content: batch.messages.map((message) => message.content).filter(Boolean).join('\n\n'),
      resources: [...resources.values()], mentions: [...mentions.values()],
      mentionAll: batch.messages.some((message) => message.mentionAll),
      mentionedBot: batch.messages.some((message) => message.mentionedBot),
    });
  }
  return {
    async push(message: NormalizedMessage, mode: 'topic' | 'group' | 'p2p' | 'unknown', isolateSender = false, authorizationKey?: string): Promise<void> {
      if (closed) return;
      // Preserve the envelope ID. Never merge forwarded text into another sender request.
      if ((message.chatType === 'group' && message.rawContentType === 'merge_forward')
        || parseBotMessageCommand(message.content, message.chatType, message.resources.length > 0)) {
        await flush(message.chatId);
        await dispatch(message);
        return;
      }
      if (mode === 'topic' || mode === 'unknown') {
        // Preserve each message's identity even if a formerly regular group changed mode.
        const old = pending.get(message.chatId);
        if (old) {
          clearTimeout(old.timer);
          pending.delete(message.chatId);
          for (const item of old.messages) void dispatch(item);
        }
        await dispatch(message);
        return;
      }
      let previous: Pending | undefined;
      while ((previous = pending.get(message.chatId))
        && (previous.authorizationKey !== authorizationKey
          || ((isolateSender || previous.isolateSender || messageFileRefs(message).length > 0 || previous.messages.some((item) => messageFileRefs(item).length > 0))
            && previous.messages.some((item) => !item.senderId || !message.senderId || item.senderId !== message.senderId)))) {
        // Keep legacy text aggregation; only files and delegated senders require isolation.
        await flush(message.chatId);
      }
      const batch = pending.get(message.chatId) ?? { messages: [], chars: 0, isolateSender: false, authorizationKey };
      pending.set(message.chatId, batch);
      batch.isolateSender ||= isolateSender;
      batch.messages.push(message);
      batch.chars += message.content.length;
      clearTimeout(batch.timer);
      if (batch.messages.length >= 8 || batch.chars >= 4000) { void flush(message.chatId); return; }
      batch.timer = setTimeout(() => void flush(message.chatId), batch.chars >= 1000 ? timings.long : timings.short);
    },
    async close(): Promise<void> {
      closed = true;
      await Promise.all([...pending.keys()].map(flush));
      await Promise.all([...tails.values()]);
    },
  };
}
