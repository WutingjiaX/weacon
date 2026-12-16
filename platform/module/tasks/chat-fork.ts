import { createHash } from 'node:crypto';
import type { ChatSettings } from './registry';

/** Stable identities let a timed-out request recover its existing native copy. */
export function forkIdentity(requestId: string, kind: string, sourceId: string): string {
  const hex = createHash('sha256').update(JSON.stringify(['weacon-fork-v1', requestId, kind, sourceId])).digest('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}


/** Match Agent's immutable User bundle identity; never accept a browser-supplied id. */
export function forkUserReferenceIdentity(chatId: string, referenceId: string): string {
  const bytes = createHash('sha256').update(`weacon-user-reference-fork:${chatId}:${referenceId}`).digest().subarray(0, 16);
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** Composer choices are inherited; action/permission/lifecycle receipts are not. */
export function forkChatSettings(settings: ChatSettings | null): ChatSettings | null {
  if (!settings) return null;
  const value = typeof settings === 'string' ? JSON.parse(settings) as ChatSettings : settings;
  const { model, effort, codexApi, collaborationMode, claudePermissionMode, claudePreviousPermissionMode, cwdRepo, cwdPath, featureInitialization } = value;
  return {
    model, effort, ...(codexApi ? { codexApi } : {}), collaborationMode, claudePermissionMode, claudePreviousPermissionMode, cwdRepo, cwdPath,
    ...(featureInitialization?.status === 'ready' ? { featureInitialization } : {}),
  };
}
