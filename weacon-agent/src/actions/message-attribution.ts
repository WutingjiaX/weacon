type Row = Record<string, unknown>;

/** Display metadata only. Never prepend this ID (or an actor) to model input. */
export function chatMessageId(payload: Row): string | undefined {
  const explicit = payload.messageId !== undefined && payload.messageId !== null;
  const value = explicit ? payload.messageId : payload.clientUserMessageId;
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{1,160}$/.test(value)) {
    // Existing automatic queues use IDs such as auto-continue:<actionId>.
    // Those turns predate attribution; omit display metadata without rejecting
    // their execution. New explicit IDs remain strict to detect invalid input.
    if (!explicit) return undefined;
    throw new Error('INVALID_MESSAGE_ID');
  }
  return value;
}

export function nativeUserItem(payload: Row | null): Row | undefined {
  const item = payload?.item;
  if (!item || typeof item !== 'object') return undefined;
  const row = item as Row;
  return String(row.type).toLowerCase().replaceAll('_', '') === 'usermessage' && typeof row.id === 'string' ? row : undefined;
}

/** Native client_id is a protocol identifier, unlike message text or timestamps. */
export function nativeClientMessageId(item: Row): string | undefined {
  const value = item.client_id ?? item.clientId ?? item.clientUserMessageId;
  return typeof value === 'string' && /^[A-Za-z0-9_-]{1,160}$/.test(value) ? value : undefined;
}

/** Prefer authoritative native UserMessage records for an entire native turn.
 * Its older event_msg/response_item copies may omit IDs; do not guess which
 * copy belongs to which person. Every UserMessage record is rendered directly.
 */
export function nativeUserTurns(rows: Iterable<Row>): Set<string> {
  const turns = new Set<string>();
  for (const row of rows) {
    if (row.type !== 'event_msg') continue;
    const payload = row.payload as Row | null;
    if (payload?.type === 'item_completed' && nativeUserItem(payload) && typeof payload.turn_id === 'string') turns.add(payload.turn_id);
  }
  return turns;
}

export const PI_ATTRIBUTION_ENTRY = 'weacon-message-attribution';

interface PiAttribution {
  messageId?: string;
  actionId?: string;
}

/** Pi user rows explicitly reference the non-model custom entry as parentId. */
export function piMessageAttribution(rows: Iterable<Row>): Map<string, PiAttribution> {
  const identities = new Map<string, PiAttribution>();
  for (const row of rows) {
    if (row.type !== 'custom' || row.customType !== PI_ATTRIBUTION_ENTRY || typeof row.id !== 'string') continue;
    const data = row.data as Row | undefined;
    try {
      const messageId = data && chatMessageId(data);
      const actionId = typeof data?.actionId === 'string' && /^[A-Za-z0-9_:-]{1,160}$/.test(data.actionId)
        ? data.actionId : undefined;
      if (messageId || actionId) identities.set(row.id, { messageId, actionId });
    } catch { /* An unrelated/malformed entry is never proof of ownership. */ }
  }
  return identities;
}
