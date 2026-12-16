'use client';

import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import type { CSSProperties, KeyboardEvent, MouseEvent } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { Button, Empty, Flex, Input, Modal, Popover, Spin, Tabs, Typography } from 'antd';
import type { InputRef } from 'antd';
import { ArrowRightOutlined, DesktopOutlined, FileTextOutlined, LaptopOutlined, DownOutlined, ExclamationCircleOutlined, MessageOutlined, RightOutlined, SearchOutlined } from '@ant-design/icons';
import { useTheme } from '@/theme/ThemeProvider';
import { getSemantic, radius, space, typography } from '@/theme/tokens';
import { useTeamSpace } from '../(shell)/TeamSpaceContext';
import { withBase } from '../lib/basePath';
import { requestTaskChatReveal } from '../tasks-chat-reveal';
import {
  buildSearchEntries, searchEntryRows, selectedSearchRow, SEARCH_LABELS, SEARCH_TYPES, searchHighlightParts, searchSources,
  type GlobalSearchResponse, type GlobalSearchResult, type SearchSource, type SearchTab,
  type GlobalSearchRow,
} from '../lib/globalSearch';
import { fileMachineType, fileResourceDirectory, fileResourceSize, fileResourceType, isFileSearchPath, searchQueryError } from '../lib/globalFileSearch';
import { FileResourcePreview } from './FileResourcePreview';
import { GlobalSearchHistory } from './GlobalSearchHistory';
import { SEARCH_HISTORY_LIMIT, useGlobalSearchHistory } from './useGlobalSearchHistory';
import styles from './GlobalSearch.module.css';

const { Text } = Typography;
type SourceState = { loading: boolean; response?: GlobalSearchResponse; error?: string };
const idleState: Record<SearchSource, SourceState> = { metadata: { loading: false }, content: { loading: false }, files: { loading: false } };

function Highlight({ text, query }: { text: string; query: string }) {
  const { mode } = useTheme();
  const s = getSemantic(mode);
  return <>{searchHighlightParts(text, query).map((part, index) => part.match
    ? <mark key={index} style={{ background: s.controlSelectedBg, color: 'inherit', fontWeight: typography.fontWeight.semibold }}>{part.text}</mark>
    : part.text)}</>;
}

