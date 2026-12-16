// Shared wire contract; keep Agent and Platform copies aligned.
export type NotifyWebhookDestination =
  | { targetId: string; url?: never; query?: never }
  | { targetId?: never; url: string; query?: Record<string, string> };

export function parseNotifyWebhookDestination(raw: Record<string, unknown>, fieldKeys: Set<string>): NotifyWebhookDestination {
  if (['secret', 'headers', 'authorization'].some((key) => raw[key] !== undefined)) {
    throw new Error('webhook credentials and custom headers are not supported');
  }
  if (raw.url === undefined) {
    if (typeof raw.targetId !== 'string' || !/^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(raw.targetId.trim())) {
      throw new Error('webhook target ID is invalid');
    }
    if (raw.query !== undefined) throw new Error('webhook query requires a direct URL');
    return { targetId: raw.targetId.trim() };
  }
  if (raw.targetId !== undefined) throw new Error('webhook must define either url or targetId');
  if (typeof raw.url !== 'string' || !raw.url.trim() || raw.url.trim().length > 2000 || /[{}\r\n]/.test(raw.url)) {
    throw new Error('webhook URL is invalid; put form templates in query');
  }
  const url = new URL(raw.url.trim());
  if (url.protocol !== 'https:' || url.username || url.password || url.hash) {
    throw new Error('webhook URL must be HTTPS without credentials or fragment');
  }
  if (raw.method !== undefined && raw.method !== 'POST') throw new Error('webhook only supports POST');
  if (raw.query === undefined) return { url: url.toString() };
  if (!raw.query || typeof raw.query !== 'object' || Array.isArray(raw.query) || Object.keys(raw.query).length > 20) {
    throw new Error('webhook query must be an object with at most 20 parameters');
  }
  const entries = Object.entries(raw.query).map(([key, value]) => {
    if (!/^[A-Za-z][A-Za-z0-9_.-]{0,63}$/.test(key) || typeof value !== 'string' || value.length > 2000) {
      throw new Error('webhook query parameters must have valid names and string values');
    }
    const remainder = value.replace(/\{\{([^}]+)\}\}/g, (_placeholder, expression: string) => {
      const match = /^([A-Za-z][A-Za-z0-9_]{0,31})\.(value|label)$/.exec(expression);
      if (!match || !fieldKeys.has(match[1])) throw new Error(`webhook query references an invalid field: ${expression}`);
      return '';
    });
    if (/[{}]/.test(remainder)) throw new Error('webhook query contains an invalid template');
    return [key, value];
  });
  return { url: url.toString(), query: Object.fromEntries(entries) };
}
