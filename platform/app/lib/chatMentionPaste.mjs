const WEACON_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function parseTaskChatUrl(value) {
  const pasted = String(value ?? '').trim();
  if (!pasted || /\s/.test(pasted)) return null;
  try {
    const url = new URL(pasted);
    const segments = url.pathname.split('/').filter(Boolean);
    if (!['http:', 'https:'].includes(url.protocol) || segments.at(-1) !== 'tasks') return null;
    const taskId = url.searchParams.get('task')?.trim() ?? '';
    const chatId = url.searchParams.get('chat')?.trim() ?? '';
    if (!WEACON_ID_PATTERN.test(taskId) || !WEACON_ID_PATTERN.test(chatId)) return null;
    return { taskId, chatId };
  } catch {
    return null;
  }
}

export function replacePastedTaskChatUrl({ input, selectionStart, selectionEnd, pastedText }) {
  if (selectionStart !== selectionEnd || selectionStart < 1 || input[selectionStart - 1] !== '@') return null;
  const target = parseTaskChatUrl(pastedText);
  if (!target) return null;
  const token = `@chat:${target.chatId}`;
  const prefix = input.slice(0, selectionStart - 1);
  // Match the mention reader's left boundary even when @ follows ASCII text.
  const separator = /[\w@:/-]$/.test(prefix) ? ' ' : '';
  const nextInput = `${prefix}${separator}${token} ${input.slice(selectionEnd)}`;
  return {
    ...target,
    token,
    nextInput,
    nextCaret: prefix.length + separator.length + token.length + 1,
  };
}
