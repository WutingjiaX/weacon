'use client';

export const CHAT_SHARING_CHANGED_EVENT = 'weacon:chat-sharing-changed';

export function notifyChatSharingChanged(chatId: string): void {
  window.dispatchEvent(new CustomEvent<{ chatId: string }>(CHAT_SHARING_CHANGED_EVENT, { detail: { chatId } }));
}
