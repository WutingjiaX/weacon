import { CHAT_STATUSES, isChatStatus, type ChatStatus } from '@/module/tasks/chat-status';
import type { ChatProvider } from '@/module/tasks/providers';

/** The rendering contract is independent of requirement membership and API-specific fields. */
export interface ChatBoardChat {
  chat_id: string;
  task_id: string;
  title: string | null;
  provider: ChatProvider | 'orca';
  orca?: { status: import('@/module/orca/types').OrcaStatus };
  chat_kind: 'task-chat' | 'feature-chat' | 'local-chat' | 'temporary-chat' | 'agent-chat' | 'orca-chat';
  status: ChatStatus | null;
  running: boolean | number;
  run_state: 'idle' | 'running' | 'stale';
  created_at: string;
  owner_sso_id?: string;
  owner_name?: string | null;
  owner_email?: string | null;
  owner_avatar?: string | null;
}

export interface ChatBoardTask {
  task_id: string;
  name: string;
  owner_sso_id: string;
  owner_name?: string | null;
  owner_username?: string | null;
  owner_email?: string | null;
  owner_avatar?: string | null;
}

export interface ChatBoardItem<Chat extends ChatBoardChat = ChatBoardChat, Task extends ChatBoardTask = ChatBoardTask> {
  chat: Chat;
  task: Task;
}

export function chatBoardItems<Chat extends ChatBoardChat, Task extends ChatBoardTask>(tasks: Array<Task & { chats: Chat[] }>): ChatBoardItem<Chat, Task>[] {
  const items = new Map<string, ChatBoardItem<Chat, Task>>();
  for (const task of tasks) {
    for (const chat of task.chats) {
      if (chat.task_id === task.task_id && chat.chat_kind !== 'temporary-chat') items.set(chat.chat_id, { task, chat });
    }
  }
  return [...items.values()].sort((a, b) =>
    b.chat.created_at.localeCompare(a.chat.created_at) || a.chat.chat_id.localeCompare(b.chat.chat_id));
}

export function groupChatBoardItems<T extends ChatBoardItem>(items: T[]) {
  const groups = new Map<ChatStatus | 'unset', T[]>(
    [...CHAT_STATUSES, 'unset' as const].map((status) => [status, []]),
  );
  for (const item of items) groups.get(isChatStatus(item.chat.status) ? item.chat.status : 'unset')!.push(item);
  return groups;
}
