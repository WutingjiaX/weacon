import { fallbackMessageText, responseMessageText } from '../actions/session-history.js';

export interface TraexUserQuery { text: string; order?: number }

function legacyText(text: string): string {
  const value = fallbackMessageText(text);
  // Older rollouts have no input identity. Exclude only complete native context
  // blocks, preserving user prose that follows a pasted block.
  return /^\s*<(system-reminder|environment_context)(?:\s[^>]*)?>[\s\S]*<\/\1>\s*$/.test(value) ? '' : value;
}

function userQuery(value: unknown, order?: number, includeImages = false): TraexUserQuery | undefined {
  if (!value || typeof value !== 'object') return;
  const item = value as Record<string, unknown>;
  if (item.type !== 'message' || item.role !== 'user') return;
  const raw = responseMessageText(item.content);
  // Explicit native input identity takes precedence over text heuristics.
  const text = order === undefined ? legacyText(raw) : raw;
  const imageOnly = includeImages && !raw.trim() && Array.isArray(item.content)
    && item.content.some((part) => part && ['image', 'input_image', 'localImage', 'local_image'].includes(part.type));
  return text.trim() || imageOnly ? { text, ...(order === undefined ? {} : { order }) } : undefined;
}

/** TraeX persists CLI turns and app-server history mutations differently. */
export function traexUserQuery(row: Record<string, unknown>, includeImages = false): TraexUserQuery | undefined {
  const payload = row.payload as Record<string, unknown> | undefined;
  if (!payload) return;
  if (row.type === 'event_msg' && payload.type === 'user_message') {
    const text = legacyText(typeof payload.message === 'string' ? payload.message : '');
    return text.trim() ? { text } : undefined;
  }
  const items = row.type === 'response_item' ? [payload]
    : row.type === 'history_mutation' && payload.operation === 'append' && Array.isArray(payload.items) ? payload.items : [];
  if (row.type === 'history_mutation' && payload.item_metadata !== undefined) {
    if (!Array.isArray(payload.item_metadata)) return;
    let first: TraexUserQuery | undefined;
    for (const value of payload.item_metadata) {
      if (!value || typeof value !== 'object') continue;
      const metadata = value as Record<string, unknown>;
      const index = metadata.item_index;
      const order = metadata.user_input_order;
      if (typeof index !== 'number' || !Number.isSafeInteger(index) || index < 0 || index >= items.length
        || typeof order !== 'number' || !Number.isSafeInteger(order) || order < 0) continue;
      const query = userQuery(items[index], order, includeImages);
      if (query && (!first || order < first.order!)) first = query;
    }
    return first;
  }
  for (const value of items) {
    const query = userQuery(value, undefined, includeImages);
    if (query) return query;
  }
}
