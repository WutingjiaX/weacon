'use client';

import { useMemo } from 'react';
import { Button } from 'antd';
import type { RequirementSummary, RequirementViewTask } from '@/module/teams/types';
import { requirementBoardItems, type RequirementBoardItem } from '../lib/requirementBoard';
import { ChatWorkspace, type ChatWorkspaceTab } from './ChatWorkspace';
import type { ChatStatus } from '@/module/tasks/chat-status';

export type RequirementWorkspaceTab = ChatWorkspaceTab;

export function RequirementWorkspace({ requirement, tasks, currentUserId, onShowList, readOnly, ...props }: {
  requirement: RequirementSummary;
  tasks: RequirementViewTask[];
  currentUserId: string | null;
  loading: boolean;
  error?: string;
  activeTab: RequirementWorkspaceTab;
  onTabChange: (tab: RequirementWorkspaceTab) => void;
  onRetry: () => void;
  onSelect: (item: RequirementBoardItem) => void;
  onShowList?: () => void;
  readOnly?: boolean;
  onStatusChanged?: (chatId: string, status: ChatStatus) => void;
}) {
  const items = useMemo(() => requirementBoardItems(tasks, requirement.id), [tasks, requirement.id]);
  const ownTasks = tasks.filter((task) => currentUserId && task.owner_sso_id === currentUserId
    && task.requirement_id === requirement.id && task.workspace_kind === 'task');
  const creationTasks = ownTasks.filter((task) => task.status === 'ready' || task.status === 'ready_with_warnings').map((task) => ({
    taskId: task.task_id, agentId: task.agent_id, name: task.name, cwdPath: task.repos.length === 1 ? task.repos[0].name : '.',
  }));
  const creationDisabledReason = readOnly ? '当前需求为只读'
    : !currentUserId ? '正在获取当前用户信息'
    : ownTasks.length === 0 ? '请先在自己的 DevBox 中创建 Task 并关联此需求'
    : creationTasks.length === 0 ? '该需求在你的 DevBox 中暂无已就绪的 Task' : undefined;
  return <ChatWorkspace {...props} title={requirement.name} description={requirement.description} items={items}
    readOnly={readOnly}
    creationTasks={creationTasks} creationDisabledReason={creationDisabledReason}
    emptyDescription="该需求暂无关联对话"
    leadingAction={onShowList ? <Button size="small" onClick={onShowList}>需求列表</Button> : undefined} />;
}
