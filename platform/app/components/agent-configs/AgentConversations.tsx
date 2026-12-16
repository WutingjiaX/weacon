'use client';

import dynamic from 'next/dynamic';
import { Empty, Flex, Skeleton, Typography } from 'antd';
import { useEffect, useState } from 'react';
import type { AgentConfigConversationItem } from '@/module/agent-configs/types';
import { useTheme } from '@/theme/ThemeProvider';
import { getSemantic, space } from '@/theme/tokens';
import { withBase } from '../../lib/basePath';
import { useChatReadVisibility } from '../../lib/NotificationContext';
import { useIsMobile } from '../../lib/useIsMobile';
import { ConversationListPanel } from '../ConversationListPanel';

const ConversationHistoryPreview = dynamic(() => import('../ConversationHistoryPreview'), {
  loading: () => <Skeleton active paragraph={{ rows: 6 }} style={{ padding: space[3] }} />,
});

type LoadState =
  | { status: 'loading' }
  | { status: 'ready'; chats: AgentConfigConversationItem[] }
  | { status: 'error'; error: string };

const REGISTRATION_FAILURES: Record<string, string> = {
  LOCAL_AGENT_HISTORY_UNAVAILABLE: '未找到可验证的原生历史',
  LOCAL_AGENT_PROVIDER_REVOKED: '本地插件已停止接入',
  LOCAL_AGENT_ACCESS_REVOKED: 'Agent 或设备权限已变更',
};

function conversationKey(chat: AgentConfigConversationItem): string | null {
  return chat.activationId ? `activation:${chat.activationId}` : chat.chatId;
}

function conversationLabel(chat: AgentConfigConversationItem): string | undefined {
  if (chat.chatId !== null) return chat.source === 'bot' ? '飞书 Bot' : undefined;
  return chat.registration === 'pending_native' ? '等待原生历史' : '关联失败';
}

export function AgentConversations({ detailApi }: { detailApi: string }) {
  return useChatReadVisibility() ? <AgentConversationList detailApi={detailApi} /> : null;
}

function AgentConversationList({ detailApi }: { detailApi: string }) {
  const { mode } = useTheme();
  const isMobile = useIsMobile();
  const [state, setState] = useState<LoadState>({ status: 'loading' });
  const [retry, setRetry] = useState(0);
  const [selectedChatId, setSelectedChatId] = useState<string | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    let timer: ReturnType<typeof setTimeout> | undefined;
    setState({ status: 'loading' });
    const refresh = async () => {
      try {
        const response = await fetch(withBase(`${detailApi}/chats?view=activations`), { cache: 'no-store', signal });
        const body = await response.json() as { ok?: boolean; chats?: AgentConfigConversationItem[]; error?: string };
        if (!response.ok || !body.ok || !Array.isArray(body.chats)) throw new Error(body.error || 'Agent 对话加载失败');
        if (signal.aborted) return;
        setState({ status: 'ready', chats: body.chats });
      } catch (error) {
        if (!signal.aborted) setState({ status: 'error', error: error instanceof Error ? error.message : 'Agent 对话加载失败' });
      } finally {
        if (!signal.aborted) timer = setTimeout(() => void refresh(), 5_000);
      }
    };
    void refresh();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [detailApi, retry]);

  const chats = state.status === 'ready' ? state.chats : [];
  const selected = selectedChatId ? chats.find((chat) => conversationKey(chat) === selectedChatId) : undefined;
  return <Flex vertical style={{ height: '100%', minHeight: 0 }}>
    {!isMobile ? <Typography.Text strong style={{ padding: `${space[3]}px ${space[4]}px`, borderBottom: `1px solid ${getSemantic(mode).borderSecondary}` }}>Agent 对话</Typography.Text> : null}
    <div style={{ flex: 1, minHeight: 0, overflow: 'hidden' }}>
      <ConversationListPanel
        chats={chats}
        loading={state.status === 'loading'}
        error={state.status === 'error' ? state.error : undefined}
        onRetry={() => setRetry((current) => current + 1)}
        selectedChatId={selectedChatId}
        itemKey={conversationKey}
        itemStatus={conversationLabel}
        onSelectChat={(chat) => setSelectedChatId(conversationKey(chat))}
        onBack={() => setSelectedChatId(null)}
        preview={!selected ? null : selected.chatId === null ? <Empty image={Empty.PRESENTED_IMAGE_SIMPLE}
          description={selected.registration === 'pending_native' ? '本地会话已登记，等待原生历史' : REGISTRATION_FAILURES[selected.registrationCode ?? ''] ?? '本地会话关联失败'}
          style={{ paddingBlock: space[8] }} /> : <ConversationHistoryPreview key={selected.chatId}
          chatId={selected.chatId} sessionId={selected.sessionId} taskId={selected.taskId} taskName={selected.taskName}
          devboxName={selected.ownerName} repos={selected.repos} provider={selected.provider}
          conversationHref={withBase(`/tasks?${new URLSearchParams({ task: selected.taskId, chat: selected.chatId })}`)} />}
        emptyLabel="该 Agent 暂无可查看的对话"
        selectLabel="选择一条会话查看详情"
        expandFirstOwner
      />
    </div>
  </Flex>;
}
