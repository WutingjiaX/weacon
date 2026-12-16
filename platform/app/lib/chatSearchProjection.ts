import type { ChatSearchSource } from './chatSearch';
import type { ChatMention } from './chatMentions.mjs';

export interface SearchMessage {
  key: string;
  kind: string;
  text?: string;
  role?: string;
  name?: string;
  message?: string;
  skillName?: string;
  category?: string;
  title?: string;
  summary?: string;
  detail?: string;
  result?: string;
  localSubmission?: boolean;
  occurredAt?: string;
  mentions?: Array<ChatMention & { referenceId?: string }>;
}
export interface SearchListItem {
  key: string;
  type: string;
  message?: SearchMessage;
  pending?: boolean;
  items?: SearchListItem[];
}

export function chatSearchSource(item: SearchListItem): ChatSearchSource | null {
  const msg = item.message;
  if (!msg || item.pending || msg.localSubmission || (msg.kind === 'user' && /^\s*<weacon-subagent-result\b/.test(msg.text ?? ''))) return null;
  if (msg.kind === 'user' || (msg.kind === 'command' && msg.role === 'user')) return 'user';
  if (msg.kind === 'assistant') return 'agent';
  return msg.kind === 'activity' && !['reasoning', 'skill', 'subagent'].includes(msg.category ?? '') ? 'tool' : null;
}

/** Strip protocol objects, images and callbacks before structured cloning to a Worker. */
export function projectChatSearchItems(items: SearchListItem[]) {
  const targets = new Map<string, string>();
  const project = (item: SearchListItem, rowKey: string): SearchListItem[] => {
    if (!chatSearchSource(item) || !item.message) return [];
    const msg = item.message;
    targets.set(msg.key, rowKey);
    const message: SearchMessage = {
      key: msg.key, kind: msg.kind, text: msg.text, role: msg.role, name: msg.name,
      message: msg.message, skillName: msg.skillName, category: msg.category,
      title: msg.title, summary: msg.summary, detail: msg.detail, result: msg.result,
      occurredAt: msg.occurredAt,
      mentions: msg.mentions?.map(({ kind, userId, label, referenceId, token, devboxId, taskId }) => ({
        kind, userId, label, referenceId, ...(kind === 'devbox' ? { token, devboxId, taskId } : {}),
      })),
    };
    return [{ key: item.key, type: 'message', message }];
  };
  const projected = items.flatMap((item): SearchListItem[] => item.type === 'operations'
    ? [{ key: item.key, type: 'operations', items: (item.items ?? []).flatMap((child) => project(child, item.key)) }]
    : item.type === 'message' ? project(item, item.key) : []);
  return { items: projected, targets };
}
