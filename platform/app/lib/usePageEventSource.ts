'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { usePageRealtime } from './PageRealtimeContext';

export type ChatStreamRecovery = 'connecting' | 'unavailable';

/** Keep existing streams through brief backgrounding and pause them at the idle deadline. */
export function usePageEventSource(
  url: string | null,
  onMessage: (event: MessageEvent<string>) => void,
  reconcile?: () => void,
) {
  const { mode, idleVersion } = usePageRealtime(url !== null);
  const latest = useRef({ mode, idleVersion, url, onMessage, reconcile });
  latest.current = { mode, idleVersion, url, onMessage, reconcile };
  const previous = useRef<{ url: string | null; visible: boolean; idleVersion: number } | null>(null);
  const [recovery, setRecovery] = useState<{ url: string; idleVersion: number; status: ChatStreamRecovery } | null>(null);
  const connection = useRef<EventSource | null>(null);
  const close = useCallback(() => {
    const source = connection.current;
    if (!source) return;
    connection.current = null;
    source.onopen = null;
    source.onerror = null;
    source.onmessage = null;
    source.close();
  }, []);

  // Release the old subscription when the chat changes or the consumer leaves.
  useEffect(() => close, [close, url]);

  useEffect(() => {
    // A tab opened in the background may render before the visibility observer starts.
    const visible = mode === 'active' && document.visibilityState === 'visible';
    const expired = previous.current !== null && previous.current.idleVersion !== idleVersion;
    const resumed = visible && previous.current?.url === url && (!previous.current.visible || expired);
    previous.current = { url, visible, idleVersion };

    if (mode === 'paused' || expired) close();
    if (!url || !visible) return;

    // Restore history even if establishing a stream takes a long time or fails.
    if (resumed) latest.current.reconcile?.();
    if (connection.current?.readyState === EventSource.CLOSED) close();
    if (connection.current) return;

    const source = new EventSource(url);
    connection.current = source;
    let awaitingResume = resumed;
    let reconcileOnOpen = resumed;
    setRecovery(awaitingResume ? { url, idleVersion, status: 'connecting' } : null);
    const isCurrent = () => connection.current === source && latest.current.url === url
      && latest.current.idleVersion === idleVersion && latest.current.mode !== 'paused';
    source.onopen = () => {
      if (!isCurrent()) return;
      if (awaitingResume) setRecovery(null);
      awaitingResume = false;
      // Read again after subscribing to cover the gap while the live-only stream opened.
      if (reconcileOnOpen && document.visibilityState === 'visible') latest.current.reconcile?.();
      reconcileOnOpen = true;
    };
    source.onerror = () => {
      if (awaitingResume && isCurrent()) setRecovery({ url, idleVersion, status: 'unavailable' });
    };
    source.onmessage = (event) => {
      if (isCurrent()) latest.current.onMessage(event);
    };
  }, [close, idleVersion, mode, url]);

  return {
    active: mode === 'active',
    recovery: mode === 'active' && recovery?.url === url && recovery.idleVersion === idleVersion ? recovery.status : null,
  };
}