/** One instance in the persistent AppShell owns both the trigger and keyboard listener. */
export function GlobalSearch({ mobile = false }: { mobile?: boolean }) {
  const { mode } = useTheme();
  const s = getSemantic(mode);
  const router = useRouter();
  const { selectScope, user } = useTeamSpace();
  const { history, recordHistory, removeHistory, clearHistory } = useGlobalSearchHistory(user?.id);
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [tab, setTab] = useState<SearchTab>('all');
  const [revision, setRevision] = useState(0);
  const [sources, setSources] = useState(idleState);
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [selectionIsExplicit, setSelectionIsExplicit] = useState(false);
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [collapsedMachines, setCollapsedMachines] = useState<Set<string>>(new Set());
  const [shortcut, setShortcut] = useState('Ctrl K');
  const inputRef = useRef<InputRef>(null);
  const restoreFocusRef = useRef<HTMLElement | null>(null);
  const restoringFocusRef = useRef(false);
  const openRef = useRef(false);
  const versionRef = useRef(0);
  const controllersRef = useRef<AbortController[]>([]);
  const resultsCacheRef = useRef(new Map<string, Record<SearchSource, SourceState>>());
  const cacheOwnerRef = useRef(user?.id);
  const optionRefs = useRef(new Map<string, HTMLElement>());
  const listId = useId();
  const cleanQuery = query.trim();
  const queryError = searchQueryError(cleanQuery);
  const categoryQueryError = queryError ?? (cleanQuery.length > 200 && tab !== 'all' && tab !== 'file'
    ? '当前分类关键词最多 200 字；文件路径请切换至“文件资源”或“全部”。' : undefined);
  const requestedSources = searchSources(tab);
  const entries = useMemo(() => buildSearchEntries([
    ...(sources.metadata.response?.results ?? []), ...(sources.content.response?.results ?? []), ...(sources.files.response?.results ?? []),
  ], tab), [sources, tab]);
  const rows = useMemo(() => searchEntryRows(entries, expanded, collapsedMachines), [entries, expanded, collapsedMachines]);
  // Direct Session ID/file hits take automatic priority without stealing an explicit selection.
  // Other late matches retain the existing stable default selection.
  const defaultRow = rows[0]?.entry.machine ? rows.find((row) => row.entry === rows[0].entry && row.match) ?? rows[0] : rows[0];
  const preferredKey = !selectionIsExplicit && ['session', 'file'].includes(defaultRow?.entry.type ?? '') ? defaultRow.key : selectedKey;
  const activeIndex = selectedSearchRow(rows, preferredKey);
  const activeKey = rows[activeIndex]?.key ?? null;
  const activeRow = rows[activeIndex];
  const activeFileResult = (activeRow?.match ?? activeRow?.entry.matches[0])?.result;
  const activeFile = activeFileResult?.type === 'file' ? activeFileResult.file : undefined;
  const fileEntries = entries.filter((entry) => entry.machine);
  const fileCount = fileEntries.reduce((sum, entry) => sum + entry.matches.length, 0);
  const fileSummary = `${fileEntries.length} 台机器 · ${fileCount} 个文件`;
  const loading = requestedSources.some((source) => sources[source].loading);
  const warnings = requestedSources.flatMap((source) => sources[source].response?.warnings ?? []);
  const failures = requestedSources.flatMap((source) => sources[source].error ? [sources[source].error!] : []);
  const notices = [...new Set([...failures, ...warnings])];
  const hasMore = requestedSources.some((source) => {
    const response = sources[source].response;
    return response?.hasMore && (source === 'content' || tab === 'all'
      || !response.hasMoreTypes || response.hasMoreTypes.includes(tab));
  });

  const cancelRequests = useCallback(() => {
    versionRef.current += 1;
    controllersRef.current.forEach((controller) => controller.abort());
    controllersRef.current = [];
  }, []);

  const focusSearch = useCallback(() => inputRef.current?.focus({ cursor: 'end' }), []);
  const show = useCallback(() => {
    if (!openRef.current) {
      restoreFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      openRef.current = true;
      setOpen(true);
    } else focusSearch();
  }, [focusSearch]);
  const close = useCallback(() => {
    openRef.current = false;
    setOpen(false);
  }, []);

  useEffect(() => {
    setShortcut(/Mac|iPhone|iPad/.test(navigator.platform) ? '⌘ K' : 'Ctrl K');
    const handleKey = (event: globalThis.KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229 || event.repeat) return;
      if ((event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === 'k') {
        event.preventDefault();
        event.stopPropagation();
        show();
      }
    };
    // Capture also handles shortcuts while the chat composer owns focus.
    window.addEventListener('keydown', handleKey, true);
    return () => { window.removeEventListener('keydown', handleKey, true); cancelRequests(); };
  }, [show, cancelRequests]);

  useEffect(() => {
    // The persistent shell keeps completed searches in memory only. Tabs and
    // reopening also preserve the current query's in-flight requests.
    cancelRequests();
    setSelectedKey(null);
    setSelectionIsExplicit(false);
    setExpanded(new Set());
    setCollapsedMachines(new Set());
    setSources(idleState);
    if (cacheOwnerRef.current !== user?.id) {
      cacheOwnerRef.current = user?.id;
      resultsCacheRef.current.clear();
      setQuery('');
      return;
    }
    if (!cleanQuery || queryError) return;
    const cached = resultsCacheRef.current.get(cleanQuery);
    if (cached) {
      setSources(cached);
      recordHistory(cleanQuery);
      return;
    }
    const sourcesToFetch = searchSources('all').filter((source) => source === 'files' ? isFileSearchPath(cleanQuery) : cleanQuery.length <= 200);
    let nextSources: Record<SearchSource, SourceState> = {
      metadata: { loading: sourcesToFetch.includes('metadata') },
      content: { loading: sourcesToFetch.includes('content') },
      files: { loading: sourcesToFetch.includes('files') },
    };
    setSources(nextSources);
    function updateSource(source: SearchSource, state: SourceState) {
      nextSources = { ...nextSources, [source]: state };
      setSources(nextSources);
      if (sourcesToFetch.every((key) => !nextSources[key].loading && !nextSources[key].error)) {
        const cache = resultsCacheRef.current;
        cache.delete(cleanQuery);
        cache.set(cleanQuery, nextSources);
        if (cache.size > SEARCH_HISTORY_LIMIT) cache.delete(cache.keys().next().value!);
      }
    }
    const version = versionRef.current;
    const timer = window.setTimeout(() => {
      recordHistory(cleanQuery);
      for (const source of sourcesToFetch) {
        const controller = new AbortController();
        controllersRef.current.push(controller);
        const params = new URLSearchParams({ q: cleanQuery, type: 'all', source });
        void fetch(withBase(`/api/search?${params}`), { signal: controller.signal, cache: 'no-store' })
          .then(async (response) => {
            const body = await response.json();
            if (!response.ok || body.ok !== true) throw new Error('搜索暂时不可用，请稍后重试');
            if (version !== versionRef.current || controller.signal.aborted) return;
            if (body.query !== cleanQuery || !Array.isArray(body.results)) throw new Error('搜索结果异常，请重试');
            updateSource(source, { loading: false, response: body as GlobalSearchResponse });
          })
          .catch(() => {
            if (version !== versionRef.current || controller.signal.aborted) return;
            updateSource(source, {
              loading: false, error: `${source === 'files' ? '文件资源' : source === 'content' ? '聊天记录' : '平台内容'}搜索失败，请重新输入或稍后重试`,
            });
          });
      }
    }, 200);
    return () => { window.clearTimeout(timer); cancelRequests(); };
  }, [cleanQuery, queryError, revision, cancelRequests, recordHistory, user?.id]);

  useEffect(() => { setSelectedKey(activeKey); }, [activeKey]);

  useEffect(() => {
    if (open && activeKey) optionRefs.current.get(activeKey)?.scrollIntoView?.({ block: 'nearest' });
  }, [activeIndex, activeKey, open]);

  function navigate(result: GlobalSearchResult) {
    if (result.type === 'file') {
      const row = rows.find((item) => (item.match ?? item.entry.matches[0])?.result.id === result.id && (item.match || !item.entry.machine));
      if (row) selectResult(row.key);
      return;
    }
    if (result.teamId) selectScope({ kind: 'team', teamId: result.teamId });
    close();
    if (result.href.startsWith('/tasks?')) {
      // A shared Chat can be displayed under a different Task than its storage owner.
      const params = new URLSearchParams(result.href.slice('/tasks?'.length));
      const taskId = params.get('task');
      if (taskId) requestTaskChatReveal(taskId, params.get('chat'));
    }
    router.push(result.href);
  }

  function onResultClick(event: MouseEvent<HTMLAnchorElement>, result: GlobalSearchResult) {
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    navigate(result);
  }

  function toggleEntry(key: string) {
    selectResult(key);
    const machine = entries.some((entry) => entry.key === key && entry.machine);
    (machine ? setCollapsedMachines : setExpanded)((current) => {
      const next = new Set(current);
      if (next.has(key)) next.delete(key); else next.add(key);
      return next;
    });
  }

  function onSearchKeyDown(event: KeyboardEvent<HTMLElement>) {
    const focusedItem = event.target instanceof HTMLElement
      ? event.target.closest<HTMLElement>('[data-search-key]') : null;
    const fromInput = event.currentTarget === inputRef.current?.input;
    // The group's separate "open Chat" link keeps its native keyboard action.
    if (event.target instanceof HTMLElement && !fromInput && !focusedItem) return;
    if (event.nativeEvent.isComposing || event.keyCode === 229) {
      event.stopPropagation();
      return;
    }
    if (event.altKey || event.metaKey || event.ctrlKey) return;
    // The input uses virtual selection; a key originating in the tree acts on
    // its actual focused item, even when another row is selected.
    const index = focusedItem ? rows.findIndex((row) => row.key === focusedItem.dataset.searchKey) : activeIndex;
    if (index < 0) return;
    const expandWithSpace = event.key === ' ' && !fromInput && !rows[index]?.match
      && (rows[index]?.entry.machine || (rows[index]?.entry.chat && rows[index].entry.matches.length > 1));
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      if (rows.length) {
        const next = (index + (event.key === 'ArrowDown' ? 1 : -1) + rows.length) % rows.length;
        chooseRow(rows[next]);
      }
    } else if ((event.key === 'Enter' || expandWithSpace) && rows[index]) {
      event.preventDefault();
      const row = rows[index];
      if (!row.match && (row.entry.machine || (row.entry.chat && row.entry.matches.length > 1))) toggleEntry(row.entry.key);
      else navigate((row.match ?? row.entry.matches[0]).result);
    } else if (event.key === 'ArrowRight' && rows[index]) {
      const row = rows[index];
      if (!row.match && (row.entry.machine || (row.entry.chat && row.entry.matches.length > 1))) {
        event.preventDefault();
        if (row.entry.machine ? collapsedMachines.has(row.key) : !expanded.has(row.key)) toggleEntry(row.key);
        else if (rows[index + 1]) chooseRow(rows[index + 1]);
      }
    } else if (event.key === 'ArrowLeft' && rows[index]) {
      const row = rows[index];
      if (row.match || (row.entry.machine ? !collapsedMachines.has(row.entry.key) : expanded.has(row.entry.key))) {
        event.preventDefault();
        if (row.match) chooseRow({ key: row.entry.key, entry: row.entry });
        else toggleEntry(row.entry.key);
      }
    }
    function chooseRow(row: GlobalSearchRow) {
      selectResult(row.key);
      if (!fromInput) optionRefs.current.get(row.key)?.focus();
    }
  }

  function selectResult(key: string) {
    setSelectionIsExplicit(true);
    setSelectedKey(key);
  }

  const rowId = (key: string) => `${listId}-${encodeURIComponent(key)}`;
  const rowProps = (key: string, level: number) => ({
    id: rowId(key), role: 'treeitem', 'aria-level': level, 'aria-selected': activeKey === key,
    'data-search-key': key,
    tabIndex: activeKey === key ? 0 : -1,
    ref: (element: HTMLElement | null) => { if (element) optionRefs.current.set(key, element); else optionRefs.current.delete(key); },
    // Hover/focus only highlight via CSS. Click handlers and keyboard actions
    // commit selection, keeping the preview and layout stable under the pointer.
    style: { background: activeKey === key ? s.bgActive : undefined } as CSSProperties,
  });
  function renderMatch(row: GlobalSearchRow) {
    const match = row.match ?? row.entry.matches[0];
    if (match.result.type === 'file') return <button key={row.key} type="button" {...rowProps(row.key, row.entry.machine ? 2 : 1)}
      className={`${styles.result} ${styles.fileResult}`} onClick={() => navigate(match.result)}>
      <FileTextOutlined aria-hidden="true" className={styles.fileIcon} />
      <span className={styles.identity}>
        <span className={styles.resultTitle} title={match.result.title} style={{ fontWeight: typography.fontWeight.medium }}>{match.result.title}</span>
        <span className={styles.resultSubtitle} title={match.result.file?.path}>{fileResourceDirectory(match.result.file?.path ?? match.text)}</span>
        <span className={styles.resultSubtitle}>{fileResourceType(match.result.file?.path ?? match.text)} · {fileResourceSize(match.result.file?.size ?? 0)}</span>
      </span>
    </button>;
    return <Link key={row.key} {...rowProps(row.key, row.match ? 2 : 1)}
      href={match.result.href} prefetch={false} className={`${styles.result} ${row.match ? styles.child : ''}`}
      onClick={(event) => onResultClick(event, match.result)}>
      {row.match ? <>
        <span className={styles.resultSubtitle} style={{ color: s.textTertiary, fontSize: typography.fontSize.xs }}>{match.label}</span>
        <span className={styles.resultSnippet}><Highlight text={match.text} query={cleanQuery} /></span>
      </> : <>
        <Flex align="center" gap={space[3]}>
          {row.entry.chat && <MessageOutlined aria-hidden="true" style={{ color: s.textTertiary }} />}
          <span className={styles.identity}>
            <span className={styles.resultTitle} style={{ fontWeight: typography.fontWeight.medium }}><Highlight text={row.entry.title} query={cleanQuery} /></span>
            {row.entry.subtitle && <span className={styles.resultSubtitle} style={{ color: s.textTertiary, fontSize: typography.fontSize.sm }}><Highlight text={row.entry.subtitle} query={cleanQuery} /></span>}
          </span>
          {row.entry.chat && <span className={styles.count} style={{ color: s.textTertiary, fontSize: typography.fontSize.xs }}>1 项结果 <ArrowRightOutlined aria-hidden="true" /></span>}
        </Flex>
        {match.text && <span className={styles.resultSnippet} style={{ color: s.textSecondary, fontSize: typography.fontSize.sm }}>
          {row.entry.chat && <span style={{ color: s.textTertiary }}>{match.label} · </span>}<Highlight text={match.text} query={cleanQuery} />
        </span>}
      </>}
    </Link>;
  }
  return <>
    {mobile ? <Button type="text" icon={<SearchOutlined />} aria-label={`全局搜索（${shortcut}）`} onClick={show} /> : <Input
      className={styles.trigger}
      aria-label="全局搜索"
      placeholder="搜索平台内容、文件路径…"
      prefix={<SearchOutlined style={{ color: s.textTertiary }} />}
      suffix={<Text type="secondary" style={{ fontSize: typography.fontSize.xs, whiteSpace: 'nowrap' }}>{shortcut}</Text>}
      value={query}
      maxLength={4096}
      onFocus={() => { if (!restoringFocusRef.current) show(); }}
      onClick={show}
      onChange={(event) => { setQuery(event.target.value); show(); }}
      style={{ background: s.bgBase }}
    />}
    <Modal
      className={styles.searchModal}
      title={<Flex align="center" justify="space-between" gap={space[2]} style={{ paddingRight: space[6] }}>
        <span>搜索平台内容与文件资源</span>
        {notices.length > 0 && <Popover
          title={`${notices.length} 条搜索提示`}
          trigger={['hover', 'focus', 'click']}
          placement={mobile ? 'bottom' : 'bottomRight'}
          content={<div className={styles.warningDetails}>
            <ol className={styles.warningList} style={{ color: s.textSecondary, fontSize: typography.fontSize.sm }}>
              {notices.map((notice) => <li key={notice}>{notice}</li>)}
            </ol>
            <Button type="link" size="small" onClick={() => { resultsCacheRef.current.delete(cleanQuery); setRevision((current) => current + 1); }}
              style={{ paddingInline: 0, marginTop: space[2] }}
            >重试搜索</Button>
          </div>}
        >
          <Button type="text" size="small" className={styles.warningTrigger}
            aria-label={`${notices.length} 条搜索提示，展开查看详情`}
            icon={<ExclamationCircleOutlined aria-hidden="true" />}
            style={{ color: s.colorWarning, background: s.bgHover, borderRadius: radius.full, fontWeight: typography.fontWeight.medium }}
          >{notices.length}</Button>
        </Popover>}
      </Flex>}
      open={open}
      onCancel={close}
      footer={null}
      width={activeFile && !mobile ? 1120 : 760}
      centered={mobile}
      style={mobile ? { top: space[2] } : { top: activeFile ? '4vh' : '12vh' }}
      focusable={{ focusTriggerAfterClose: false }}
      afterOpenChange={(visible) => {
        if (visible) focusSearch();
        else if (restoreFocusRef.current?.isConnected) {
          restoringFocusRef.current = true;
          restoreFocusRef.current.focus();
          restoringFocusRef.current = false;
        }
      }}
      styles={{ body: { paddingTop: space[2] } }}
    >
      <Input
        ref={inputRef}
        placeholder="搜索 Session ID、Task、Chat、聊天记录，或粘贴文件绝对路径"
        aria-label="搜索关键词"
        status={categoryQueryError ? 'error' : undefined}
        aria-invalid={!!categoryQueryError}
        aria-describedby={categoryQueryError ? `${listId}-validation` : undefined}
        prefix={<SearchOutlined />}
        value={query}
        maxLength={4096}
        allowClear
        onChange={(event) => setQuery(event.target.value)}
        onKeyDown={onSearchKeyDown}
        role="combobox"
        aria-autocomplete="list"
        aria-haspopup="tree"
        aria-expanded={open && rows.length > 0}
        aria-controls={listId}
        aria-activedescendant={activeKey ? rowId(activeKey) : undefined}
      />
      {categoryQueryError && <Text type="danger" role="alert" id={`${listId}-validation`}
        style={{ display: 'block', marginTop: space[2] }}>{categoryQueryError}</Text>}
      <GlobalSearchHistory history={history} onRemove={removeHistory} onClear={clearHistory}
        onSelect={(value) => { setQuery(value); setTab('all'); recordHistory(value); focusSearch(); }} />
      <Tabs
        activeKey={tab}
        onChange={(key) => { setSelectedKey(null); setSelectionIsExplicit(false); setExpanded(new Set()); setCollapsedMachines(new Set()); setTab(key as SearchTab); }}
        size="small"
        items={(['all', ...SEARCH_TYPES] as SearchTab[]).map((type) => ({ key: type, label: SEARCH_LABELS[type] }))}
        style={{ marginTop: space[2] }}
        tabBarStyle={{ marginBottom: space[2] }}
      />
      {tab === 'session' && <Text type="secondary" style={{ display: 'block', marginBottom: space[2], fontSize: typography.fontSize.sm }}>
        按 Session ID 搜索全平台对话，支持其他用户的对话，按 Enter 打开查看。
      </Text>}
      {tab === 'file' && <Text type="secondary" style={{ display: 'block', marginBottom: space[2], fontSize: typography.fontSize.sm }}>
        粘贴完整绝对路径或 ~/ 路径，在自己的机器上查找文件；选中结果即可预览。
      </Text>}
      {(tab === 'all' || tab === 'message') && <Text type="secondary" style={{ display: 'block', marginBottom: space[2], fontSize: typography.fontSize.sm }}>
        聊天记录搜索完整会话文件，包含工具输出。
      </Text>}
      <div aria-live="polite" role="status">
        {loading && <Flex gap={space[2]} align="center" style={{ padding: `${space[2]}px 0`, color: s.textSecondary }}>
          <Spin size="small" />{sources.metadata.loading ? '正在搜索…' : sources.files.loading ? '正在检查机器上的文件…' : '正在搜索聊天记录…'}
        </Flex>}
      </div>
      <div className={activeFile ? styles.previewLayout : undefined} style={{
        '--search-border': s.borderSecondary, '--search-muted': s.textSecondary, '--search-surface': s.bgContainer,
        '--search-radius': `${radius.sm}px`, '--search-gap': `${space[3]}px`, '--search-unit': `${space[1]}px`,
        '--search-indent': `${space[6]}px`, '--search-code-size': `${typography.fontSize.sm}px`,
      } as CSSProperties}>
      <div id={listId} role="tree" aria-label="搜索结果" aria-busy={loading} className={styles.results}
        onKeyDown={onSearchKeyDown}
        style={{ '--search-hover': s.bgHover, '--search-border': s.border, '--search-text': s.textPrimary,
          '--search-muted': s.textSecondary, '--search-radius': `${radius.sm}px`, '--search-padding': `${space[2]}px ${space[3]}px`,
          '--search-unit': `${space[1]}px`, '--search-gap': `${space[3]}px`, '--search-indent': `${space[7]}px`,
          fontSize: typography.fontSize.base, color: s.textPrimary } as CSSProperties}>
        {entries.map((entry, index) => {
          const multiple = entry.chat && entry.matches.length > 1;
          const isExpanded = entry.machine ? !collapsedMachines.has(entry.key) : expanded.has(entry.key);
          const heading = index === 0 || entries[index - 1].type !== entry.type;
          const childListId = `${rowId(entry.key)}-children`;
          return <div key={entry.key} role="none">
            {heading && <Text type="secondary" style={{ display: 'block', padding: `${space[2]}px`, fontSize: typography.fontSize.xs }}>
              {entry.machine ? `文件资源 · ${fileSummary}` : `${SEARCH_LABELS[entry.type]} · ${entries.filter((item) => item.type === entry.type).length}`}
              {entry.chat && ' · 按 Chat 聚合'}
            </Text>}
            {entry.machine ? <div className={styles.machineGroup} role="none">
              <button type="button" {...rowProps(entry.key, 1)} className={`${styles.result} ${styles.chatHeader} ${styles.machineHeader}`}
                aria-expanded={isExpanded} aria-owns={isExpanded ? childListId : undefined} onClick={() => toggleEntry(entry.key)}>
                {isExpanded ? <DownOutlined aria-hidden="true" /> : <RightOutlined aria-hidden="true" />}
                {entry.machine.deviceType === 'local' ? <LaptopOutlined aria-hidden="true" /> : <DesktopOutlined aria-hidden="true" />}
                <span className={styles.identity} title={entry.title}><span className={styles.resultTitle}>{entry.title}</span></span>
                {fileMachineType(entry.machine.deviceType) && <span className={styles.typeBadge}>{fileMachineType(entry.machine.deviceType)}</span>}
                <span className={styles.count} style={{ color: s.textSecondary }}>{entry.matches.length}</span>
              </button>
              {isExpanded && <div id={childListId} role="group" className={styles.machineChildren} aria-label={`${entry.title}的文件`}>
                {entry.matches.map((match) => renderMatch({ key: `${entry.key}/${match.key}`, entry, match }))}
              </div>}
            </div> : entry.chat ? <div className={styles.chatGroup} style={{ borderColor: multiple && isExpanded ? s.border : 'transparent' }} role="none">
              {/* Keep the same Link and wrapper when late results add matches. */}
              {multiple ? <Link key={entry.key} {...rowProps(entry.key, 1)} href={entry.chat.href} prefetch={false}
                className={`${styles.result} ${styles.chatHeader}`}
                aria-expanded={isExpanded} aria-owns={isExpanded ? childListId : undefined}
                onClick={(event) => {
                  if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
                  event.preventDefault();
                  toggleEntry(entry.key);
                }}>
                <MessageOutlined aria-hidden="true" style={{ color: s.textTertiary }} />
                <span className={styles.identity}>
                  <span className={styles.resultTitle} style={{ fontWeight: typography.fontWeight.medium }}><Highlight text={entry.title} query={cleanQuery} /></span>
                  {entry.subtitle && <span className={styles.resultSubtitle} style={{ color: s.textTertiary, fontSize: typography.fontSize.sm }}><Highlight text={entry.subtitle} query={cleanQuery} /></span>}
                </span>
                <span className={styles.count} style={{ color: s.textTertiary, fontSize: typography.fontSize.xs }}>{entry.matches.length} 项结果</span>
                {isExpanded ? <DownOutlined aria-hidden="true" style={{ color: s.textTertiary, fontSize: typography.fontSize.xs }} /> : <RightOutlined aria-hidden="true" style={{ color: s.textTertiary, fontSize: typography.fontSize.xs }} />}
              </Link> : renderMatch({ key: entry.key, entry })}
              {multiple && isExpanded && <div id={childListId} role="group" className={styles.children} aria-label={`${entry.title}的匹配项`}>
                {entry.matches.map((match) => renderMatch({ key: `${entry.key}/${match.key}`, entry, match }))}
              </div>}
              {multiple && isExpanded && <div className={styles.chatFooter}>
                <span style={{ color: s.textTertiary, fontSize: typography.fontSize.xs }}>已显示当前返回的匹配项</span>
                <Link href={entry.chat!.href} prefetch={false} style={{ color: s.colorLink, fontSize: typography.fontSize.sm }}
                  onClick={(event) => onResultClick(event, { ...entry.matches[0].result, href: entry.chat!.href, teamId: entry.chat!.teamId })}>打开 Chat ↗</Link>
              </div>}
            </div> : renderMatch({ key: entry.key, entry })}
          </div>;
        })}
      </div>
      {open && activeFile && <FileResourcePreview key={`${activeFile.agentId}:${activeFile.path}`} file={activeFile} machine={activeFileResult?.subtitle} deviceType={activeFile.deviceType} />}
      </div>
      {!categoryQueryError && !loading && entries.length === 0 && <Empty image={Empty.PRESENTED_IMAGE_SIMPLE}
        description={!cleanQuery ? tab === 'session' ? '输入完整或部分 Session ID，搜索全平台对话' : tab === 'file' ? '输入文件的完整绝对路径或 ~/ 路径' : '输入关键词、Session ID 或文件路径开始搜索' : failures.length || warnings.length ? '部分内容未完成搜索，请重试' : tab === 'file' && cleanQuery && !isFileSearchPath(cleanQuery) ? '请输入完整绝对路径或 ~/ 路径' : '未找到结果，试试其他关键词或文件路径'}
      />}
      {hasMore && <Text type="secondary" style={{ display: 'block', paddingTop: space[2] }}>还有更多结果，请补充关键词缩小范围。</Text>}
      <Flex align="center" justify="space-between" gap={space[3]} className={activeFile ? styles.searchFooter : undefined}
        style={{ paddingTop: space[3], color: s.textSecondary, borderColor: s.borderSecondary, fontSize: typography.fontSize.xs }}>
        <span className={styles.shortcutHints}><kbd>↑ ↓</kbd> 选择 · <kbd>→</kbd> 展开 · <kbd>←</kbd> 收起 · <kbd>Enter</kbd> 打开 / 展开 · <kbd>Esc</kbd> 关闭</span>
        {fileCount > 0 && <span className={styles.count}>{fileSummary}</span>}
      </Flex>
    </Modal>
  </>;
}
