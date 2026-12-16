'use client';

import { forwardRef, useEffect, useImperativeHandle, useRef, type KeyboardEvent } from 'react';
import { CaretRightOutlined, CloudOutlined, DesktopOutlined, FolderOutlined, InboxOutlined, LaptopOutlined, BranchesOutlined } from '@ant-design/icons';
import { Spin, Tooltip } from 'antd';
import { getSemantic, radius, space, typography } from '@/theme/tokens';
import { useTheme } from '@/theme/ThemeProvider';
import type { ChatTreeMention } from '../lib/composerChatTree';
import { AgentProviderIcon } from './AgentProviderIcon';
import { ComposerMatchText } from './ComposerMatchText';
import { useComposerChatTree, type ComposerTreeRow } from './useComposerChatTree';

export interface ComposerChatTreeHandle { handleKeyDown: (event: KeyboardEvent<HTMLTextAreaElement>) => boolean }

export const ComposerChatTree = forwardRef<ComposerChatTreeHandle, {
  chatId: string; query: string; onSelect: (mention: ChatTreeMention) => void;
  onActiveChange?: (id: string | undefined) => void;
}>(({ chatId, query, onSelect, onActiveChange }, ref) => {
  const { mode } = useTheme();
  const s = getSemantic(mode);
  const tree = useComposerChatTree(chatId, query);
  const container = useRef<HTMLDivElement>(null);
  const rowId = (key: string) => `composer-chat-tree-${chatId}-${encodeURIComponent(key)}`;
  const choose = (row: ComposerTreeRow) => { const mention = tree.activate(row); if (mention) onSelect(mention); };
  useImperativeHandle(ref, () => ({ handleKeyDown: (event) => {
    if (event.isPropagationStopped() || event.nativeEvent.isComposing) return false;
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      const items = tree.rows.filter((row) => !row.status || row.status === 'more' || row.status === 'error');
      const current = items.findIndex((row) => row.key === tree.active);
      const next = current < 0 ? (event.key === 'ArrowDown' ? 0 : items.length - 1)
        : (current + (event.key === 'ArrowDown' ? 1 : items.length - 1)) % items.length;
      if (items[next]) tree.focus(items[next].key);
      return true;
    }
    if (event.key === 'Enter' && !event.shiftKey || event.key === 'Tab') {
      // Consume confirmation even while loading/empty; it must never send "@".
      event.preventDefault();
      const row = tree.rows.find((item) => item.key === tree.active);
      if (row) choose(row);
      return true;
    }
    return false;
  } }));
  useEffect(() => {
    const element = [...(container.current?.querySelectorAll<HTMLElement>('[data-chat-tree-key]') ?? [])]
      .find((node) => node.dataset.chatTreeKey === tree.active);
    element?.scrollIntoView({ block: 'nearest' });
  }, [tree.active, tree.rows.length]);
  useEffect(() => {
    onActiveChange?.(tree.active && tree.rows.some((row) => row.key === tree.active) ? rowId(tree.active) : undefined);
  }, [chatId, tree.active, tree.rows, onActiveChange]);
  useEffect(() => () => onActiveChange?.(undefined), [onActiveChange]);

  const status = (label: string) => <div role="status" style={{ padding: `${space[2]}px ${space[3]}px`, color: s.textSecondary }}>{label}</div>;
  return <div id={`composer-chat-tree-${chatId}`} ref={container} role="tree" aria-label="按 DevBox 和 Task 选择 Chat">
    {tree.loading ? status('正在加载开发机…') : null}
    {tree.rootError ? <button type="button" onMouseDown={(event) => event.preventDefault()} onClick={tree.retry}>加载失败：{tree.rootError} · 重试</button> : null}
    {!tree.loading && !tree.rootError && !query && !tree.rows.length ? status('暂无可访问的 DevBox') : null}
    {tree.rows.map((row) => {
      const { node } = row;
      if (row.status === 'loading' || row.status === 'empty') return <div key={row.key} style={{ paddingLeft: space[3] + row.depth * space[5] }}>{status(row.label)}</div>;
      const selected = tree.active === row.key;
      const disabled = node?.kind === 'chat' && !node.mention?.enabled;
      const Icon = node?.kind === 'agent' ? DesktopOutlined : node?.kind === 'task' ? CloudOutlined
        : node?.kind === 'archive' ? InboxOutlined : node?.kind === 'local' ? LaptopOutlined
        : node?.kind === 'branch' ? BranchesOutlined : FolderOutlined;
      return <Tooltip key={row.key} title={disabled ? node?.mention?.detail : row.detail || node?.mention?.detail || row.label} placement="topLeft">
        <button id={rowId(row.key)} type="button" role="treeitem" aria-level={row.depth + 1}
          data-chat-tree-key={row.key} aria-selected={selected}
          aria-expanded={node && node.kind !== 'chat' ? tree.expanded.has(row.key) : undefined}
          aria-disabled={disabled} onMouseDown={(event) => event.preventDefault()}
          onMouseMove={() => { if (tree.active !== row.key) tree.focus(row.key); }} onClick={() => choose(row)}
          style={{ width: '100%', display: 'flex', alignItems: 'center', gap: space[2], minWidth: 0,
            padding: `${space[2]}px ${space[3]}px`, paddingLeft: space[3] + row.depth * space[5] + (node?.child ? space[3] : 0),
            border: 0, borderRadius: radius.sm, textAlign: 'left', cursor: disabled ? 'not-allowed' : 'pointer',
            color: disabled ? s.textDisabled : s.textPrimary, background: selected ? s.controlSelectedBg : 'transparent',
            fontSize: typography.fontSize.sm }}>
          <span style={{ width: 10, flexShrink: 0 }}>{node && node.kind !== 'chat'
            ? <CaretRightOutlined style={{ fontSize: 9, transform: tree.expanded.has(row.key) ? 'rotate(90deg)' : undefined }} /> : null}</span>
          {node ? node.kind === 'chat' ? <AgentProviderIcon provider={node.mention?.provider ?? 'codex'} style={{ color: s.textTertiary, flexShrink: 0 }} />
            : <Icon style={{ color: s.textTertiary, flexShrink: 0 }} /> : null}
          <span style={{ minWidth: 0, flex: 1 }}>
            <span style={{ display: 'block', overflow: 'hidden', whiteSpace: 'nowrap', textOverflow: 'ellipsis', fontWeight: node?.kind !== 'chat' ? 500 : 400 }}><ComposerMatchText value={row.label} query={query} /></span>
            {query && node?.mention?.detail ? <span style={{ display: 'block', fontSize: typography.fontSize.xs, color: s.textSecondary, overflow: 'hidden', whiteSpace: 'nowrap', textOverflow: 'ellipsis' }}>{node.mention.detail}</span> : null}
          </span>
          {node?.badge ? <span style={{ fontSize: typography.fontSize.xs, color: s.textTertiary, whiteSpace: 'nowrap' }}>{node.badge}</span> : null}
          {disabled ? <span style={{ fontSize: typography.fontSize.xs, whiteSpace: 'nowrap' }}>未生成 session</span> : null}
        </button>
      </Tooltip>;
    })}
    {query && tree.search.loading ? <div role="status" style={{ padding: space[3] }}><Spin size="small" /> 正在搜索 Chat…</div> : null}
    {query && !tree.search.loading && !tree.search.error && !tree.rows.length ? status('没有匹配的 Chat') : null}
  </div>;
});
ComposerChatTree.displayName = 'ComposerChatTree';
