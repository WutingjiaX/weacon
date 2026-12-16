export interface DevboxTargetMention {
  kind: 'devbox';
  devboxId: string;
  taskId?: string;
  label: string;
  token: string;
}

interface DevboxTargetPromptInput {
  kind: 'devbox';
  devboxId: string;
  taskId?: string;
  devboxName: string;
  taskName?: string;
  label?: string;
  token: string;
}

export interface DevboxTargetPrompt {
  messageId: string;
  mentions: DevboxTargetMention[];
  mention?: DevboxTargetMention;
  mode: 'create' | 'reference';
  text: string;
  draftText: string;
}

export { devboxMentionDisplayLabel, devboxMentionRange, devboxMentionToken, isDevboxCreateDraft } from './chatMentions.mjs';
export function buildDevboxTargetPrompt(text: string, mention: DevboxTargetPromptInput, ids: { messageId: string; createRequestId: string }): { prompt: string; displayText: string };
export function buildDevboxTargetsPrompt(text: string, mentions: Array<DevboxTargetPromptInput & { createRequestId: string }>, messageId: string): { prompt: string; displayText: string };
export function parseLeadingDevboxTargetPrompt(value: string): DevboxTargetPrompt | null;
export function parseDevboxTargetMessage(text?: string): DevboxTargetPrompt | null;
export function matchesDevboxTargetSubmission(target: DevboxTargetPrompt | null, requestId: string, mentions?: import('./chatMentions.mjs').ChatMention[]): boolean;
