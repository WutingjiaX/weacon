const CHAT_NAME_DISPLAY_LIMIT = 50;
const ELLIPSIS = '...';

export function displayChatName(value) {
	const chars = Array.from(String(value ?? '').trim() || '未命名会话');
	if (chars.length <= CHAT_NAME_DISPLAY_LIMIT) return chars.join('');
	return `${chars.slice(0, CHAT_NAME_DISPLAY_LIMIT - ELLIPSIS.length).join('')}${ELLIPSIS}`;
}
