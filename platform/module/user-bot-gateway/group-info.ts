import { isNewTopic } from '../user-bots/topic-auto-reply.ts';
import type { Client } from '@larksuiteoapi/node-sdk';

export interface GroupInfo {
  name?: string;
  description?: string;
  /** Effective conversation mode, including group chats using thread messages. */
  chatMode: 'group' | 'topic' | 'p2p';
}
const caches = new WeakMap<Client, Map<string, { expires: number; promise: Promise<GroupInfo> }>>();

/** Cache per authenticated client so app-scoped identities never leak across Bots. */
export function getGroupInfo(client: Client, chatId: string): Promise<GroupInfo> {
  let cache = caches.get(client);
  if (!cache) { cache = new Map(); caches.set(client, cache); }
  const existing = cache.get(chatId);
  if (existing && existing.expires > Date.now()) return existing.promise;
  const entries = cache;
  const promise = (async (): Promise<GroupInfo> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const response = await Promise.race([
        client.im.v1.chat.get({ path: { chat_id: chatId } }),
        new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('获取群模式超时')), 3000); }),
      ]);
      const mode = response.data?.chat_mode;
      if (response.code || (mode !== 'group' && mode !== 'topic' && mode !== 'p2p')) {
        throw new Error('无法确认飞书群模式，请检查群信息读取权限');
      }
      // Groups switched to topic mode retain chat_mode=group in Feishu.
      // Normalize here so ingress, history, setup cards and replies agree.
      const chatMode = mode === 'group' && response.data?.group_message_type === 'thread' ? 'topic' : mode;
      return { chatMode, name: response.data?.name, description: response.data?.description };
    } finally { clearTimeout(timer); }
  })();
  if (entries.size >= 500) entries.delete(entries.keys().next().value!);
  entries.set(chatId, { expires: Date.now() + 5 * 60_000, promise });
  void promise.catch(() => { if (entries.get(chatId)?.promise === promise) entries.delete(chatId); });
  return promise;
}

/** Some receive events omit thread_id; confirm the root using message.get. */
export async function resolveTopicRoot(client: Client, message: {
  messageId: string; chatId: string; threadId?: string; rootId?: string; replyToMessageId?: string;
}): Promise<string | null> {
  if (message.replyToMessageId || (message.rootId && message.rootId !== message.messageId)) return null;
  if (isNewTopic(message)) return message.threadId!;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const response = await Promise.race([
      client.im.v1.message.get({ path: { message_id: message.messageId } }),
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('查询话题首帖超时')), 3000); }),
    ]);
    const item = response.data?.items?.find((item) => item.message_id === message.messageId);
    if (response.code || !item) throw new Error('暂时无法读取话题首帖');
    if (item.chat_id !== message.chatId) return null;
    return isNewTopic({ messageId: item.message_id!, rootId: item.root_id,
      replyToMessageId: item.parent_id, threadId: item.thread_id }) ? item.thread_id! : null;
  } finally { clearTimeout(timer); }
}
