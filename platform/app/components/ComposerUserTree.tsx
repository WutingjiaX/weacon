'use client';

import { forwardRef, useEffect, useState, type CSSProperties } from 'react';
import { UserOutlined } from '@ant-design/icons';
import { Avatar, Spin } from 'antd';
import type { UserMentionChat, UserSessionReferenceCandidate } from '@/module/tasks/user-session-reference-sources';
import { providerLabel } from '@/module/tasks/providers';
import { useTheme } from '@/theme/ThemeProvider';
import { getSemantic, radius, space, typography } from '@/theme/tokens';
import { treeJson } from '../lib/composerChatTree';
import { AgentProviderIcon } from './AgentProviderIcon';
import { BusinessTag } from './BusinessTag';
import type { ComposerChatTreeHandle } from './ComposerChatTree';
import { ComposerMatchText, fuzzyMatch } from './ComposerMatchText';
import { TreeExpandButton, TREE_EXPAND_BUTTON_SIZE } from './TreeExpandButton';
import { useComposerTreeNavigation } from './useComposerTreeNavigation';

type UserItem = Omit<UserSessionReferenceCandidate, 'sources' | 'name'> & { id: string };
interface Props {
  chatId: string;
  query: string;
  onSelect: (mention: UserItem | UserMentionChat) => void;
  onActiveChange?: (id: string | undefined) => void;
}
interface Row {
  key: string;
  item: UserItem | UserMentionChat;
  expanded?: boolean;
  toggle?: () => void;
  activate?: () => void;
  duplicate?: boolean;
}

const ellipsis: CSSProperties = { display: 'block', overflow: 'hidden', whiteSpace: 'nowrap', textOverflow: 'ellipsis' };

function selectionHint(item: Row['item']): string {
  if (item.kind === 'chat') {
    if (!item.enabled) return '未生成会话';
    return item.singleOnly ? '仅可单选' : '';
  }
  if (item.sessionCount) return `${item.sessionCount} / ${item.chatCount} 可引用`;
  return item.chats?.some((chat) => chat.enabled) ? '仅可单选' : '暂无可用会话';
}

