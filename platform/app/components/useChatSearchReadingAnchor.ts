'use client';

import { useEffect, useLayoutEffect, useRef, type RefObject } from 'react';

/** Preserve the visible row when regrouping changes the height of rows above it. */
export function useChatSearchReadingAnchor(items: unknown[], resetKey: string, scroller: RefObject<HTMLDivElement | null>, active: () => boolean) {
  const snapshot = useRef<{ key: string; offset: number } | null>(null);
  const previous = useRef({ items, resetKey });
  const activeRef = useRef(active);
  activeRef.current = active;
  const capture = () => {
    const element = scroller.current;
    if (!element || !activeRef.current()) { snapshot.current = null; return; }
    const top = element.getBoundingClientRect().top;
    const row = [...element.querySelectorAll<HTMLElement>('[data-chat-row-key]')]
      .find((node) => node.getBoundingClientRect().bottom > top);
    snapshot.current = row ? { key: row.dataset.chatRowKey!, offset: row.getBoundingClientRect().top - top } : null;
  };

  useEffect(() => {
    const element = scroller.current;
    element?.addEventListener('scroll', capture, { passive: true });
    return () => element?.removeEventListener('scroll', capture);
  }, [scroller]);

  useLayoutEffect(() => {
    const element = scroller.current;
    if (previous.current.resetKey !== resetKey) snapshot.current = null;
    else if (previous.current.items !== items && element && activeRef.current() && snapshot.current) {
      const anchor = snapshot.current;
      const row = [...element.querySelectorAll<HTMLElement>('[data-chat-row-key]')]
        .find((node) => node.dataset.chatRowKey === anchor.key);
      if (row) element.scrollTop += row.getBoundingClientRect().top - element.getBoundingClientRect().top - anchor.offset;
    }
    previous.current = { items, resetKey };
    capture();
  });
  return capture;
}
