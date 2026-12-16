export interface ChatMention {
  kind?: string;
  token?: string;
  chatId?: string;
  userId?: string;
  devboxId?: string;
  taskId?: string;
  agentConfigId?: number;
  agentScope?: 'personal' | 'team';
  teamId?: number;
  label?: string;
}
export const SELF_CHAT_REFERENCE_ERROR: string;
export class ChatMentionValidationError extends Error {
  code: 'CHAT_SELF_REFERENCE';
  status: 400;
}
export function hasChatMentionToken(text: string, chatId?: string): boolean;
export function hasUserMentionToken(text: string, userId?: string): boolean;
export function pruneChatMentions<T extends ChatMention>(text: string, mentions: T[]): T[];
export function assertNoSelfChatMention(text: string, mentions: ChatMention[], chatId: string): void;

export function agentMentionToken(mention: ChatMention): string;
export function agentMentionDisplayText(text: string, mentions: ChatMention[]): string;
export function agentMentionRanges<T extends ChatMention>(text: string, mentions: T[], displayNames?: boolean): Array<{ from: number; to: number; mention: T }>;
export function isRichChatMention(mention: ChatMention): boolean;
export function richChatMentionRanges<T extends ChatMention>(text: string, mentions: T[], displayNames?: boolean): Array<{ from: number; to: number; mention: T }>;
export function chatMentionDisplayText(text: string, mentions: ChatMention[], createsDevboxChat?: boolean): string;
export function devboxMentionToken(target: { devboxId: string; taskId?: string }): string;
export function devboxMentionRange(text: string, mention: ChatMention): { from: number; to: number } | null;
export function isDevboxCreateDraft(text: string, mentions: ChatMention[]): boolean;
export function devboxMentionDisplayLabel(mention: { label?: string }, createsChat: boolean): string;
