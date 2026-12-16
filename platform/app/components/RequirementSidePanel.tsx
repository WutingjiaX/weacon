'use client';

import { useMemo } from 'react';
import type { RequirementViewChat, RequirementViewTask } from '@/module/teams/types';
import { useTheme } from '@/theme/ThemeProvider';
import { getSemantic, space } from '@/theme/tokens';
import { ConversationListPanel } from './ConversationListPanel';

export type RequirementPanelTab = 'conversations' | 'details';
export function isRequirementResourceChat(chat: Pick<RequirementViewChat, 'chat_kind'>): boolean {
  return chat.chat_kind === 'task-chat' || chat.chat_kind === 'agent-chat' || chat.chat_kind === 'orca-chat';
}

function userLabel(task: RequirementViewTask): string {
  return task.owner_name || task.owner_username || task.owner_email || task.owner_sso_id;
}

export function RequirementConversations({
  tasks,
  loading,
  error,
  onRetry,
  selectedChatId,
  onSelectChat,
  onBack,
  preview,
}: {
  tasks: RequirementViewTask[];
  loading: boolean;
  error?: string;
  onRetry: () => void;
  selectedChatId: string | null;
  onSelectChat: (task: RequirementViewTask, chatId: string) => void;
  onBack: () => void;
  preview: React.ReactNode;
}) {
  const chats = useMemo(() => tasks.flatMap((task) => task.chats
    .filter(isRequirementResourceChat)
    .map((chat) => ({
      task,
      chatId: chat.chat_id,
      provider: chat.provider,
      title: chat.provider === 'orca' ? `${task.name} · ${chat.title}` : chat.title,
      runState: chat.run_state,
      ownerId: task.owner_sso_id,
      ownerName: userLabel(task),
      ownerAvatar: task.owner_avatar,
    }))), [tasks]);

  return <ConversationListPanel
    chats={chats}
    loading={loading}
    error={error ? '对话加载失败' : undefined}
    onRetry={onRetry}
    selectedChatId={selectedChatId}
    onSelectChat={(chat) => onSelectChat(chat.task, chat.chatId)}
    onBack={onBack}
    preview={preview}
    emptyLabel="该需求暂无关联对话"
    selectLabel="选择一个资源对话查看内容"
  />;
}

export function RequirementRightPanel({ activeTab, onTabChange, conversations, details }: {
  activeTab: RequirementPanelTab;
  onTabChange: (tab: RequirementPanelTab) => void;
  conversations: React.ReactNode;
  details: React.ReactNode;
}) {
  const { mode } = useTheme();
  const s = getSemantic(mode);
  const tabs: Array<{ key: RequirementPanelTab; label: string }> = [
    { key: 'conversations', label: '对话' },
    { key: 'details', label: '详情' },
  ];
  return <div style={{ display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0, overflow: 'hidden' }}>
    <div role="tablist" aria-label="需求边栏" style={{ display: 'flex', flex: '0 0 auto', gap: space[4], paddingInline: space[4], borderBottom: `1px solid ${s.borderSecondary}` }}>
      {tabs.map((tab) => {
        const active = activeTab === tab.key;
        return <button
          key={tab.key}
          type="button"
          role="tab"
          aria-selected={active}
          onClick={() => onTabChange(tab.key)}
          style={{ appearance: 'none', border: 0, borderBottom: `2px solid ${active ? s.colorPrimary : 'transparent'}`, background: 'transparent', color: active ? s.textPrimary : s.textSecondary, padding: `${space[3]}px 0 ${space[2]}px`, font: 'inherit', cursor: 'pointer' }}
        >{tab.label}</button>;
      })}
    </div>
    <div role="tabpanel" style={{ flex: '1 1 auto', height: '100%', minHeight: 0, overflow: 'hidden' }}>
      {activeTab === 'conversations' ? conversations : details}
    </div>
  </div>;
}
