'use client';

import { forwardRef, useCallback, useEffect, useRef, useState } from 'react';
import { CaretRightOutlined, DesktopOutlined, FolderOutlined } from '@ant-design/icons';
import { useTheme } from '@/theme/ThemeProvider';
import { getSemantic, radius, space, typography } from '@/theme/tokens';
import { devboxMentionToken, type DevboxTargetMention } from '../lib/chatDevboxTarget.mjs';
import { treeJson } from '../lib/composerChatTree';
import { ComposerMatchText } from './ComposerMatchText';
import { useComposerTreeNavigation } from './useComposerTreeNavigation';
import type { ComposerChatTreeHandle } from './ComposerChatTree';

interface TargetTask { taskId: string; name: string }
interface TargetDevbox { devboxId: string; name: string; status: string; tasks?: TargetTask[] }
interface Page<T> { items: T[]; nextCursor: string | null; loading?: boolean; error?: string }
interface Row {
  key: string;
  label: string;
  detail?: string;
  depth?: 1;
  devbox?: TargetDevbox;
  task?: TargetTask;
  expanded?: boolean;
  activate?: () => void;
  toggle?: () => void;
}

function emptyPage<T>(): Page<T> { return { items: [], nextCursor: null }; }

function mergeTasks(previous: TargetTask[], next: TargetTask[]) {
  return [...new Map([...previous, ...next].map((task) => [task.taskId, task])).values()];
}

function mergeDevboxes(previous: TargetDevbox[], next: TargetDevbox[]) {
  const merged = new Map(previous.map((devbox) => [devbox.devboxId, devbox]));
  for (const devbox of next) {
    const before = merged.get(devbox.devboxId);
    merged.set(devbox.devboxId, before && (before.tasks || devbox.tasks)
      ? { ...devbox, tasks: mergeTasks(before.tasks ?? [], devbox.tasks ?? []) } : devbox);
  }
  return [...merged.values()];
}

function repeatedNames(items: Array<{ name: string }>) {
  const seen = new Set<string>();
  const repeats = new Set<string>();
  for (const { name } of items) {
    if (seen.has(name)) repeats.add(name);
    seen.add(name);
  }
  return repeats;
}

interface Props {
  chatId: string;
  query: string;
  onSelect: (target: DevboxTargetMention) => void;
  onActiveChange?: (id: string | undefined) => void;
}

export const ComposerDevboxTree = forwardRef<ComposerChatTreeHandle, Props>(function ComposerDevboxTree(props, ref) {
  const query = props.query.trim();
  return <DevboxTreePage key={`${props.chatId}:${query}`} {...props} query={query} ref={ref} />;
});

