'use client';

import { Fragment, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import type { ChatRevealRequest } from '../tasks-chat-reveal';
import { Avatar, Button, Spin, Typography } from 'antd';
import { UserOutlined } from '@ant-design/icons';
import { TaskTreeToggle } from './TaskTreeToggle';
import { TreeExpandIcon } from './TreeExpandButton';
import { buildTaskSidebarTree, getTaskSidebarParentId, limitTaskSidebarRoots, type TaskSidebarTreeChat } from '../lib/taskChatSidebarTree';
import styles from './TaskTreeRow.module.css';

export const CHAT_LIST_COLLAPSED_LIMIT = 8;

interface ChatOwner extends TaskSidebarTreeChat {
  owner_sso_id?: string;
  owner_name?: string | null;
  owner_email?: string | null;
  owner_avatar?: string | null;
}

/** Keep the current order and window when an owner or pagination boundary hides a parent. */
export function renderTaskChatRows<T extends TaskSidebarTreeChat>(
  chats: T[],
  renderChat: (chat: T, index: number) => ReactNode,
): ReactNode[] {
  type ChatNode = { chat: T; index: number; children: ChatNode[] };
  const roots: ChatNode[] = [];
  const ancestors: ChatNode[] = [];
  for (const [index, chat] of chats.entries()) {
    const parentId = getTaskSidebarParentId(chat);
    while (ancestors.length > 0 && ancestors.at(-1)?.chat.chat_id !== parentId) {
      ancestors.pop();
    }
    const node: ChatNode = { chat, index, children: [] };
    (ancestors.at(-1)?.children ?? roots).push(node);
    ancestors.push(node);
  }

  function renderNode({ chat, index, children }: ChatNode): ReactNode {
    return <Fragment key={chat.chat_id}>
      {renderChat(chat, index)}
      {children.length > 0 ? <div className={styles.children}>{children.map(renderNode)}</div> : null}
    </Fragment>;
  }
  return roots.map(renderNode);
}

/** Group before pagination so every creator has an independent window of root chats. */
export function TaskChatList<T extends ChatOwner>({
  chats, visibleChats, shared, fallbackOwner, renderChat, reveal, loading, error, onRetry,
  rootById = buildTaskSidebarTree(chats, {}).rootById, expandedRoots, onStartSubtreePolling, onStopSubtreePolling,
}: {
  chats: T[];
  visibleChats: T[];
  shared: boolean;
  fallbackOwner: string;
  renderChat: (chat: T, index: number) => ReactNode;
  reveal?: ChatRevealRequest | null;
  loading?: boolean;
  error?: string;
  onRetry?: () => void;
  rootById?: ReadonlyMap<string, string>;
  expandedRoots?: Readonly<Record<string, boolean>>;
  onStartSubtreePolling?: (rootId: string) => void;
  onStopSubtreePolling?: (rootId: string) => void;
}) {
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});
  // Ordinary deep links preserve pagination. A lineage jump may reveal an older root.
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const owners = new Map<string, T>();
  const rootOwners = new Map<string, string>();
  for (const chat of chats) {
    if (rootById.get(chat.chat_id) !== chat.chat_id) continue;
    const ownerId = chat.owner_sso_id || fallbackOwner;
    rootOwners.set(chat.chat_id, ownerId);
    owners.set(ownerId, chat);
  }
  const grouped = shared && owners.size > 1;
  const targetRoot = reveal ? rootById.get(reveal.chatId) : undefined;
  const targetGroup = targetRoot ? grouped ? rootOwners.get(targetRoot) : 'all' : undefined;
  const groups = grouped
    ? [...owners].map(([id, owner]) => ({ id, owner, chats: [] as T[] }))
    : [{ id: 'all', owner: null, chats: visibleChats }];
  if (grouped) {
    const byOwner = new Map(groups.map((group) => [group.id, group.chats]));
    for (const chat of visibleChats) {
      const ownerId = rootOwners.get(rootById.get(chat.chat_id) ?? chat.chat_id) ?? fallbackOwner;
      byOwner.get(ownerId)?.push(chat);
    }
  }
  const sections = groups.map(({ id, owner, chats: groupChats }) => {
    const isCollapsed = grouped && collapsed[id] === true;
    const showAll = expanded[id] === true;
    const { chats: window, hiddenRoots } = limitTaskSidebarRoots(groupChats, CHAT_LIST_COLLAPSED_LIMIT);
    return { id, owner, isCollapsed, showAll, hiddenRoots, rows: showAll ? groupChats : window };
  });

  // Consume a jump once its root has loaded. A later poll or manual collapse must
  // not replay the jump just because the visible rows changed.
  const handledReveal = useRef<ChatRevealRequest | null>(null);
  const targetHidden = reveal?.expandChatList && targetGroup && sections.some((section) =>
    section.id === targetGroup && !section.rows.some((chat) => chat.chat_id === targetRoot));
  useEffect(() => {
    if (!reveal || !targetGroup || !targetRoot || handledReveal.current === reveal) return;
    handledReveal.current = reveal;
    setCollapsed((current) => current[targetGroup] ? { ...current, [targetGroup]: false } : current);
    if (targetHidden) setExpanded((current) => ({ ...current, [targetGroup]: true }));
  }, [reveal, targetGroup, targetRoot, targetHidden]);

  const wantedPolls = sections.flatMap((section) => section.isCollapsed || !expandedRoots ? [] : section.rows.filter((chat) => (
    rootById.get(chat.chat_id) === chat.chat_id && chat.tree_has_children !== false && expandedRoots[chat.chat_id]
  )).map((chat) => chat.chat_id));
  const wantedPollKey = JSON.stringify(wantedPolls);
  const activePolls = useRef(new Set<string>());
  const pollingCallbacks = useRef({ onStartSubtreePolling, onStopSubtreePolling });
  pollingCallbacks.current = { onStartSubtreePolling, onStopSubtreePolling };

  useLayoutEffect(() => {
    const wanted = new Set<string>(JSON.parse(wantedPollKey));
    for (const id of activePolls.current) {
      if (wanted.has(id)) continue;
      pollingCallbacks.current.onStopSubtreePolling?.(id);
      activePolls.current.delete(id);
    }
  }, [wantedPollKey]);
  useLayoutEffect(() => () => {
    for (const id of activePolls.current) pollingCallbacks.current.onStopSubtreePolling?.(id);
    activePolls.current.clear();
  }, []);
  useEffect(() => {
    if (!pollingCallbacks.current.onStartSubtreePolling) return;
    for (const id of JSON.parse(wantedPollKey) as string[]) {
      if (activePolls.current.has(id)) continue;
      pollingCallbacks.current.onStartSubtreePolling(id);
      activePolls.current.add(id);
    }
  }, [wantedPollKey]);

  const feedback = error ? <Button type="link" size="small" title={error} onClick={onRetry}>重试加载对话</Button> : null;
  if (chats.length === 0) return feedback ?? (loading ? <Spin size="small" aria-label="正在加载对话" /> : (
    <Typography.Text type="secondary" className={styles.hint}>暂无对话</Typography.Text>
  ));

  return <>{feedback}{sections.map(({ id, owner, isCollapsed, showAll, hiddenRoots, rows }) => {
    const label = owner?.owner_name || owner?.owner_email || id;
    return <div key={id}>
      {grouped ? <Button
        type="text"
        block
        className={styles.branchButton}
        aria-expanded={!isCollapsed}
        onClick={() => setCollapsed((current) => ({ ...current, [id]: !current[id] }))}
      >
        <span className={styles.leafInset}><TreeExpandIcon expanded={!isCollapsed} /></span>
        <Avatar size={20} src={owner?.owner_avatar || undefined} icon={<UserOutlined />} style={{ flexShrink: 0 }} />
        <Typography.Text ellipsis title={label}>{label}</Typography.Text>
      </Button> : null}
      {!isCollapsed ? <div className={grouped ? styles.children : undefined}>
        {renderTaskChatRows(rows, renderChat)}
        {hiddenRoots > 0 ? <TaskTreeToggle
          expanded={showAll}
          vertical
          label={showAll ? '收起列表' : `查看其余 ${hiddenRoots} 条对话`}
          onToggle={() => setExpanded((current) => ({ ...current, [id]: !current[id] }))}
        /> : null}
      </div> : null}
    </div>;
  })}</>;
}
