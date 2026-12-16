'use client';

import { useEffect, useRef, useState } from 'react';
import type { MouseEvent, PointerEvent, RefObject } from 'react';
import type { ChatHistoryEntry } from '../lib/chatHistoryEntries';

export const HISTORY_TICK_HEIGHT = 16;
const EDGE_SIZE = 24;
const EDGE_DELAY = 300;
const SCROLL_SPEED = 120;

interface Options {
  railRef: RefObject<HTMLDivElement | null>;
  entries: ChatHistoryEntry[];
  onPreview: (id: string | null) => void;
  onNavigate: (entry: ChatHistoryEntry) => void;
  onBrowse: () => void;
}

interface TouchPoint {
  pointerId: number;
  clientX: number;
  clientY: number;
}

/** Touch browsing is committed only by a release inside the rail's real bounds. */
export function useHistoryRailTouch(options: Options) {
  const latest = useRef(options);
  latest.current = options;
  const activeRef = useRef<TouchPoint | null>(null);
  const touchModeRef = useRef(false);
  const [touchMode, setTouchMode] = useState(false);
  const frameRef = useRef<number | null>(null);
  const edgeRef = useRef({ direction: 0, since: 0, last: 0 });

  function stopScrolling() {
    if (frameRef.current !== null) window.cancelAnimationFrame(frameRef.current);
    frameRef.current = null;
    edgeRef.current = { direction: 0, since: 0, last: 0 };
  }

  function hit(point: TouchPoint) {
    const { railRef, entries } = latest.current;
    const rail = railRef.current;
    if (!rail) return null;
    const rect = rail.getBoundingClientRect();
    if (point.clientX < rect.left || point.clientX >= rect.right
      || point.clientY < rect.top || point.clientY >= rect.bottom) return null;
    const index = Math.floor((point.clientY - rect.top + rail.scrollTop) / HISTORY_TICK_HEIGHT);
    const entry = entries[index];
    return entry ? { rail, rect, entry } : null;
  }

  function updatePreview() {
    const point = activeRef.current;
    const target = point && hit(point);
    latest.current.onPreview(target?.entry.id ?? null);
    let direction = 0;
    if (target && point) {
      const { rail, rect } = target;
      const edgeSize = Math.min(EDGE_SIZE, rect.height / 3);
      if (point.clientY < rect.top + edgeSize && rail.scrollTop > 0) direction = -1;
      else if (point.clientY >= rect.bottom - edgeSize
        && rail.scrollTop < rail.scrollHeight - rail.clientHeight) direction = 1;
    }
    if (!direction) { stopScrolling(); return; }
    if (edgeRef.current.direction !== direction) {
      const now = performance.now();
      edgeRef.current = { direction, since: now, last: now };
    }
    if (frameRef.current === null) frameRef.current = window.requestAnimationFrame(scrollFrame);
  }

  function scrollFrame(now: number) {
    frameRef.current = null;
    const rail = latest.current.railRef.current;
    if (!activeRef.current || !rail) return;
    const edge = edgeRef.current;
    if (now - edge.since >= EDGE_DELAY) {
      const elapsed = Math.min(now - Math.max(edge.last, edge.since + EDGE_DELAY), 50);
      rail.scrollTop = Math.max(0, Math.min(rail.scrollHeight - rail.clientHeight,
        rail.scrollTop + edge.direction * SCROLL_SPEED * elapsed / 1000));
    }
    edge.last = now;
    updatePreview();
  }

  function cancel() {
    const point = activeRef.current;
    activeRef.current = null;
    stopScrolling();
    if (!point) return;
    latest.current.onPreview(null);
    const rail = latest.current.railRef.current;
    if (rail?.hasPointerCapture(point.pointerId)) rail.releasePointerCapture(point.pointerId);
  }

  useEffect(() => {
    const onVisibility = () => { if (document.hidden) cancel(); };
    const onOtherPointer = (event: globalThis.PointerEvent) => {
      if (activeRef.current && event.pointerId !== activeRef.current.pointerId) cancel();
    };
    window.addEventListener('blur', cancel);
    window.addEventListener('pointerdown', onOtherPointer);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      window.removeEventListener('blur', cancel);
      window.removeEventListener('pointerdown', onOtherPointer);
      document.removeEventListener('visibilitychange', onVisibility);
      // Unmount must not update React state, including the parent's preview.
      activeRef.current = null;
      stopScrolling();
    };
  }, []);

  function restoreMouse() {
    if (activeRef.current) return;
    touchModeRef.current = false;
    setTouchMode(false);
  }

  return {
    activeRef,
    touchMode,
    touchModeRef,
    restoreHover: restoreMouse,
    handlers: {
      onPointerDownCapture(event: PointerEvent<HTMLDivElement>) {
        if (event.pointerType === 'mouse') { restoreMouse(); return; }
        if (event.pointerType !== 'touch' && event.pointerType !== 'pen') return;
        event.preventDefault();
        if (activeRef.current) { cancel(); return; }
        // Ignore a secondary finger even when the first finger began elsewhere.
        if (!event.isPrimary) return;
        touchModeRef.current = true;
        setTouchMode(true);
        latest.current.onBrowse();
        activeRef.current = { pointerId: event.pointerId, clientX: event.clientX, clientY: event.clientY };
        event.currentTarget.setPointerCapture(event.pointerId);
        updatePreview();
      },
      onPointerMove(event: PointerEvent<HTMLDivElement>) {
        if (event.pointerType === 'mouse') {
          const resumingHover = touchModeRef.current && !activeRef.current;
          restoreMouse();
          // pointerenter precedes this move while hover triggers are disabled.
          // Restore that first preview without waiting to enter another tick.
          if (resumingHover) latest.current.onPreview(hit(event)?.entry.id ?? null);
          return;
        }
        if (event.pointerId !== activeRef.current?.pointerId) return;
        event.preventDefault();
        activeRef.current = { pointerId: event.pointerId, clientX: event.clientX, clientY: event.clientY };
        updatePreview();
      },
      onPointerUp(event: PointerEvent<HTMLDivElement>) {
        if (event.pointerId !== activeRef.current?.pointerId) return;
        event.preventDefault();
        const target = hit({ pointerId: event.pointerId, clientX: event.clientX, clientY: event.clientY });
        cancel();
        if (target) latest.current.onNavigate(target.entry);
      },
      onPointerCancel(event: PointerEvent<HTMLDivElement>) {
        if (event.pointerId === activeRef.current?.pointerId) cancel();
      },
      onLostPointerCapture(event: PointerEvent<HTMLDivElement>) {
        if (event.pointerId === activeRef.current?.pointerId) cancel();
      },
      onClickCapture(event: MouseEvent<HTMLDivElement>) {
        // A keyboard/screen-reader click has detail=0 and remains available.
        if (touchModeRef.current && event.detail > 0) {
          event.preventDefault();
          event.stopPropagation();
        }
      },
      onContextMenu(event: MouseEvent<HTMLDivElement>) {
        if (touchModeRef.current) event.preventDefault();
      },
    },
  };
}
