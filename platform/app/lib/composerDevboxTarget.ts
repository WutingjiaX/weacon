import { devboxMentionDisplayLabel, isDevboxCreateDraft, parseDevboxTargetMessage, type DevboxTargetMention } from './chatDevboxTarget.mjs';
import { replaceComposerTrigger, type ComposerTrigger } from './composerCompletion.mjs';
import type { ChatMention } from './chatMentions.mjs';

export function insertDevboxTarget<T extends ChatMention>(text: string, trigger: ComposerTrigger, target: DevboxTargetMention, mentions: T[]) {
  // One token identifies one range. Selecting the same target again must not invalidate its existing tag.
  const existing = mentions.some((mention) => mention.kind === 'devbox' && mention.token === target.token);
  return {
    ...replaceComposerTrigger(text, trigger, existing ? '' : `${target.token} `),
    mentions: existing ? mentions : [...mentions, target],
  };
}

export function restoreDevboxTargetDraft<T extends ChatMention>(text: string, mentions: T[] = []) {
  const target = parseDevboxTargetMessage(text);
  if (!target) return { text, mentions };
  const otherMentions = mentions.filter((mention) => mention.kind !== 'devbox');
  // Providers can remove neighboring Chat/User tokens. If only the target
  // remains in history, restoring it as a tag would turn a reference into a create request.
  if (target.mode === 'reference' && isDevboxCreateDraft(target.draftText, target.mentions)) {
    return { text: devboxMentionDisplayLabel(target.mentions[0], false), mentions: otherMentions };
  }
  return { text: target.draftText, mentions: [...otherMentions, ...target.mentions] };
}
