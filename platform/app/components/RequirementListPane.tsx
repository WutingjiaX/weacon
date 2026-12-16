'use client';

import { useEffect, useRef, useState, type ReactNode } from 'react';
import { space } from '@/theme/tokens';
import { ResizeHandle } from './ResizeHandle';

const WIDTH_KEY = 'weacon:requirements:picker-width';
const DEFAULT_WIDTH = 340;
const MIN_WIDTH = 260;
const MAX_WIDTH = 560;
const MIN_WORKSPACE_WIDTH = 360;

// The navigation and right panel can both change the available space without a window resize.
export function useRequirementListLayout(isMobile: boolean) {
  const [container, setContainer] = useState<HTMLDivElement | null>(null);
  const [maxWidth, setMaxWidth] = useState(MAX_WIDTH);
  useEffect(() => {
    if (!container || isMobile) return;
    const observer = new ResizeObserver(([entry]) => {
      setMaxWidth(Math.min(MAX_WIDTH, Math.floor(entry.contentRect.width) - MIN_WORKSPACE_WIDTH));
    });
    observer.observe(container);
    return () => observer.disconnect();
  }, [container, isMobile]);
  return { containerRef: setContainer, maxWidth, singlePane: isMobile || maxWidth < MIN_WIDTH };
}

export function RequirementListPane({ maxWidth, singlePane, hidden, children }: {
  maxWidth: number;
  singlePane: boolean;
  hidden: boolean;
  children: ReactNode;
}) {
  const [preferred, setPreferred] = useState(DEFAULT_WIDTH);
  const [preview, setPreview] = useState<number | null>(null);
  const drag = useRef<{ id: number; x: number; width: number } | null>(null);
  useEffect(() => {
    try {
      const stored = Number(window.localStorage.getItem(WIDTH_KEY));
      if (Number.isFinite(stored) && stored > 0) setPreferred(Math.max(MIN_WIDTH, Math.min(MAX_WIDTH, Math.round(stored))));
    } catch { /* Storage is optional. */ }
  }, []);

  const cancelDrag = () => {
    drag.current = null;
    setPreview(null);
  };
  useEffect(() => {
    if (singlePane) cancelDrag();
  }, [singlePane]);

  const clamp = (value: number) => Math.max(MIN_WIDTH, Math.min(maxWidth, Math.round(value)));
  const width = clamp(preview ?? preferred);
  const save = (value: number) => {
    setPreferred(value);
    try { window.localStorage.setItem(WIDTH_KEY, String(value)); } catch { /* Keep the in-memory width. */ }
  };

  return <div hidden={hidden} style={{
    boxSizing: 'border-box', position: 'relative', height: '100%', minWidth: 0,
    flex: singlePane ? '1 1 auto' : `0 0 ${width}px`,
    background: singlePane ? undefined : 'var(--bx-bg-sider)',
    borderInlineEnd: singlePane ? undefined : '1px solid var(--bx-border-secondary)',
  }}>
    {children}
    {!singlePane && <ResizeHandle
      label="调整需求列表宽度"
      orientation="vertical"
      min={MIN_WIDTH}
      max={maxWidth}
      value={width}
      active={preview !== null}
      onPointerDown={(event) => {
        if (event.button !== 0 || drag.current) return;
        event.preventDefault();
        event.currentTarget.setPointerCapture(event.pointerId);
        drag.current = { id: event.pointerId, x: event.clientX, width };
        setPreview(width);
      }}
      onPointerMove={(event) => {
        const start = drag.current;
        if (start?.id === event.pointerId) setPreview(clamp(start.width + event.clientX - start.x));
      }}
      onPointerUp={(event) => {
        const start = drag.current;
        if (start?.id !== event.pointerId) return;
        const next = clamp(start.width + event.clientX - start.x);
        if (next !== start.width) save(next);
        cancelDrag();
      }}
      onPointerCancel={(event) => {
        if (drag.current?.id === event.pointerId) cancelDrag();
      }}
      onReset={() => save(DEFAULT_WIDTH)}
      onKeyDown={(event) => {
        let next: number;
        switch (event.key) {
          case 'ArrowLeft': next = width - space[4]; break;
          case 'ArrowRight': next = width + space[4]; break;
          case 'Home': next = MIN_WIDTH; break;
          case 'End': next = maxWidth; break;
          case 'Enter': event.preventDefault(); save(DEFAULT_WIDTH); return;
          default: return;
        }
        event.preventDefault();
        if (clamp(next) !== width) save(clamp(next));
      }}
    />}
  </div>;
}
