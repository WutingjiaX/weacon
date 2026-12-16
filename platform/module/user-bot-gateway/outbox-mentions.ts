import type { Client } from '@larksuiteoapi/node-sdk';
import { renderCardMentions, type GroupMember } from './card-mentions.ts';

type MentionRow = {
  bot_id: number; feishu_chat_id: string; chat_type: string | null;
  card_kind: string; card_state: string;
};

async function loadGroupMembers(client: Client, chatId: string, deadline: number): Promise<GroupMember[]> {
  const members: GroupMember[] = [];
  const seenTokens = new Set<string>();
  let pageToken: string | undefined;
  do {
    if (Date.now() >= deadline) throw new Error('Group member lookup timed out');
    const response = await client.im.v1.chatMembers.get({
      path: { chat_id: chatId },
      params: { member_id_type: 'open_id', page_size: 100, page_token: pageToken },
    });
    if (response.code !== 0 || !response.data?.items || response.data.trigger_security_conf_limit) {
      throw new Error('Group member lookup failed or incomplete');
    }
    for (const item of response.data.items) {
      if (!item.name?.trim() || !item.member_id) throw new Error('Incomplete group member identity');
      members.push({ name: item.name.trim(), openId: item.member_id });
    }
    if (!response.data.has_more) return members;
    pageToken = response.data.page_token;
    if (!pageToken || seenTokens.has(pageToken)) throw new Error('Incomplete group member pagination');
    seenTokens.add(pageToken);
  } while (true);
}

async function loadGroupBots(client: Client, chatId: string): Promise<GroupMember[]> {
  // chatMembers.get filters out bots. The separate bots endpoint returns their
  // open IDs (not app IDs), using the same sending application's credentials.
  // Contract: official lark-cli schema im.chat.members.bots / --dry-run.
  const response: {
    code?: number;
    data?: {
      items?: Array<{ bot_name?: string; bot_id?: string }>;
      has_more?: boolean;
      trigger_security_conf_limit?: boolean;
    };
  } = await client.request({
    method: 'GET',
    url: `/open-apis/im/v1/chats/${encodeURIComponent(chatId)}/members/bots`,
  });
  if (response.code !== 0 || !Array.isArray(response.data?.items)
    || response.data.has_more || response.data.trigger_security_conf_limit) {
    throw new Error('Group bot lookup failed or incomplete');
  }
  return response.data.items.map((item) => {
    if (!item.bot_name?.trim() || !item.bot_id) throw new Error('Incomplete group bot identity');
    return { name: item.bot_name.trim(), openId: item.bot_id };
  });
}

export function createOutboxMentionRenderer(options: {
  now?: () => number; ttlMs?: number; maxEntries?: number; timeoutMs?: number;
} = {}) {
  const now = options.now ?? Date.now;
  const ttlMs = options.ttlMs ?? 5 * 60_000;
  const maxEntries = Math.max(1, options.maxEntries ?? 500);
  const timeoutMs = options.timeoutMs ?? 3_000;
  type Entry = { client: Client; expiresAt: number; promise: Promise<GroupMember[]> };
  const cache = new Map<string, Entry>();

  async function cachedMembers(client: Client, row: MentionRow): Promise<GroupMember[]> {
    const key = `${row.bot_id}:${row.feishu_chat_id}`;
    const cached = cache.get(key);
    if (cached?.client === client && cached.expiresAt > now()) return cached.promise;
    cache.delete(key);
    while (cache.size >= maxEntries) cache.delete(cache.keys().next().value!);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const promise = Promise.race([
      Promise.all([
        loadGroupMembers(client, row.feishu_chat_id, Date.now() + timeoutMs),
        loadGroupBots(client, row.feishu_chat_id),
      ]).then(([users, bots]) => [...users, ...bots]),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('Group member lookup timed out')), timeoutMs);
      }),
    ]).finally(() => clearTimeout(timer));
    const entry = { client, expiresAt: Number.POSITIVE_INFINITY, promise };
    cache.set(key, entry);
    try {
      const members = await promise;
      entry.expiresAt = now() + ttlMs;
      return members;
    } catch (error) {
      if (cache.get(key) === entry) cache.delete(key);
      throw error;
    }
  }

  return async (content: string, row: MentionRow, client: Client): Promise<string> => {
    if (row.card_kind !== 'turn' || row.card_state !== 'conclusion'
      || row.chat_type !== 'group' || !content.includes('@')) return content;
    try {
      return renderCardMentions(content, await cachedMembers(client, row)).content;
    } catch {
      // Member lookup must never fail the durable outbox or expose its content.
      console.warn('[weacon-user-bot-gateway] render mentions failed', {
        botId: row.bot_id, chatId: row.feishu_chat_id,
      });
      return content;
    }
  };
}
