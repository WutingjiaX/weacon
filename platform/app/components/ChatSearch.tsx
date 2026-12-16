'use client';

import { useEffect, useId, useRef, type CSSProperties, type KeyboardEvent } from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import { SearchOutlined, CloseOutlined, UpOutlined, DownOutlined } from '@ant-design/icons';
import { Select } from 'antd';
import { useTheme } from '@/theme/ThemeProvider';
import { getSemantic, typography } from '@/theme/tokens';
import { fmtLocalTime } from '../lib/datetime';
import type { ChatSearchMode, ChatSearchSource, SearchRange } from '../lib/chatSearch';
import type { ChatSearchController, ChatSearchHistoryState } from './useChatSearch';
import styles from './ChatSearch.module.css';

const labels: Record<ChatSearchSource, string> = { user: '用户提问', agent: 'Agent 输出', tool: 'Tool call' };
const matchModes: { value: ChatSearchMode; label: string }[] = [
  { value: 'fuzzy', label: '模糊搜索' },
  { value: 'exact', label: '精确搜索' },
];

function MatchText({ text, ranges }: { text: string; ranges: SearchRange[] }) {
  let end = 0;
  const children = ranges.flatMap((range) => {
    const before = text.slice(end, range.start); end = range.end;
    return [before, <mark key={range.start}>{text.slice(range.start, range.end)}</mark>];
  });
  return <>{children}{text.slice(end)}</>;
}

export function ChatSearch({ search, historyState = 'ready' }: { search: ChatSearchController; historyState?: ChatSearchHistoryState }) {
  const { mode: theme } = useTheme();
  const s = getSemantic(theme);
  const listId = useId();
  if (!search.enabled) return null;
  const variables = {
    '--search-bg': s.bgElevated, '--search-text': s.textPrimary, '--search-secondary': s.textSecondary,
    '--search-muted': s.textTertiary, '--search-border': s.border, '--search-hover': s.bgHover,
    '--search-selected': s.controlSelectedBg, '--search-shadow': s.shadow, '--search-focus': s.controlFocusBorder,
  } as CSSProperties;
  const handleKey = (event: KeyboardEvent) => {
    if (event.nativeEvent.isComposing || search.composing.current) return;
    if (event.key === 'Escape') {
      event.preventDefault(); event.stopPropagation();
      if (search.expanded) { search.setExpanded(false); search.inputRef.current?.focus({ preventScroll: true }); } else search.close();
    }
  };
  const empty = !search.sources.size ? '请至少选择一种内容'
    : historyState === 'loading' ? '正在加载对话…'
    : search.busy ? '正在搜索…'
    : !search.query.trim() ? '输入关键词，查找当前对话'
    : historyState === 'error' ? '历史加载失败，仅搜索当前已恢复内容'
    : '没有匹配结果，试试其他关键词或搜索范围';
  return <div className={`${styles.anchor}${search.open ? ` ${styles.open}` : ''}`} style={variables} onKeyDown={handleKey} data-chat-search-ui>
    <section className={styles.panel} aria-label={search.open ? '搜索当前对话' : undefined} role={search.open ? 'search' : undefined}>
        <div className={styles.inputRow}>
          <button type="button" className={styles.trigger} onClick={search.show} aria-label="搜索当前对话"
            aria-expanded={search.open} aria-controls={`${listId}-controls`} title="搜索当前对话（⌘F / Ctrl+F）">
            <SearchOutlined />
          </button>
          <div id={`${listId}-controls`} className={styles.controls} aria-hidden={!search.open}>
          <input ref={search.inputRef} className={styles.query} disabled={!search.open} role="combobox" aria-label="搜索对话内容" aria-autocomplete="list"
            aria-expanded={search.expanded} aria-controls={listId}
            aria-activedescendant={search.expanded && search.activeId ? `${listId}-${search.activeIndex}` : undefined}
            value={search.query} placeholder="搜索当前对话…" autoComplete="off"
            onCompositionStart={() => { search.composing.current = true; }}
            onCompositionEnd={(event) => { search.finishComposition(event.currentTarget.value); }}
            onChange={(event) => { search.setQuery(event.target.value); search.setExpanded(true); }}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing || search.composing.current) return;
              if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
                event.preventDefault(); event.stopPropagation();
                if (!search.expanded) search.setExpanded(true); else search.move(event.key === 'ArrowDown' ? 1 : -1);
              } else if (event.key === 'Enter') {
                event.preventDefault(); event.stopPropagation();
                if (search.expanded) search.select(search.activeIndex); else search.move(event.shiftKey ? -1 : 1, true);
              }
            }} />
          <span className={styles.matchMode} title={search.mode === 'fuzzy' ? '模糊搜索：空格分隔多个关键词' : '精确搜索：连续文本匹配'}>
            <Select<ChatSearchMode> aria-label="匹配方式" size="small" variant="borderless" disabled={!search.open}
              value={search.mode} options={matchModes} virtual={false}
              onChange={(mode) => { search.setMode(mode); search.setExpanded(true); }}
              getPopupContainer={(trigger: HTMLElement) => trigger.closest<HTMLElement>('[data-chat-search-ui]') ?? document.body}
              styles={{ root: { width: '100%', color: s.textSecondary, fontSize: typography.fontSize.xs },
                popup: { listItem: { fontSize: typography.fontSize.xs } } }} />
          </span>
          {search.open && !search.expanded && <div className={styles.navigation}>
            <span>{search.results.length ? search.activeIndex + 1 : 0}/{search.results.length}</span>
            <button type="button" aria-label="上一条结果" disabled={search.busy || !search.activeIndex || !search.results.length} onClick={() => search.move(-1, true)}><UpOutlined /></button>
            <button type="button" aria-label="下一条结果" disabled={search.busy || search.activeIndex >= search.results.length - 1} onClick={() => search.move(1, true)}><DownOutlined /></button>
          </div>}
          <button type="button" disabled={!search.open} className={styles.icon} aria-label="关闭搜索" onClick={search.close}><CloseOutlined /></button>
          </div>
        </div>
        {search.open && (search.expanded || search.notice) && <div className={styles.dropdown}>
        {search.expanded && <>
          <div className={styles.filters}><span>范围</span>{(Object.keys(labels) as ChatSearchSource[]).map((source) => <button key={source} type="button" aria-pressed={search.sources.has(source)} onClick={() => {
            search.setSources((current) => { const next = new Set(current); if (next.has(source)) next.delete(source); else next.add(source); return next; });
          }}>{search.sources.has(source) ? '✓ ' : '+ '}{labels[source]}</button>)}</div>
          <div className={styles.resultHeading} aria-live="polite"><span>{search.busy ? '正在搜索…' : `${search.results.length} 条结果`}</span><span>{search.mode === 'fuzzy' ? '多关键词匹配' : '连续文本匹配'} · 对话顺序</span></div>
          {(historyState === 'partial' || historyState === 'error') && <div className={styles.warning}>仅搜索当前已恢复内容{historyState === 'error' ? ' · 历史加载失败' : ''}</div>}
          <ChatSearchResults search={search} listId={listId} empty={empty} />
          <div className={styles.footer}><span>↑ ↓ 选择</span><span>↵ 跳转</span><span>Esc 收起</span></div>
        </>}
        {search.notice && <div className={styles.warning} role="status">{search.notice}</div>}
        </div>}
      </section>
  </div>;
}


