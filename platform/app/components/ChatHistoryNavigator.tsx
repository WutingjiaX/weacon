'use client';

import { useVirtualizer } from '@tanstack/react-virtual';
import { Popover, Typography, type GetRef } from 'antd';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { CSSProperties, KeyboardEvent } from 'react';
import type { ChatHistoryEntry } from '../lib/chatHistoryEntries';
import { useTheme } from '@/theme/ThemeProvider';
import { getSemantic, radius, space, typography } from '@/theme/tokens';
import styles from './ChatHistoryNavigator.module.css';
import { HISTORY_TICK_HEIGHT as TICK_HEIGHT, useHistoryRailTouch } from './useHistoryRailTouch';

interface Props {
  entries: ChatHistoryEntry[];
  scrollAnchorId?: string;
  visibleIds: ReadonlySet<string>;
  onNavigate: (entry: ChatHistoryEntry) => void;
}

function timestamp(value?: string): string {
  if (!value || !Number.isFinite(Date.parse(value))) return '';
  return new Date(value).toLocaleString('zh-CN', {
    timeZone: 'Asia/Shanghai', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
  });
}

function HistoryRail({ entries, scrollAnchorId, visibleIds, onNavigate }: Props) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const [previewId, setPreviewId] = useState<string | null>(null);
  const focusedRef = useRef<string | null>(null);
  const touchPopoverRef = useRef<GetRef<typeof Popover>>(null);
  const touch = useHistoryRailTouch({
    railRef: scrollRef, entries, onPreview: setPreviewId, onNavigate: navigate,
    onBrowse: () => { focusedRef.current = null; },
  });
  const virtualizer = useVirtualizer({
    count: entries.length, getScrollElement: () => scrollRef.current,
    estimateSize: () => TICK_HEIGHT, getItemKey: (index) => entries[index].id, overscan: 3,
  });
  const firstVisibleIndex = entries.findIndex((entry) => visibleIds.has(entry.id));
  const lastVisibleIndex = entries.findLastIndex((entry) => visibleIds.has(entry.id));
  const anchorIndex = firstVisibleIndex >= 0
    ? Math.floor((firstVisibleIndex + lastVisibleIndex) / 2)
    : entries.findIndex((entry) => entry.id === scrollAnchorId);
  const previewIndex = entries.findIndex((entry) => entry.id === previewId);
  const touchEntry = touch.touchMode ? entries[previewIndex] : undefined;

  useLayoutEffect(() => {
    // The same touch popup stays open across ticks. Its stable anchor moves
    // independently of virtual rows, so realign without restarting its motion.
    if (touchEntry) touchPopoverRef.current?.forceAlign();
  }, [previewIndex, touchEntry]);

  useEffect(() => {
    if (anchorIndex >= 0 && !focusedRef.current && !touch.activeRef.current) {
      virtualizer.scrollToIndex(anchorIndex, { align: 'center' });
    }
  }, [anchorIndex, virtualizer]);

  function navigate(entry: ChatHistoryEntry) {
    // Selecting a destination ends directory browsing. DOM focus may remain on
    // the clicked tick while the reader scrolls the conversation with a wheel.
    focusedRef.current = null;
    setPreviewId(null);
    onNavigate(entry);
  }

  const handleKeys = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    if (event.key === 'Escape') { setPreviewId(null); return; }
    const next = event.key === 'ArrowDown' ? index + 1 : event.key === 'ArrowUp' ? index - 1
      : event.key === 'Home' ? 0 : event.key === 'End' ? entries.length - 1 : -1;
    if (next < 0 || next >= entries.length) return;
    event.preventDefault();
    focusedRef.current = entries[next].id;
    virtualizer.scrollToIndex(next, { align: 'auto' });
    window.requestAnimationFrame(() => {
      const button = scrollRef.current?.querySelector<HTMLButtonElement>(`[data-history-index="${next}"]`);
      button?.focus({ preventScroll: true });
    });
  };

  const previewContent = (entry: ChatHistoryEntry, index: number) => <div className={styles.preview} onKeyDown={(event) => {
    if (event.key === 'Escape') { event.stopPropagation(); setPreviewId(null); }
  }}>
    <button type="button" className={styles.titleButton} onClick={() => navigate(entry)}>
      {entry.title}
    </button>
    <button type="button" className={styles.previewText} onClick={() => navigate(entry)}>
      {entry.preview}
    </button>
    <Typography.Text type="secondary" style={{ fontSize: typography.fontSize.xs }}>
      第 {index + 1} 轮{timestamp(entry.occurredAt) ? ` · ${timestamp(entry.occurredAt)}` : ''}
    </Typography.Text>
  </div>;
  const containerStyle = { width: 'min(380px, calc(100vw - 64px))', padding: space[4], borderRadius: radius.lg };

  return <div ref={scrollRef} className={styles.rail} role="navigation" aria-label="对话轮次导航"
    {...touch.handlers}
    style={{ height: entries.length * TICK_HEIGHT, '--history-tick-height': `${TICK_HEIGHT}px` } as CSSProperties}
    onBlur={(event) => { if (!event.currentTarget.contains(event.relatedTarget)) focusedRef.current = null; }}>
    <div style={{ height: virtualizer.getTotalSize(), position: 'relative' }}>
      <Popover ref={touchPopoverRef} placement="right" trigger={[]} open={Boolean(touchEntry)}
        motion={{ motionName: '' }}
        classNames={{ root: styles.touchPreview }}
        styles={{ root: { visibility: touchEntry ? 'visible' : 'hidden', pointerEvents: 'none' }, container: containerStyle }}
        content={touchEntry ? previewContent(touchEntry, previewIndex) : null}>
        <span aria-hidden="true" className={styles.touchAnchor}
          style={{ transform: `translateY(${Math.max(0, previewIndex) * TICK_HEIGHT}px)` }} />
      </Popover>
      {virtualizer.getVirtualItems().map((row) => {
        const entry = entries[row.index];
        return <Popover key={entry.id}
          placement="right" trigger={touch.touchMode ? [] : ['hover', 'focus']} mouseEnterDelay={0.12} mouseLeaveDelay={0.22}
          open={!touch.touchMode && previewId === entry.id}
          onOpenChange={(open) => {
            if (!touch.touchModeRef.current) {
              setPreviewId((previous) => open ? entry.id : previous === entry.id ? null : previous);
            }
          }}
          styles={{
            root: touch.touchMode ? { visibility: 'hidden' } : undefined,
            container: containerStyle,
          }}
          content={previewContent(entry, row.index)}
        >
          <button type="button" data-history-index={row.index}
            className={styles.tick} aria-label={`第 ${row.index + 1} 轮：${entry.title}`}
            data-in-viewport={visibleIds.has(entry.id)}
            data-previewing={previewId === entry.id}
            tabIndex={row.index === Math.max(0, anchorIndex) ? 0 : -1}
            style={{ transform: `translateY(${row.start}px)` }}
            onFocus={() => {
              if (touch.activeRef.current) return;
              touch.restoreHover();
              focusedRef.current = entry.id;
              setPreviewId(entry.id);
            }}
            onKeyDown={(event) => handleKeys(event, row.index)}
            onClick={() => navigate(entry)}
          ><span className={styles.tickLine} /></button>
        </Popover>;
      })}
    </div>
  </div>;
}

export function ChatHistoryNavigator({ entries, scrollAnchorId, visibleIds, onNavigate }: Props) {
  const { mode } = useTheme();
  const s = getSemantic(mode);
  const theme = {
    '--history-text': s.textPrimary, '--history-muted': s.textTertiary,
    '--history-radius': `${radius.md}px`,
  } as CSSProperties;

  return entries.length > 0 ? <aside className={styles.navigator} style={theme}>
    <HistoryRail entries={entries} scrollAnchorId={scrollAnchorId} visibleIds={visibleIds} onNavigate={onNavigate} />
  </aside> : null;
}
