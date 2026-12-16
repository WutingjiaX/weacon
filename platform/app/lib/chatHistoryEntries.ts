import { parseFeishuCurrentRequest } from '../../module/user-bot-gateway/bot-prompt-context';
import { parseDevboxTargetMessage } from './chatDevboxTarget.mjs';
import { chatMentionDisplayText, type ChatMention } from './chatMentions.mjs';

export type ChatItemKey = string | number | bigint;

/** A projection of already-visible messages, independent of provider protocols. */
export interface HistoryMessage {
  key: ChatItemKey;
  kind: string;
  text?: string;
  message?: string;
  name?: string;
  role?: string;
  occurredAt?: string;
  nativeMessageIds?: string[];
  resources?: Array<{ resourceId: string; fileName?: string }>;
  images?: unknown[];
  mentions?: ChatMention[];
}

export interface HistoryListItem {
  key: ChatItemKey;
  type: string;
  message?: HistoryMessage;
}

export interface ChatHistoryEntry {
  id: string;
  targetKey: ChatItemKey;
  index: number;
  endIndex: number;
  promptIndexes: number[];
  occurredAt?: string;
  title: string;
  preview: string;
}

/** Only known machine wrappers are removed; their embedded paths never become titles. */
export function historyPlainText(value: string): string {
  return value
    .replace(/<weacon-chat-session\b[^>]*>[\s\S]*?<\/weacon-chat-session>/g, '')
    .replace(/<devbox-observer-context>[\s\S]*?<\/devbox-observer-context>/g, '')
    .replace(/<\/?observer-question>/g, '')
    .replace(/<weacon-subagent-result\b[^>]*label="([^"]*)"[^>]*>[\s\S]*?<\/weacon-subagent-result>/g, 'Subagent 结论：$1')
    .replace(/<weacon-subagent-result\b[^>]*>[\s\S]*?<\/weacon-subagent-result>/g, 'Subagent 结论')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/```[^\n]*\n?/g, ' ')
    .replace(/(^|\n)\s{0,3}(?:#{1,6}\s|>\s?)/g, ' ')
    .replace(/[*_`~]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

export function buildChatHistoryEntries(items: HistoryListItem[], running = false): ChatHistoryEntry[] {
  const entries: ChatHistoryEntry[] = [];
  let queryText: string[] = [];
  let messageAliases: string[] = [];
  for (const [index, item] of items.entries()) {
    const msg = item.message;
    if (item.type !== 'message' || !msg) continue;
    const isQuery = msg.kind === 'user'
      || (msg.kind === 'image' && msg.role === 'user')
      || (msg.kind === 'command' && msg.role === 'user');
    if (isQuery) {
      const rawText = msg.text ?? msg.message ?? msg.name ?? '';
      let text = msg.kind === 'user' ? parseFeishuCurrentRequest(rawText) ?? rawText : rawText;
      if (msg.kind === 'user') {
        const target = parseDevboxTargetMessage(text);
        if (target) text = chatMentionDisplayText(target.draftText, target.mentions, target.mode === 'create');
        else if (msg.mentions?.some(({ kind }) => kind === 'devbox')) text = chatMentionDisplayText(text, msg.mentions);
      }
      const files = msg.resources?.map((resource) => resource.fileName || '附件').join('、');
      const plain = historyPlainText(text);
      const aliases = [...new Set(msg.nativeMessageIds?.filter(Boolean) ?? [])];
      const previous = entries.at(-1);
      // Claude can render attachments, image blocks and text as separate rows
      // carrying the same native UUID. They form one navigation destination.
      if (previous && aliases.some((alias) => messageAliases.includes(alias))) {
        previous.promptIndexes.push(index);
        if (text.trim()) queryText.push(text.trim());
        messageAliases = [...new Set([...messageAliases, ...aliases])];
        if (plain) previous.title = historyPlainText(queryText.join('\n')).slice(0, 120);
        continue;
      }
      if (previous) previous.endIndex = index - 1;
      queryText = text.trim() ? [text.trim()] : [];
      messageAliases = aliases;
      entries.push({
        id: String(item.key), targetKey: item.key, index, endIndex: items.length - 1, promptIndexes: [index],
        occurredAt: msg.occurredAt,
        title: (plain || files || (msg.images?.length ? '图片提问' : '对话消息')).slice(0, 120),
        preview: '',
      });
    } else {
      const entry = entries.at(-1);
      if (!entry) continue;
      if (msg.kind === 'assistant' && msg.text?.trim()) entry.preview = historyPlainText(msg.text).slice(0, 360);
      else if (msg.kind === 'interrupted' && !entry.preview) entry.preview = msg.text ?? '本轮已停止';
      else if (msg.kind === 'error' && !entry.preview) entry.preview = `执行失败：${historyPlainText(msg.text ?? '').slice(0, 300)}`;
    }
  }
  for (const [index, entry] of entries.entries()) {
    if (!entry.preview) entry.preview = running && index === entries.length - 1 ? '正在处理…' : '暂无文字回复';
  }
  return entries;
}

/** Scroll anchor for the rail, independent of which user prompts are visible. */
export function historyEntryAtIndex(entries: ChatHistoryEntry[], index: number): ChatHistoryEntry | undefined {
  let low = 0;
  let high = entries.length - 1;
  while (low <= high) {
    const mid = (low + high) >>> 1;
    if (entries[mid].index <= index) low = mid + 1;
    else high = mid - 1;
  }
  return entries[Math.max(0, high)];
}

export function historyPromptIndexMap(entries: ChatHistoryEntry[]): Map<number, string> {
  const ids = new Map<number, string>();
  for (const entry of entries) {
    for (const index of entry.promptIndexes) ids.set(index, entry.id);
  }
  return ids;
}

/** Compare measured user rows with the viewport, excluding overscan and gaps. */
export function visibleHistoryEntryIds(
  promptIds: ReadonlyMap<number, string>,
  rows: ReadonlyArray<{ index: number; start: number; end: number }>,
  scrollTop: number,
  viewportHeight: number,
): Set<string> {
  const visible = new Set<string>();
  if (viewportHeight <= 0) return visible;
  const bottom = scrollTop + viewportHeight;
  for (const row of rows) {
    const id = promptIds.get(row.index);
    if (id && row.end > scrollTop && row.start < bottom) visible.add(id);
  }
  return visible;
}
