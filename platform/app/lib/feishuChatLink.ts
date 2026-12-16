const CHAT_ID_PATTERN = /^oc_[A-Za-z0-9_-]{1,125}$/;
const CHAT_ID_KEYS = new Set(['groupid', 'groupids', 'chatid', 'chatids', 'feishuchatid', 'openchatid']);

export function feishuChatUrl(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const chatId = value.trim();
  return CHAT_ID_PATTERN.test(chatId)
    ? `https://applink.feishu.cn/client/chat/open?openChatId=${encodeURIComponent(chatId)}`
    : null;
}

/** Only recognize structured ID fields; unrelated message text must remain plain text. */
export function extractFeishuChatIds(...sources: Array<string | null | undefined>): string[] {
  const ids = new Set<string>();
  for (const source of sources) {
    if (!source) continue;
    let parsed: unknown;
    try { parsed = JSON.parse(source); } catch { continue; }
    const pending: unknown[] = [parsed];
    while (pending.length) {
      const value = pending.pop();
      if (!value || typeof value !== 'object') continue;
      for (const [key, child] of Object.entries(value)) {
        if (CHAT_ID_KEYS.has(key.replaceAll('_', '').toLowerCase())) {
          for (const candidate of Array.isArray(child) ? child : [child]) {
            if (typeof candidate === 'string' && feishuChatUrl(candidate)) ids.add(candidate.trim());
          }
        }
        if (child && typeof child === 'object') pending.push(child);
      }
    }
  }
  return [...ids];
}