const DevboxTreePage = forwardRef<ComposerChatTreeHandle, Props>(function DevboxTreePage({ chatId, query, onSelect, onActiveChange }, ref) {
  const { mode } = useTheme();
  const s = getSemantic(mode);
  const [root, setRoot] = useState<Page<TargetDevbox>>({ ...emptyPage<TargetDevbox>(), loading: true });
  const [expanded, setExpanded] = useState<Record<string, Page<TargetTask>>>({});
  const requests = useRef(new Map<string, AbortController>());

  const load = useCallback(async <T,>(key: string, devboxId: string | undefined, page: Page<T>, save: (page: Page<T>) => void,
    merge: (previous: T[], next: T[]) => T[]) => {
    if (requests.current.has(key)) return;
    const controller = new AbortController();
    requests.current.set(key, controller);
    save({ ...page, loading: true, error: undefined });
    try {
      const params = new URLSearchParams({ scope: 'devbox-targets' });
      if (query) params.set('q', query);
      if (devboxId) params.set('devboxId', devboxId);
      if (page.nextCursor) params.set('after', page.nextCursor);
      const result = await treeJson<Page<T>>(`/api/tasks/chat/${encodeURIComponent(chatId)}/mentions?${params}`, controller.signal);
      if (controller.signal.aborted) return;
      if (result.nextCursor && result.nextCursor === page.nextCursor) throw new Error('分页状态异常');
      save({ items: merge(page.items, result.items), nextCursor: result.nextCursor });
    } catch (error) {
      if (!controller.signal.aborted) save({ ...page, loading: false, error: error instanceof Error ? error.message : '加载失败' });
    } finally {
      if (requests.current.get(key) === controller) requests.current.delete(key);
    }
  }, [chatId, query]);

  useEffect(() => {
    const pending = requests.current;
    const timer = window.setTimeout(() => void load('root', undefined, emptyPage<TargetDevbox>(), setRoot, mergeDevboxes), query ? 150 : 0);
    return () => {
      window.clearTimeout(timer);
      pending.forEach((controller) => controller.abort());
      pending.clear();
    };
  }, [load, query]);

  const select = (devbox: TargetDevbox, task?: TargetTask) => {
    const ids = { devboxId: devbox.devboxId, ...(task ? { taskId: task.taskId } : {}) };
    onSelect({ kind: 'devbox', ...ids, label: task ? `${devbox.name} / ${task.name}` : devbox.name, token: devboxMentionToken(ids) });
  };
  const rows: Row[] = [];
  function appendPageStatus<T>(key: string, page: Page<T>, reload: () => void, empty: string, depth?: 1) {
    if (page.loading) rows.push({ key: `${key}:loading`, label: depth ? '正在加载 Task…' : query ? '正在搜索…' : '正在加载 DevBox…', depth });
    else if (page.error) rows.push({ key: `${key}:retry`, label: `${page.error} · 重试`, depth, activate: reload });
    else if (page.nextCursor) rows.push({ key: `${key}:more`, label: '加载更多', depth, activate: reload });
    else if (!page.items.length) rows.push({ key: `${key}:empty`, label: empty, depth });
  }

  const duplicateDevboxNames = repeatedNames(root.items);
  for (const devbox of root.items) {
    const key = `devbox:${devbox.devboxId}`;
    const childPage = expanded[devbox.devboxId];
    const saveChild = (page: Page<TargetTask>) => setExpanded((current) => ({ ...current, [devbox.devboxId]: page }));
    const loadChild = (page: Page<TargetTask>) => void load(key, devbox.devboxId, page, saveChild, mergeTasks);
    const toggle = query ? undefined : () => {
      setActive(key);
      if (!childPage) { loadChild(emptyPage()); return; }
      requests.current.get(key)?.abort();
      requests.current.delete(key);
      setExpanded((current) => {
        const next = { ...current };
        delete next[devbox.devboxId];
        return next;
      });
    };
    rows.push({ key, label: devbox.name, detail: duplicateDevboxNames.has(devbox.name) ? devbox.devboxId : undefined,
      devbox, activate: () => select(devbox), expanded: Boolean(childPage), toggle });
    const tasks = (query ? devbox.tasks : childPage?.items) ?? [];
    const duplicateTaskNames = repeatedNames(tasks);
    for (const task of tasks) {
      rows.push({ key: `${key}:task:${task.taskId}`, depth: 1, label: task.name,
        detail: duplicateTaskNames.has(task.name) ? task.taskId : undefined, devbox, task, activate: () => select(devbox, task) });
    }
    if (childPage) appendPageStatus(key, childPage, () => loadChild(childPage), '暂无可创建 Chat 的 Task', 1);
  }
  appendPageStatus('root', root, () => void load('root', undefined, root, setRoot, mergeDevboxes), query ? '没有匹配的 DevBox 或 Task' : '暂无可用 DevBox');
  const treeId = `composer-devbox-tree-${chatId}`;
  const { activeKey, setActive, container } = useComposerTreeNavigation(ref, treeId, rows, onActiveChange);

  const options = rows.map((row) => {
    const id = `${treeId}-${encodeURIComponent(row.key)}`;
    const selected = row.key === activeKey;
    const icon = row.task ? <FolderOutlined /> : row.devbox ? <DesktopOutlined /> : null;
    const paddingLeft = space[3] + (row.depth ? query ? space[5] : 32 + space[3] : 0);
    const label = row.task ? `${row.devbox?.name} / ${row.label}` : row.label;
    const fullLabel = row.detail ? `${label} · ${row.detail}` : label;
    if (!row.activate) return <div key={row.key} role="status" style={{ padding: space[2], paddingLeft, color: s.textSecondary, fontSize: typography.fontSize.xs }}>{row.label}</div>;
    return <div key={row.key} id={id} role="treeitem" aria-selected={selected} aria-level={row.depth ? 2 : 1} aria-expanded={row.toggle ? row.expanded : undefined}
      onMouseMove={() => { if (!selected) setActive(row.key); }}
      style={{ display: 'flex', alignItems: 'stretch', paddingLeft, borderRadius: radius.sm, background: selected ? s.controlSelectedBg : 'transparent' }}>
      {row.toggle && <button type="button" aria-label={`${row.expanded ? '收起' : '展开'} ${row.label} 的 Task`} aria-expanded={row.expanded}
        onMouseDown={(event) => event.preventDefault()} onClick={row.toggle}
        style={{ width: 32, flexShrink: 0, border: 0, borderRadius: radius.sm, background: 'transparent', color: s.textSecondary, cursor: 'pointer' }}>
        <CaretRightOutlined style={{ fontSize: 10, transform: row.expanded ? 'rotate(90deg)' : undefined }} />
      </button>}
      <button type="button" aria-label={row.task || row.detail ? fullLabel : undefined} title={fullLabel}
        onMouseDown={(event) => event.preventDefault()} onClick={row.activate} onFocus={() => setActive(row.key)}
        style={{ flex: 1, minWidth: 0, display: 'flex', alignItems: 'center', gap: space[2], padding: `${space[2]}px ${space[3]}px`, border: 0,
          borderRadius: radius.sm, background: 'transparent', textAlign: 'left', color: s.textPrimary, cursor: 'pointer', fontSize: typography.fontSize.sm }}>
        {icon && <span style={{ color: s.textTertiary, flexShrink: 0 }}>{icon}</span>}
        <span style={{ minWidth: 0, flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}><ComposerMatchText value={row.label} query={query} /></span>
        {row.detail && <span style={{ color: s.textTertiary, fontSize: typography.fontSize.xs, flexShrink: 0 }}>{row.detail.slice(-8)}</span>}
        {!row.task && row.devbox?.status === 'offline' && <span style={{ color: s.textSecondary, fontSize: typography.fontSize.xs, flexShrink: 0 }}>离线</span>}
      </button>
    </div>;
  });
  return <>
    <div id={`${treeId}-hint`} style={{ padding: `${space[2]}px ${space[3]}px`, color: s.textSecondary, fontSize: typography.fontSize.xs }}>
      可直接选择 DevBox，也可展开选择 Task。
    </div>
    <div id={treeId} ref={container} role="tree" aria-label="按 DevBox 和 Task 选择目标" aria-describedby={`${treeId}-hint`}>
      {options}
    </div>
  </>;
});
