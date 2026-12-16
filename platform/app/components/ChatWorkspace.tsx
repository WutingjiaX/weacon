'use client';

import { useMemo, useRef, useState, type ReactNode } from 'react';
import { CodeOutlined, LoadingOutlined, MessageOutlined, PlusOutlined, ReloadOutlined, RobotOutlined, UserOutlined } from '@ant-design/icons';
import { Alert, Avatar, Button, Empty, Skeleton, Space, Tabs, Tooltip, Typography } from 'antd';
import { orcaStatusLabels } from '@/module/orca/types';
import { CHAT_STATUS_LABELS, type ChatStatus } from '@/module/tasks/chat-status';
import { useTheme } from '@/theme/ThemeProvider';
import { getSemantic, radius, space, typography } from '@/theme/tokens';
import { groupChatBoardItems, type ChatBoardItem } from '../lib/chatBoard';
import { BusinessTag } from './BusinessTag';
import { CreateChatTaskModal } from './CreateChatTaskModal';
import type { BoardCreationTask } from '../lib/boardChatCreation';
import { useChatBoardDrag } from '../lib/useChatBoardDrag';

const { Text, Title, Paragraph } = Typography;
export type ChatWorkspaceTab = 'overview' | 'work';

function StatusLabel({ status }: { status: ChatStatus | 'unset' }) {
  const type = status === 'done' ? 'success' : status === 'blocked' ? 'error' : status === 'in_review' ? 'warning' : 'neutral';
  return <BusinessTag type={type} compact>{status === 'unset' ? '未设置' : CHAT_STATUS_LABELS[status]}</BusinessTag>;
}

function ChatCard<T extends ChatBoardItem>({ item, onSelect, drag }: { item: T; onSelect: (item: T) => void; drag?: ReturnType<typeof useChatBoardDrag<T>> }) {
  const { mode } = useTheme();
  const s = getSemantic(mode);
  const { chat, task } = item;
  return <button type="button" data-chat-id={chat.chat_id} draggable={drag?.canDrag(item) ?? false}
    onDragStart={drag ? (event) => drag.start(event, item) : undefined} onDragEnd={drag?.end}
    onClick={() => { if (!drag || drag.allowClick()) onSelect(item); }} style={{
    display: 'block', width: '100%', textAlign: 'left', padding: space[3], border: `1px solid ${s.borderSecondary}`,
    borderRadius: radius.md, background: s.bgContainer, color: s.textPrimary, cursor: 'pointer', font: 'inherit',
    opacity: drag?.draggedId === chat.chat_id ? 0.5 : 1,
  }}>
    <div style={{ display: 'flex', alignItems: 'flex-start', gap: space[2], marginBottom: space[2] }}>
      <MessageOutlined style={{ marginTop: space[1], color: s.textTertiary }} />
      <Text strong style={{ overflowWrap: 'anywhere' }}>{chat.title || '未命名对话'}</Text>
      {drag?.pendingId === chat.chat_id ? <LoadingOutlined spin title="保存状态中" /> : null}
    </div>
    <Text type="secondary" ellipsis style={{ display: 'block', fontSize: typography.fontSize.xs, marginBottom: space[2] }}>{task.name}</Text>
    <div style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: space[2], fontSize: typography.fontSize.xs }}>
      <Avatar size={18} src={chat.owner_avatar || task.owner_avatar || undefined} icon={<UserOutlined />} />
      <Text type="secondary" ellipsis style={{ maxWidth: 120, fontSize: 'inherit' }}>{chat.owner_name || chat.owner_email || task.owner_name || task.owner_username || task.owner_email || chat.owner_sso_id || task.owner_sso_id}</Text>
      {!chat.orca && <span style={{ color: s.textTertiary }}>{chat.provider === 'claude-code' ? <RobotOutlined /> : <CodeOutlined />} {chat.provider}</span>}
      <Text type="secondary" style={{ fontSize: 'inherit' }}>{chat.orca ? orcaStatusLabels[chat.orca.status] : chat.chat_kind === 'feature-chat' ? '需求对话' : '任务对话'}</Text>
    </div>
    {chat.running || chat.run_state === 'stale' ? <div style={{ marginTop: space[2] }}>
      {chat.run_state === 'stale' ? <BusinessTag type="warning" compact>状态失联</BusinessTag>
        : <BusinessTag type="running" compact icon={<LoadingOutlined spin />}>运行中</BusinessTag>}
    </div> : null}
  </button>;
}

function OverviewSection<T extends ChatBoardItem>({ title, items, onSelect }: { title: string; items: T[]; onSelect: (item: T) => void }) {
  return <section style={{ marginTop: space[5] }}>
    <Title level={5}>{title} <Text type="secondary">{items.length}</Text></Title>
    {items.length === 0 ? <Text type="secondary">暂无{title}</Text> : <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(min(100%, 260px), 1fr))', gap: space[3] }}>
      {items.map((item) => <ChatCard key={item.chat.chat_id} item={item} onSelect={onSelect} />)}
    </div>}
  </section>;
}

