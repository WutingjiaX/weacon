'use client';

import type { ChatProvider } from '@/module/tasks/providers';
import type { ChatRunState } from '../tasks-chat-run-state';
import ClaudeChatPanel from '../tasks-claude-chat-panel';
import AppServerChatPanel from '../tasks-app-server-chat-panel';

const appServerNames = {
  codex: 'Codex',
  traex: 'TraeX',
  pi: 'Pi',
  dsh: 'DeepSeek Harness',
  antigravity: 'Antigravity',
} as const;

export default function ConversationHistoryPreview({ provider, conversationHref, ...chat }: {
  chatId: string;
  sessionId: string | null;
  taskId: string;
  taskName: string;
  devboxName: string;
  provider: ChatProvider;
  repos: string[];
  initialRunning?: boolean;
  initialRunState?: ChatRunState;
  conversationHref?: string;
}) {
  return provider === 'claude-code'
    ? <ClaudeChatPanel key={chat.chatId} {...chat} readOnly historyPreview />
    : <AppServerChatPanel key={chat.chatId} {...chat} providerName={appServerNames[provider]} conversationHref={conversationHref} readOnly historyPreview />;
}
