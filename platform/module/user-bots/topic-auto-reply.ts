export interface TopicAutoReplyConfig {
  topicAutoReplyEnabled: boolean;
  topicAutoReplyScope: 'all' | 'selected';
  topicAutoReplyChatIds: string[];
}

export function parseTopicAutoReplyConfig(value: Record<string, unknown>): TopicAutoReplyConfig | undefined {
  const keys = ['topicAutoReplyEnabled', 'topicAutoReplyScope', 'topicAutoReplyChatIds'];
  if (!keys.some((key) => Object.hasOwn(value, key))) return undefined;
  if (typeof value.topicAutoReplyEnabled !== 'boolean'
    || !['all', 'selected'].includes(String(value.topicAutoReplyScope))
    || !Array.isArray(value.topicAutoReplyChatIds)) throw new Error('话题群配置无效');
  const ids = value.topicAutoReplyChatIds;
  if (ids.length > 100 || ids.some((id) => typeof id !== 'string' || !/^oc_[A-Za-z0-9_-]{1,125}$/.test(id.trim()))) {
    throw new Error('请填写有效的群 ID（oc_ 开头），最多 100 个');
  }
  const chatIds = [...new Set((ids as string[]).map((id) => id.trim()))];
  if (value.topicAutoReplyScope === 'selected' && chatIds.length === 0) throw new Error('指定话题群时至少填写一个群 ID');
  return {
    topicAutoReplyEnabled: value.topicAutoReplyEnabled,
    topicAutoReplyScope: value.topicAutoReplyScope as 'all' | 'selected',
    topicAutoReplyChatIds: chatIds,
  };
}

export function storedTopicAutoReplyConfig(row: {
  topic_auto_reply_enabled?: number | boolean;
  topic_auto_reply_scope?: string;
  topic_auto_reply_chat_ids?: string | string[] | null;
}): TopicAutoReplyConfig {
  let ids: unknown = row.topic_auto_reply_chat_ids;
  try { if (typeof ids === 'string') ids = JSON.parse(ids); } catch { ids = []; }
  return {
    topicAutoReplyEnabled: Boolean(row.topic_auto_reply_enabled),
    topicAutoReplyScope: row.topic_auto_reply_scope === 'selected' ? 'selected' : 'all',
    topicAutoReplyChatIds: Array.isArray(ids) ? ids.filter((id): id is string => typeof id === 'string') : [],
  };
}

export function topicGroupEnabled(config: TopicAutoReplyConfig, chatId: string): boolean {
  return config.topicAutoReplyEnabled
    && (config.topicAutoReplyScope === 'all' || config.topicAutoReplyChatIds.includes(chatId));
}

export function isNewTopic(message: {
  messageId: string; threadId?: string; rootId?: string; replyToMessageId?: string;
}): boolean {
  return Boolean(message.messageId && message.threadId)
    && !message.replyToMessageId
    && (!message.rootId || message.rootId === message.messageId);
}


export function isTopicAutoReplyCandidate(config: TopicAutoReplyConfig, message: {
  chatType: string; chatId: string; messageId: string; mentionedBot: boolean; mentionAll: boolean;
  rootId?: string; replyToMessageId?: string;
}, senderType: string | undefined): boolean {
  return message.chatType === 'group' && (!message.mentionedBot || message.mentionAll)
    && senderType?.toLowerCase() === 'user' && topicGroupEnabled(config, message.chatId)
    && !message.replyToMessageId && (!message.rootId || message.rootId === message.messageId);
}
