import { isValidElement, type ReactNode } from 'react';
import Markdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { parseFeishuCurrentRequest } from '@/module/user-bot-gateway/bot-prompt-context';
import { parseChatSessionPrompt } from './chatSessionPrompt';
import { chatMentionDisplayText } from './chatMentions.mjs';
import { userSessionDisplayText } from './userReferencePrompt.mjs';
import { parseObserverPrompt } from './observerPrompt';
import type { ChatSearchDocument } from './chatSearch';

import { chatSearchSource, type SearchListItem, type SearchMessage } from './chatSearchProjection';
export type { SearchListItem } from './chatSearchProjection';

const blocks = new Set(['p', 'pre', 'li', 'tr', 'td', 'th', 'blockquote', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'hr', 'br']);
function readableMarkdownNode(node: ReactNode): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(readableMarkdownNode).join('');
  if (!isValidElement<{ children?: ReactNode; alt?: string }>(node)) return '';
  if (node.type === 'img') return '\n'; // Separate adjacent prose, without indexing images.
  const text = readableMarkdownNode(node.props.children);
  return typeof node.type === 'string' && blocks.has(node.type) ? `${text}\n` : text;
}

/** Markdown's synchronous, hook-free parser keeps code and rendered link labels intact. */
export function searchableMarkdown(text: string): string {
  return readableMarkdownNode(Markdown({ children: text, remarkPlugins: [remarkGfm], skipHtml: true })).trim();
}

export function searchableUserText(message: SearchMessage): string {
  if (message.kind === 'command') return [message.name, message.message !== message.name ? message.message : ''].filter(Boolean).join('\n');
  const prompt = parseChatSessionPrompt(message.text ?? '', message.skillName);
  const references = [...prompt.userReferences, ...(message.mentions ?? []).filter((mention) => mention.kind === 'user' && mention.userId && !prompt.userReferences.some((reference) => reference.userId === mention.userId)).map((mention) => ({ userId: mention.userId!, name: mention.label || mention.userId!, referenceId: mention.referenceId || '', path: '' }))];
  const target = prompt.devboxTarget;
  const readable = target ? chatMentionDisplayText(target.draftText, target.mentions, target.mode === 'create')
    : message.mentions?.some(({ kind }) => kind === 'devbox') ? chatMentionDisplayText(prompt.text, message.mentions) : prompt.text;
  const text = userSessionDisplayText(readable, references);
  return (parseFeishuCurrentRequest(text) ?? parseObserverPrompt(text)?.question ?? text).trim();
}

/** Index the presentation projection, including unmounted operation children, never raw events. */
export function buildChatSearchDocuments(items: SearchListItem[], previous: ReadonlyMap<string, { signature: string; document: ChatSearchDocument }> = new Map()) {
  const cache = new Map<string, { signature: string; document: ChatSearchDocument }>();
  const documents: ChatSearchDocument[] = [];
  const add = (item: SearchListItem, rowKey: string) => {
    const msg = item.message;
    const source = chatSearchSource(item);
    if (!msg || !source) return;
    const signature = JSON.stringify([source, msg.text, msg.message, msg.name, msg.skillName, msg.title, msg.summary, msg.detail, msg.result, msg.mentions]);
    const cached = previous.get(msg.key);
    const text = cached?.signature === signature ? cached.document.text
      : source === 'user' ? searchableUserText(msg)
      : source === 'agent' ? searchableMarkdown(msg.text ?? '')
      : [msg.title, msg.summary, msg.detail, msg.result].filter(Boolean).join('\n');
    if (!text.trim()) return;
    const document: ChatSearchDocument = cached?.signature === signature && cached.document.rowKey === rowKey && cached.document.occurredAt === msg.occurredAt
      ? cached.document : { id: msg.key, rowKey, source, text, occurredAt: msg.occurredAt };
    documents.push(document);
    cache.set(msg.key, { signature, document });
  };
  for (const item of items) {
    if (item.type === 'operations') for (const child of item.items ?? []) add(child, item.key);
    else if (item.type === 'message') add(item, item.key);
  }
  return { documents, cache };
}
