'use client';

import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { ArrowLeftOutlined, CaretRightOutlined, CodeOutlined, MessageOutlined, RobotOutlined, UserOutlined } from '@ant-design/icons';
import { Avatar, Button, Empty, Skeleton, Space, Typography } from 'antd';
import type { ChatProvider } from '@/module/tasks/providers';
import { useTheme } from '@/theme/ThemeProvider';
import { getSemantic, radius, space, typography } from '@/theme/tokens';
import { useNotifications } from '../lib/NotificationContext';
import { completionLocations } from '../lib/notificationStore';
import { CompletionIndicator } from './CompletionIndicator';
import { ChatRunStateIndicator } from './ChatRunStateIndicator';
import type { ChatRunState } from '../tasks-chat-run-state';
import styles from './ConversationListPanel.module.css';

const { Text } = Typography;

export interface ConversationListItem {
  chatId: string | null;
  provider: ChatProvider | 'orca';
  title: string | null;
  ownerId: string;
  ownerName: string;
  ownerAvatar: string | null;
  runState?: ChatRunState;
}

export function ConversationListPanel<Conversation extends ConversationListItem>({
  chats, loading, error, onRetry, selectedChatId, onSelectChat, onBack, preview,
  emptyLabel, selectLabel, expandFirstOwner = false, itemKey = (chat) => chat.chatId, itemStatus,
}: {
  chats: Conversation[];
  loading: boolean;
  error?: string;
  onRetry: () => void;
  selectedChatId: string | null;
  onSelectChat: (chat: Conversation) => void;
  onBack?: () => void;
  preview: ReactNode;
  emptyLabel: string;
  selectLabel: string;
  expandFirstOwner?: boolean;
  itemKey?: (chat: Conversation) => string | null;
  itemStatus?: (chat: Conversation) => string | undefined;
}) {
  const { mode } = useTheme();
  const s = getSemantic(mode);
  const { chatCompletions } = useNotifications();
  const unreadCompletions = useMemo(() => completionLocations(chatCompletions), [chatCompletions]);
  const [expandedOwners, setExpandedOwners] = useState<Record<string, boolean>>({});
  const owners = useMemo(() => Object.values(Object.groupBy(chats, (chat) => chat.ownerId)), [chats]);
  const selectedOwnerId = selectedChatId ? chats.find((chat) => itemKey(chat) === selectedChatId)?.ownerId : undefined;

  useEffect(() => {
    if (selectedOwnerId) setExpandedOwners((current) => ({ ...current, [selectedOwnerId]: true }));
  }, [selectedChatId, selectedOwnerId]);

  if (loading && chats.length === 0) return <Skeleton active paragraph={{ rows: 6 }} style={{ padding: space[3] }} />;
  if (error && chats.length === 0) {
    return <Empty description={<Space direction="vertical">
      <Text role="alert" type="danger">{error}</Text><Button size="small" onClick={onRetry}>重试</Button>
    </Space>} style={{ paddingBlock: space[8] }} />;
  }
  if (chats.length === 0) {
    return <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={emptyLabel} style={{ paddingBlock: space[8] }} />;
  }

  return <div className={[styles.panel, onBack && styles.compact, preview && styles.selected].filter(Boolean).join(' ')}>
    <div className={styles.list} role="region" aria-label="会话列表" style={{ borderInlineEnd: `1px solid ${s.borderSecondary}`, padding: space[3] }}>
      {owners.map((group, index) => {
        if (!group?.length) return null;
        const { ownerId, ownerName, ownerAvatar } = group[0];
        const expanded = expandedOwners[ownerId] ?? (ownerId === selectedOwnerId || (index === 0 && expandFirstOwner));
        return <div key={ownerId} className="weacon-group" style={{ marginBottom: space[2] }}>
          <Button type="text" block aria-expanded={expanded} onClick={() => setExpandedOwners((current) => ({ ...current, [ownerId]: !expanded }))}
            style={{ justifyContent: 'flex-start', height: 'auto', gap: space[2], padding: `${space[2]}px ${space[3]}px` }}>
            <CaretRightOutlined aria-hidden style={{ fontSize: 9, transform: expanded ? 'rotate(90deg)' : undefined }} />
            <Avatar size={20} src={ownerAvatar || undefined} icon={<UserOutlined />} />
            <Text ellipsis style={{ flex: 1, minWidth: 0, textAlign: 'start' }}>{ownerName}</Text>
            {group.some((chat) => chat.runState === 'running') && <ChatRunStateIndicator state="running" label="有对话正在运行" />}
            <CompletionIndicator unread={group.some((chat) => chat.chatId !== null && unreadCompletions.chatIds.has(chat.chatId))}>
              <Text type="secondary" style={{ fontSize: typography.fontSize.xs }}>{group.length}</Text>
            </CompletionIndicator>
          </Button>
          {expanded && group.map((chat) => {
            const key = itemKey(chat);
            const status = itemStatus?.(chat);
            const selected = key !== null && selectedChatId === key;
            return <Button key={key} type="text"
            aria-current={selected ? true : undefined} onClick={() => onSelectChat(chat)}
            style={{ display: 'flex', width: `calc(100% - ${space[6] + space[2]}px)`, height: 'auto', justifyContent: 'flex-start', gap: space[2], margin: `0 ${space[2]}px ${space[1]}px ${space[6]}px`, padding: `${space[1]}px ${space[2]}px`, borderRadius: radius.sm, background: selected ? s.bgActive : undefined }}>
            {chat.provider === 'claude-code' || chat.provider === 'orca' ? <RobotOutlined aria-hidden /> : <CodeOutlined aria-hidden />}
            <MessageOutlined aria-hidden style={{ color: s.textTertiary }} />
            <Text ellipsis={{ tooltip: chat.title || '未命名对话' }} style={{ flex: 1, textAlign: 'start', minWidth: 0, fontSize: typography.fontSize.sm }}>{chat.title || '未命名对话'}</Text>
            {status && <Text type="secondary" style={{ fontSize: typography.fontSize.xs }}>{status}</Text>}
            <ChatRunStateIndicator state={chat.runState} />
            {chat.chatId !== null && unreadCompletions.chatIds.has(chat.chatId) ? <CompletionIndicator unread>{null}</CompletionIndicator> : null}
          </Button>;
          })}
        </div>;
      })}
    </div>
    <div className={styles.detail}>
      {onBack && preview ? <Button className={styles.back} type="text" icon={<ArrowLeftOutlined />} onClick={onBack} style={{ alignSelf: 'flex-start', margin: space[2] }}>返回会话列表</Button> : null}
      <div className={styles.detailBody}>
        {preview ?? <Empty description={selectLabel} style={{ height: '100%', display: 'flex', flexDirection: 'column', justifyContent: 'center' }} />}
      </div>
    </div>
  </div>;
}
