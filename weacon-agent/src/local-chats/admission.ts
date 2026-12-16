import { nativeUserItem } from '../actions/message-attribution.js';
import { fallbackMessageText, responseMessageText } from '../actions/session-history.js';
import { completionRows } from './completion-reader.js';
import { localDshEvent, localDshHeader, localDshUserContent } from './native-dsh.js';
import { antigravityNativeUserQuery } from './native-antigravity.js';
import { traexUserQuery } from './native-traex.js';
import type { LocalLocator } from './store.js';

function hasUserContent(content: unknown): boolean {
  const raw = responseMessageText(content).trim();
  const text = fallbackMessageText(raw);
  if (raw && (!text || /^<(?:local-command|command-name)(?:\s|>)/.test(raw)
    || /^<(system-reminder|environment_context)(?:\s[^>]*)?>[\s\S]*<\/\1>\s*$/.test(raw))) return false;
  if (text.trim()) return true;
  return Array.isArray(content) && content.some((part) => part && typeof part === 'object'
    && ['image', 'input_image', 'localImage', 'local_image'].includes(String(part.type)));
}

/** Admission is based on complete native user records, never Hook prompt text or
 * lifecycle events. Stream beyond the bounded title prefix and retain image-only turns.
 */
export async function hasNativeUserQuery(locator: LocalLocator): Promise<boolean> {
  let dshOwnRows: boolean | undefined;
  for await (const { row } of completionRows(locator, 0)) {
    if (!row) continue;
    if (locator.provider === 'claude-code') {
      if (row.type !== 'user' || row.isMeta === true || row.isSidechain === true || row.parentSessionId) continue;
      const message = row.message as Record<string, unknown> | undefined;
      if (hasUserContent(message?.content)) return true;
    } else if (locator.provider === 'pi') {
      const message = row.message as Record<string, unknown> | undefined;
      if (row.type === 'message' && message?.role === 'user' && hasUserContent(message.content)) return true;
    } else if (locator.provider === 'traex') {
      if (traexUserQuery(row, true)) return true;
    } else if (locator.provider === 'dsh') {
      if (dshOwnRows === undefined) { dshOwnRows = !localDshHeader(row, locator.sessionId).isSeeded; continue; }
      const event = localDshEvent(row);
      if (event?.type === 'session/end-seed' && event.data.inherited === true) dshOwnRows = true;
      if (dshOwnRows && event && localDshUserContent(event)) return true;
    } else if (locator.provider === 'antigravity') {
      if (antigravityNativeUserQuery(row)) return true;
    } else if (row.type === 'event_msg') {
      const payload = row.payload as Record<string, unknown> | undefined;
      const user = payload?.type === 'item_completed' ? nativeUserItem(payload) : undefined;
      if (user && hasUserContent(user.content)) return true;
      if (payload?.type === 'user_message' && (hasUserContent(payload.message)
        || (Array.isArray(payload.images) && payload.images.length > 0)
        || (Array.isArray(payload.local_images) && payload.local_images.length > 0))) return true;
    }
  }
  return false;
}
