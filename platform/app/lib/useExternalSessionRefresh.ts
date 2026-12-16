'use client';

import { useEffect, useRef } from 'react';
import { withBase } from './basePath';
import { usePageEventSource } from './usePageEventSource';

/** Keep the existing native-history renderer; local hooks only invalidate its snapshot.
 * A slow native read is never cancelled by the next invalidation. */
export function useExternalSessionRefresh(chatId: string, enabled: boolean, busy: () => boolean, refresh: () => void) {
  const latest = useRef({ busy, refresh });
  latest.current = { busy, refresh };
  const dirty = useRef(false);
  const request = () => { dirty.current = true; };
  const { active, recovery } = usePageEventSource(
    enabled ? withBase(`/api/tasks/chat/${encodeURIComponent(chatId)}/stream`) : null,
    (event) => {
      try {
        const value = JSON.parse(event.data) as { stage?: string };
        if (value.stage === 'local-chat-updated' || value.stage === 'chat-title-updated') request();
      } catch { /* Heartbeat and unknown events do not change native history. */ }
    },
    request,
  );
  useEffect(() => {
    if (!enabled || !active) return;
    let lastRefresh = 0;
    const onFocus = () => { dirty.current = true; };
    const tick = () => {
      if (document.visibilityState !== 'visible' || latest.current.busy()) return;
      if (!dirty.current && Date.now() - lastRefresh < 10_000) return;
      dirty.current = false;
      lastRefresh = Date.now();
      latest.current.refresh();
    };
    const timer = window.setInterval(tick, 2000);
    window.addEventListener('focus', onFocus);
    return () => { window.clearInterval(timer); window.removeEventListener('focus', onFocus); };
  }, [chatId, enabled, active]);
  return recovery;
}
