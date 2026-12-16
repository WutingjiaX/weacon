export const CHAT_MESSAGE_QUERY_PARAM = 'messageId';

export function getChatMessageId(href) {
  return new URL(href).searchParams.get(CHAT_MESSAGE_QUERY_PARAM);
}

export function buildChatMessageLink(href, messageId) {
  const url = new URL(href);
  url.searchParams.set(CHAT_MESSAGE_QUERY_PARAM, messageId);
  return url.toString();
}

export function removeChatMessageId(href) {
  const url = new URL(href);
  url.searchParams.delete(CHAT_MESSAGE_QUERY_PARAM);
  return url.toString();
}
