'use client';

import { createContext, useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import type { ReactNode } from 'react';
import { NotificationStore } from './notificationStore';

const NotificationContext = createContext<NotificationStore | null>(null);
const ChatReadVisibilityContext = createContext(true);

/** Retained panels must explicitly stop acknowledging replies while hidden or covered. */
export function ChatReadVisibilityProvider({ visible, children }: { visible: boolean; children: ReactNode }) {
  const parentVisible = useChatReadVisibility();
  return <ChatReadVisibilityContext.Provider value={parentVisible && visible}>{children}</ChatReadVisibilityContext.Provider>;
}

export function useChatReadVisibility() {
  return useContext(ChatReadVisibilityContext);
}

export function NotificationProvider({ ownerSsoId, children }: { ownerSsoId: string | null; children: ReactNode }) {
  const channelRef = useRef<BroadcastChannel | null>(null);
  const store = useMemo(() => new NotificationStore(fetch, () => {
    channelRef.current?.postMessage({ ownerSsoId });
  }), [ownerSsoId]);

  useEffect(() => {
    if (!ownerSsoId) return;
    void store.refresh();
    const timer = setInterval(() => void store.refresh(), 5000);
    const refreshVisible = () => {
      if (document.visibilityState === 'visible') void store.refresh();
    };
    window.addEventListener('focus', refreshVisible);
    document.addEventListener('visibilitychange', refreshVisible);
    // A broadcast carries no notification content; every receiver refetches using its own session.
    if (typeof BroadcastChannel !== 'undefined') {
      const channel = new BroadcastChannel('weacon:notifications:read');
      channelRef.current = channel;
      channel.onmessage = (event) => {
        if (event.data?.ownerSsoId === ownerSsoId) void store.refresh();
      };
    }
    return () => {
      clearInterval(timer);
      window.removeEventListener('focus', refreshVisible);
      document.removeEventListener('visibilitychange', refreshVisible);
      channelRef.current?.close();
      channelRef.current = null;
    };
  }, [ownerSsoId, store]);

  return <NotificationContext.Provider value={store}>{children}</NotificationContext.Provider>;
}

export function useNotifications() {
  const store = useContext(NotificationContext);
  if (!store) throw new Error('NotificationProvider is required');
  const snapshot = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getServerSnapshot);
  return { ...snapshot, refresh: store.refresh, markRead: store.markRead, markAllRead: store.markAllRead, markChatRead: store.markChatRead };
}

/** Invoke only after chat content loaded successfully, regardless of the route used to open it. */
export function useReadChatCompletions(chatId: string | null, completionThroughId?: number) {
  const { chatCompletions, markChatRead } = useNotifications();
  const panelVisible = useChatReadVisibility();
  const [foreground, setForeground] = useState(false);
  const acknowledged = useRef<{ chatId: string; throughId: number } | null>(null);
  useEffect(() => {
    const update = () => setForeground(document.visibilityState === 'visible' && document.hasFocus());
    update();
    window.addEventListener('focus', update);
    window.addEventListener('blur', update);
    document.addEventListener('visibilitychange', update);
    return () => {
      window.removeEventListener('focus', update);
      window.removeEventListener('blur', update);
      document.removeEventListener('visibilitychange', update);
    };
  }, []);

  useEffect(() => {
    if (!panelVisible || !foreground || !chatId || document.visibilityState !== 'visible' || !document.hasFocus()) return;
    const completion = chatCompletions.find((row) => row.chatId === chatId);
    const throughId = Math.min(completion?.throughId ?? 0, completionThroughId ?? Infinity);
    if (throughId <= 0 || (acknowledged.current?.chatId === chatId && acknowledged.current.throughId >= throughId)) return;
    void markChatRead(chatId, throughId).then(() => {
      if (completionThroughId !== undefined) acknowledged.current = { chatId, throughId };
    }).catch(() => {
      // No optimistic acknowledgement: a failed write keeps the dot and retries on the next poll.
    });
  }, [chatId, panelVisible, foreground, chatCompletions, completionThroughId, markChatRead]);
}
