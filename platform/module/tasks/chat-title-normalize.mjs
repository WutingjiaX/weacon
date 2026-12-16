export function normalizeChatTitle(value) {
  let title = String(value ?? '').trim().split(/\r?\n/, 1)[0]?.trim() ?? '';
  title = title
    .replace(/^#{1,6}\s*/, '')
    .replace(/^(?:标题|名称|chat\s*(?:title|name))\s*[:：]\s*/i, '')
    .replace(/^["'“‘`]+|["'”’`。.!！]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  const chars = Array.from(title);
  if (!chars.length) return null;
  return chars.slice(0, 40).join('');
}