export function ChatWorkspace<T extends ChatBoardItem>({ title, description, items, loading, error, activeTab, onTabChange, onRetry, onSelect, leadingAction, headerActions, creationTasks, creationDisabledReason, readOnly, onStatusChanged, emptyDescription = '暂无对话' }: {
  title: string;
  description?: string | null;
  items: T[];
  loading: boolean;
  error?: string;
  activeTab: ChatWorkspaceTab;
  onTabChange: (tab: ChatWorkspaceTab) => void;
  onRetry: () => void;
  onSelect: (item: T) => void;
  leadingAction?: ReactNode;
  headerActions?: ReactNode;
  emptyDescription?: string;
  creationTasks?: BoardCreationTask[];
  creationDisabledReason?: string;
  readOnly?: boolean;
  onStatusChanged?: (chatId: string, status: ChatStatus) => void;
}) {
  const { mode } = useTheme();
  const s = getSemantic(mode);
  const groups = useMemo(() => groupChatBoardItems(items), [items]);
  const drag = useChatBoardDrag({ items, readOnly, onStatusChanged, onRefresh: onRetry });
  const [creating, setCreating] = useState(false);
  const createDisabledReason = creationDisabledReason || (creationTasks?.length === 0 ? '暂无可用 Task' : undefined);
  const scroll = useRef<Record<ChatWorkspaceTab, number>>({ overview: 0, work: 0 });
  const content = useRef<HTMLDivElement>(null);
  const changeTab = (key: string) => {
    if (key !== 'overview' && key !== 'work') return;
    if (content.current) scroll.current[activeTab] = content.current.scrollTop;
    onTabChange(key);
    if (content.current) content.current.scrollTop = scroll.current[key];
  };
  return <div style={{ display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0 }}>
    <div style={{ padding: `${space[4]}px ${space[5]}px 0`, borderBottom: `1px solid ${s.borderSecondary}` }}>
      <div style={{ display: 'flex', gap: space[2], alignItems: 'center' }}>
        {leadingAction}
        <Title level={4} style={{ margin: 0, flex: 1, minWidth: 0, overflowWrap: 'anywhere' }}>{title}</Title>
        {headerActions}
        <Button size="small" icon={<ReloadOutlined />} loading={loading} onClick={onRetry}>刷新</Button>
        {creationTasks ? <Tooltip title={createDisabledReason}>
          <span style={{ display: 'inline-flex' }}>
            <Button size="small" type="primary" icon={<PlusOutlined />} onClick={() => setCreating(true)}
              disabled={Boolean(createDisabledReason)}>创建任务</Button>
          </span>
        </Tooltip> : null}
      </div>
      <Tabs activeKey={activeTab} onChange={changeTab} items={[{ key: 'overview', label: '概览' }, { key: 'work', label: `工作 · ${items.length}` }]} tabBarStyle={{ marginBottom: 0 }} />
    </div>
    {error ? <Alert type="error" showIcon title="对话加载失败" description={error} action={<Button size="small" onClick={onRetry}>重试</Button>} style={{ margin: space[3] }} /> : null}
    <div ref={content} style={{ flex: 1, minHeight: 0, overflow: 'auto', padding: space[5], background: s.bgBase }}>
      {error && items.length === 0 ? <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂时无法读取对话，请重试" />
        : loading && items.length === 0 ? <Skeleton active paragraph={{ rows: 8 }} /> : activeTab === 'overview' ? <>
        {description ? <Paragraph style={{ whiteSpace: 'pre-wrap' }}>{description}</Paragraph> : null}
        <Text type="secondary">共 {items.length} 个对话</Text>
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(100px, 1fr))', gap: space[3], marginTop: space[3] }}>
          {[...groups].filter(([status, rows]) => status !== 'unset' || rows.length > 0).map(([status, rows]) => <div key={status} style={{ padding: space[3], borderRadius: radius.md, border: `1px solid ${s.borderSecondary}`, background: s.bgContainer }}>
            <StatusLabel status={status} /><div style={{ fontSize: typography.fontSize.xl, marginTop: space[2] }}>{rows.length}</div>
          </div>)}
        </div>
        {items.length === 0 && !error ? <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={emptyDescription} style={{ paddingBlock: space[6] }} /> : null}
        <OverviewSection title="进行中的工作" items={groups.get('in_progress')!} onSelect={onSelect} />
        <OverviewSection title="待审核" items={groups.get('in_review')!} onSelect={onSelect} />
        <OverviewSection title="已阻塞" items={groups.get('blocked')!} onSelect={onSelect} />
      </> : <div style={{ display: 'flex', alignItems: 'stretch', gap: space[3], minHeight: '100%', width: '100%' }}>
        {[...groups].filter(([status, rows]) =>
          status !== 'backlog' && status !== 'todo' && (status !== 'unset' || rows.length > 0),
        ).map(([status, rows]) => <section key={status}
          aria-label={status === 'unset' ? '未设置' : CHAT_STATUS_LABELS[status]}
          onDragOver={(event) => drag.over(event, status)} onDrop={(event) => { void drag.drop(event, status); }}
          onDragLeave={(event) => { if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget)) drag.leave(); }}
          style={{ flex: '1 1 260px', minWidth: 150, maxWidth: 260, borderRadius: radius.md,
            background: drag.dropStatus === status ? s.bgHover : undefined,
            outline: drag.dropStatus === status ? `1px solid ${s.colorPrimary}` : undefined }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: space[2], marginBottom: space[3] }}><StatusLabel status={status} /><Text type="secondary">{rows.length}</Text></div>
          <Space orientation="vertical" size={space[3]} style={{ width: '100%' }}>
            {rows.map((item) => <ChatCard key={item.chat.chat_id} item={item} onSelect={onSelect} drag={drag} />)}
          </Space>
          {rows.length === 0 ? <Text type="secondary" style={{ display: 'block', padding: space[3] }}>暂无对话</Text> : null}
        </section>)}
      </div>}
    </div>
    {creating && creationTasks && !createDisabledReason ? <CreateChatTaskModal tasks={creationTasks} onCancel={() => setCreating(false)}
      onChanged={onRetry} onCreated={() => { setCreating(false); onRetry(); }} /> : null}
  </div>;
}