export const ComposerUserTree = forwardRef<ComposerChatTreeHandle, Props>(function ComposerUserTree(
  { chatId, query, onSelect, onActiveChange }, ref,
) {
  const { mode } = useTheme();
  const s = getSemantic(mode);
  const [users, setUsers] = useState<UserItem[]>();
  const [error, setError] = useState('');
  const [revision, setRevision] = useState(0);
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const treeId = `composer-user-tree-${chatId}`;

  // One authorized snapshot per open menu. Typing and expanding never request source DevBoxes.
  useEffect(() => {
    const controller = new AbortController();
    // A fresh @ resets the previous tab to Skill on the next render.
    const timer = window.setTimeout(() => {
      void treeJson<{ items: UserItem[] }>(
        `/api/tasks/chat/${encodeURIComponent(chatId)}/mentions?kinds=user&includeUserChats=1`, controller.signal,
      ).then(({ items }) => {
        if (!controller.signal.aborted) setUsers(items);
      }).catch((cause) => {
        if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : '用户加载失败');
      });
    }, 0);
    return () => { window.clearTimeout(timer); controller.abort(); };
  }, [chatId, revision]);

  const rows: Row[] = [];
  let firstUser: string | undefined;
  let firstChat: string | undefined;
  for (const user of users ?? []) {
    const match = [user.label, user.email, user.userId].some((text) => text && fuzzyMatch(text, query));
    const chats = user.chats ?? [];
    const visible = match ? chats : chats.filter((chat) => fuzzyMatch(chat.label, query) || fuzzyMatch(chat.taskName, query));
    if (!match && !visible.length) continue;
    const open = expanded[user.id] ?? !match;
    const toggle = visible.length ? () => {
      setActive(user.id);
      setExpanded((current) => ({ ...current, [user.id]: !open }));
    } : undefined;
    rows.push({ key: user.id, item: user, expanded: toggle && open, toggle,
      activate: user.enabled ? () => onSelect(user) : undefined });
    if (match && (user.enabled || toggle)) firstUser ??= user.id;
    if (!open) continue;
    const counts = new Map<string, number>();
    for (const chat of visible) counts.set(chat.label, (counts.get(chat.label) ?? 0) + 1);
    for (const chat of visible) {
      if (chat.enabled) firstChat ??= chat.id;
      rows.push({ key: chat.id, item: chat, duplicate: counts.get(chat.label)! > 1,
        activate: chat.enabled ? () => onSelect(chat) : undefined });
    }
  }
  const retry = () => { setError(''); setRevision((current) => current + 1); };
  const { activeKey, setActive, container } = useComposerTreeNavigation(
    ref, treeId, error ? [{ key: 'retry', activate: retry }] : rows, onActiveChange,
    error ? 'retry' : firstUser ?? firstChat ?? null,
  );
  useEffect(() => { setActive(''); setExpanded({}); }, [query, setActive]);

  const status = { padding: space[3], color: s.textSecondary, fontSize: typography.fontSize.sm };
  return <div id={treeId} ref={container} role="tree" aria-label="引用当前需求下的用户或对话"
    onMouseDown={(event) => event.preventDefault()}>
    {error ? <button type="button" id={`${treeId}-retry`} role="treeitem" onClick={retry}
      style={{ ...status, border: 0, background: s.controlSelectedBg, borderRadius: radius.sm, cursor: 'pointer' }}>
      {error} · 重试
    </button> : !users ? <div role="status" style={status}><Spin size="small" /> 正在加载用户…</div>
      : !rows.length ? <div role="status" style={status}>{query ? '没有匹配的用户或对话' : '暂无同一需求下的其他用户对话'}</div>
      : <div style={{ ...status, paddingBlock: space[2], fontSize: typography.fontSize.xs }}>
          选择用户可引用本需求下的可用对话，点箭头可单选对话。
        </div>}
    {rows.map(({ key, item, expanded: open, toggle, activate, duplicate }) => {
      const isUser = item.kind === 'user';
      const selected = key === activeKey;
      const detail = isUser ? item.email || item.userId
        : `${item.taskName} · ${providerLabel(item.provider)}${duplicate ? ` · ${item.chatId.slice(0, 8)}` : ''}`;
      const summary = selectionHint(item);
      return <div key={key} id={`${treeId}-${encodeURIComponent(key)}`} role="treeitem" aria-level={isUser ? 1 : 2}
        aria-selected={selected} aria-expanded={open} aria-disabled={!toggle && !activate}
        onMouseMove={() => { if (!selected && (activate || toggle)) setActive(key); }}
        style={{ display: 'flex', minWidth: 0, alignItems: 'center', borderRadius: radius.sm,
          paddingLeft: space[2] + (toggle ? 0 : TREE_EXPAND_BUTTON_SIZE) + (isUser ? 0 : space[6]),
          background: selected ? s.controlSelectedBg : 'transparent' }}>
        {toggle && <TreeExpandButton expanded={Boolean(open)} onToggle={toggle} label={`${open ? '收起' : '展开'} ${item.label} 的对话`} />}
        <button type="button" disabled={!activate} title={`${item.label} · ${detail}`} onClick={activate} onFocus={() => setActive(key)}
          style={{ flex: 1, display: 'flex', alignItems: 'center', minWidth: 0, gap: space[2], padding: space[2],
            border: 0, background: 'transparent', textAlign: 'left', fontSize: typography.fontSize.sm,
            color: activate ? s.textPrimary : s.textDisabled, cursor: activate ? 'pointer' : 'not-allowed' }}>
          {isUser ? <Avatar size={24} src={item.avatar} icon={<UserOutlined />} aria-hidden style={{ flexShrink: 0 }} />
            : <AgentProviderIcon provider={item.provider} decorative style={{ color: s.textSecondary }} />}
          <span style={{ flex: 1, minWidth: 0 }}>
            <span style={{ ...ellipsis, fontWeight: isUser ? typography.fontWeight.semibold : typography.fontWeight.regular }}>
              <ComposerMatchText value={item.label} query={query} />
            </span>
            <span style={{ ...ellipsis, color: s.textSecondary, fontSize: typography.fontSize.xs }}>
              <ComposerMatchText value={detail} query={query} />
            </span>
          </span>
          {summary && <span style={{ flexShrink: 0, color: s.textSecondary, fontSize: typography.fontSize.xs }}>{summary}</span>}
          {!isUser && <BusinessTag compact>{item.chatKind === 'agent-chat' ? 'Agent Chat' : 'Chat'}</BusinessTag>}
        </button>
      </div>;
    })}
  </div>;
});
