'use client';

import { Button, Dropdown } from 'antd';
import { PlusOutlined } from '@ant-design/icons';
import type { DesktopProvider } from './DesktopTerminalPanel';
import { useMemo, type ReactNode } from 'react';
import { chatBoardItems, type ChatBoardChat, type ChatBoardTask } from '../lib/chatBoard';
import { ChatWorkspace, type ChatWorkspaceTab } from './ChatWorkspace';
import type { ChatStatus } from '@/module/tasks/chat-status';

export function TaskWorkspace({ task, chats, onSelectChat, onCreateDesktop, ...props }: {
  task: ChatBoardTask & { description?: string | null; agent_id?: string; repos?: Array<{ name: string; targetPath?: string }>; worktree_status?: string; archived_at?: string | null };
  chats: ChatBoardChat[];
  loading: boolean;
  activeTab: ChatWorkspaceTab;
  onTabChange: (tab: ChatWorkspaceTab) => void;
  error?: string;
  onRetry: () => void;
  onSelectChat: (chatId: string) => void;
  leadingAction?: ReactNode;
  headerActions?: ReactNode;
  onCreateDesktop?: (provider: DesktopProvider) => void;
  onStatusChanged?: (chatId: string, status: ChatStatus) => void;
}) {
  const items = useMemo(() => chatBoardItems([{ ...task, chats }]), [task, chats]);
  const creationTasks = task.agent_id ? [{ taskId: task.task_id, agentId: task.agent_id, name: task.name,
    cwdPath: task.repos?.length === 1 ? task.repos[0].targetPath || task.repos[0].name : '.' }] : [];
  return <ChatWorkspace {...props} title={task.name} description={task.description} items={items}
    onSelect={(item) => onSelectChat(item.chat.chat_id)}
    headerActions={onCreateDesktop ? <>{props.headerActions}<Dropdown trigger={['click']} menu={{
      items: [{ key: 'claude-code', label: 'Claude Code' }, { key: 'codex', label: 'Codex' }],
      onClick: ({ key }) => onCreateDesktop(key === 'codex' ? 'codex' : 'claude-code'),
    }}><Button size="small" type="primary" icon={<PlusOutlined />}>创建任务</Button></Dropdown></> : props.headerActions}
    creationTasks={onCreateDesktop ? undefined : creationTasks} creationDisabledReason={task.archived_at ? '任务已归档' : task.worktree_status !== 'ready' ? 'Task 工作区尚未就绪' : undefined}
    emptyDescription="该任务暂无对话" />;
}
