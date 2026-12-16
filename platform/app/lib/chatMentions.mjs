export const SELF_CHAT_REFERENCE_ERROR = '不能在会话中引用自身';

export class ChatMentionValidationError extends Error {
  constructor() {
    super(SELF_CHAT_REFERENCE_ERROR);
    this.code = 'CHAT_SELF_REFERENCE';
    this.status = 400;
  }
}

/** Match the whole token, not a prefix of another ID or an embedded URL. */
function hasMentionToken(text, token, user = false) {
  let start = text.indexOf(token);
  while (start !== -1) {
    const before = text[start - 1] ?? '';
    const after = text[start + token.length] ?? '';
    if (!/[\w@:/-]/.test(before) && !(user ? /[\w@/.-]/ : /[\w@/-]/).test(after)) return true;
    start = text.indexOf(token, start + token.length);
  }
  return false;
}

export function hasChatMentionToken(text, chatId) {
  return Boolean(chatId) && hasMentionToken(text, `@chat:${chatId}`);
}

export function hasUserMentionToken(text, userId) {
  return Boolean(userId) && hasMentionToken(text, `@user:${userId}`, true);
}

export function agentMentionToken(mention) {
  return mention.agentScope === 'team'
    ? `@agent:team:${mention.teamId}:${mention.agentConfigId}`
    : `@agent:personal:${mention.agentConfigId}`;
}

const DEVBOX_TARGET_ID = /^[A-Za-z0-9_-]{1,64}$/;

export function devboxMentionToken({ devboxId, taskId }) {
  return `@devbox:${devboxId}${taskId === undefined ? '' : `:task:${taskId}`}`;
}

function validDevboxId(id) { return typeof id === 'string' && DEVBOX_TARGET_ID.test(id); }

export function devboxMentionRange(text, mention) {
  if (mention?.kind !== 'devbox' || !validDevboxId(mention.devboxId) ||
      (mention.taskId !== undefined && !validDevboxId(mention.taskId))) return null;
  const token = devboxMentionToken(mention);
  if (mention.token !== token) return null;
  let match = null;
  for (let from = text.indexOf(token); from !== -1; from = text.indexOf(token, from + token.length)) {
    const to = from + token.length;
    if (/[\w@:/-]/.test(text[from - 1] ?? '') || /[\w@:/.-]/.test(text[to] ?? '')) continue;
    if (match) return null;
    match = { from, to };
  }
  return match;
}

export function isDevboxCreateDraft(text, mentions) {
  const targets = mentions.filter((mention) => mention.kind === 'devbox');
  return targets.length === 1 && text.trim() === targets[0].token && Boolean(devboxMentionRange(text, targets[0]));
}

export function devboxMentionDisplayLabel(mention, createsChat) {
  return `${createsChat ? '新建 Chat · ' : ''}@${mention.label}`;
}

export function agentMentionDisplayText(text, mentions) {
  for (const mention of mentions) {
    if (mention.kind !== 'agent' || !mention.label || mention.token !== agentMentionToken(mention)) continue;
    let cursor = 0;
    while ((cursor = text.indexOf(mention.token, cursor)) !== -1) {
      const before = text[cursor - 1] ?? '';
      const after = text[cursor + mention.token.length] ?? '';
      if (!/[\w@:/-]/.test(before) && !/[\w@/.-]/.test(after)) {
        const label = `@${mention.label}`;
        text = `${text.slice(0, cursor)}${label}${text.slice(cursor + mention.token.length)}`;
        cursor += label.length;
      } else cursor += mention.token.length;
    }
  }
  return text;
}

/** Only metadata-backed references become UI tags. Names are a fallback for normalized native history. */
export function agentMentionRanges(text, mentions, displayNames = false) {
  const valid = [...new Map(mentions.filter((item) => item?.kind === 'agent' && item.label
    && item.token === agentMentionToken(item)).map((item) => [item.token, item])).values()];
  const hasRawReferences = valid.some((item) => hasMentionToken(text, item.token, true));
  const ranges = [];
  for (const mention of valid) {
    const names = [mention.token];
    // A historical name shared by different identities cannot safely identify either Agent.
    if (displayNames && !hasRawReferences && valid.filter((item) => item.label === mention.label).length === 1) names.push(`@${mention.label}`);
    for (const token of names) {
      let from = text.indexOf(token);
      while (from !== -1) {
        if (!/[\w@:/-]/.test(text[from - 1] ?? '') && !/[\w@/.-]/.test(text[from + token.length] ?? '')) {
          ranges.push({ from, to: from + token.length, mention });
        }
        from = text.indexOf(token, from + token.length);
      }
    }
  }
  ranges.sort((a, b) => a.from - b.from || b.to - a.to);
  const selected = [];
  let end = 0;
  for (const item of ranges) {
    if (item.from < end) continue;
    selected.push(item);
    end = item.to;
  }
  return selected;
}

export function isRichChatMention(mention) {
  return mention?.kind === 'agent' || mention?.kind === 'devbox';
}

export function richChatMentionRanges(text, mentions, displayNames = false) {
  const ranges = agentMentionRanges(text, mentions, displayNames);
  for (const mention of new Map(mentions.filter((item) => item?.kind === 'devbox' && item.label)
    .map((item) => [item.token, item])).values()) {
    const range = devboxMentionRange(text, mention);
    if (range) ranges.push({ ...range, mention });
  }
  ranges.sort((a, b) => a.from - b.from || b.to - a.to);
  let end = 0;
  return ranges.filter((item) => {
    if (item.from < end) return false;
    end = item.to;
    return true;
  });
}

export function chatMentionDisplayText(text, mentions, createsDevboxChat = isDevboxCreateDraft(text, mentions)) {
  let result = '';
  let cursor = 0;
  for (const { from, to, mention } of richChatMentionRanges(text, mentions)) {
    const label = mention.kind === 'devbox' ? devboxMentionDisplayLabel(mention, createsDevboxChat) : `@${mention.label}`;
    result += text.slice(cursor, from) + label;
    cursor = to;
  }
  return result + text.slice(cursor);
}

/** Tokenless references are used by legacy clients and trusted producers. */
export function pruneChatMentions(text, mentions) {
  return mentions.filter((mention) => {
    if (!mention || typeof mention !== 'object') return false;
    if (mention.kind === 'agent') return Boolean(mention.token) && mention.token === agentMentionToken(mention) && hasMentionToken(text, mention.token, true);
    if (mention.kind === 'devbox') return Boolean(devboxMentionRange(text, mention));
    if (mention.kind === 'user') return Boolean(mention.userId) && mention.token === `@user:${mention.userId}` && hasUserMentionToken(text, mention.userId);
    if (mention.kind !== 'chat' || !mention.token) return true;
    return mention.token === `@chat:${mention.chatId}` && hasChatMentionToken(text, mention.chatId);
  });
}

export function assertNoSelfChatMention(text, mentions, chatId) {
  // Literal tokens in pasted logs/code are ordinary text without metadata.
  if (pruneChatMentions(text, mentions).some(
    (mention) => mention.kind === 'chat' && mention.chatId === chatId,
  )) throw new ChatMentionValidationError();
}
