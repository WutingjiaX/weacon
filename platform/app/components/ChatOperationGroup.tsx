'use client';

import { RightOutlined } from '@ant-design/icons';
import { useCallback, useContext, useId, useState, type ReactNode } from 'react';
import { getSemantic, space, typography } from '@/theme/tokens';
import { ChatSearchContext, ChatSearchExpansionContext } from './ChatSearchContext';

/** Keep disclosure choices above virtual rows so scrolling does not reset them. */
export function useChatOperationExpansion(chatId: string) {
  const [state, setState] = useState({ chatId, keys: new Set<string>() });
  const toggleOperationGroup = useCallback((key: string) => {
    setState((previous) => {
      const keys = new Set(previous.chatId === chatId ? previous.keys : []);
      if (keys.has(key)) keys.delete(key);
      else keys.add(key);
      return { chatId, keys };
    });
  }, [chatId]);
  return {
    expandedOperationKeys: state.chatId === chatId ? state.keys : new Set<string>(),
    toggleOperationGroup,
  };
}

/** Tighten both sides of a disclosure without changing normal message spacing. */
export function chatOperationItemGap(item: { type: string }, next?: { type: string }) {
  if (!next) return 0;
  return item.type === 'operations' || next.type === 'operations' ? space[1] : space[4];
}

export function ChatOperationGroup({ count, expanded, onToggle, s, children, groupKey }: {
  groupKey?: string;
  count: number;
  expanded: boolean;
  onToggle: () => void;
  s: ReturnType<typeof getSemantic>;
  children: ReactNode;
}) {
  const contentId = useId();
  const navigation = useContext(ChatSearchContext);
  const { suppressedGroups, suppressGroup } = useContext(ChatSearchExpansionContext);
  const searchExpanded = navigation != null && navigation.rowKey === groupKey && !suppressedGroups.has(groupKey ?? '');
  const visible = expanded || searchExpanded;
  const toggle = () => {
    if (searchExpanded && groupKey) suppressGroup(groupKey);
    if (expanded || !searchExpanded) onToggle();
  };
  const label = `${count} 项操作 · 点击${visible ? '收起' : '展开'}`;
  return (
    <div>
      <button
        type="button"
        aria-expanded={visible}
        aria-controls={visible ? contentId : undefined}
        aria-label={label}
        title={label}
        onClick={toggle}
        style={{
          display: 'flex', alignItems: 'center', gap: space[1], height: 20,
          padding: 0, border: 0, background: 'none', color: s.textTertiary,
          fontFamily: 'inherit', fontSize: typography.fontSize.xs, lineHeight: '20px',
          cursor: 'pointer',
        }}
      >
        <RightOutlined aria-hidden style={{ fontSize: 10, transform: visible ? 'rotate(90deg)' : undefined, transition: 'transform var(--bx-dur-base) var(--bx-ease-standard)' }} />
        <span>{count}</span>
      </button>
      {visible && (
        <div id={contentId} style={{ display: 'flex', flexDirection: 'column', gap: space[2], paddingLeft: space[2], marginTop: space[1] }}>
          {children}
        </div>
      )}
    </div>
  );
}