function ChatSearchResults({ search, listId, empty }: { search: ChatSearchController; listId: string; empty: string }) {
  const resultsRef = useRef<HTMLDivElement>(null);
  const virtualizer = useVirtualizer({
    count: search.results.length,
    getScrollElement: () => resultsRef.current,
    estimateSize: () => 90,
    getItemKey: (index) => search.results[index].id,
    overscan: 3,
  });
  useEffect(() => {
    if (search.results.length) virtualizer.scrollToIndex(search.activeIndex, { align: 'auto' });
  }, [search.activeId, search.results.length, virtualizer]);
  return <div ref={resultsRef} id={listId} role="listbox" aria-label="搜索结果" aria-busy={search.busy} className={styles.results}
    style={{ height: Math.min(360, Math.max(64, search.results.length * 90)) }}>
    {!search.results.length ? <div className={styles.empty}>{empty}</div> : (
      <div style={{ height: virtualizer.getTotalSize(), position: 'relative' }}>
        {virtualizer.getVirtualItems().map((row) => {
          const result = search.results[row.index];
          return <div role="option" id={`${listId}-${row.index}`} key={result.id} aria-selected={row.index === search.activeIndex}
            ref={virtualizer.measureElement} data-index={row.index} className={styles.result}
            style={{ position: 'absolute', top: 0, left: 0, width: '100%', transform: `translateY(${row.start}px)` }}
            onMouseDown={(event) => event.preventDefault()} onClick={() => search.select(row.index)}>
            <div className={styles.meta}><strong>{labels[result.source]}</strong><span>{fmtLocalTime(result.occurredAt)}</span><span className={styles.enter}>↵</span></div>
            <div className={styles.excerpt}><MatchText text={result.excerpt} ranges={result.excerptRanges} /></div>
          </div>;
        })}
      </div>
    )}
  </div>;
}
