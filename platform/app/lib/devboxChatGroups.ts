import type { RunningSidebarChat } from '@/module/tasks/registry';
import type { ChatProvider } from '@/module/tasks/providers';

interface DevboxChat {
  agentId: string;
  taskId: string;
  chatId: string;
  taskName?: string;
  taskPinned?: boolean;
  chatTitle?: string | null;
  provider?: ChatProvider;
  chatKind?: string;
}

export type DevboxChatGroups = ReadonlyMap<string, readonly DevboxChat[]>;

/** Preserve server order even when the main task tree has never been expanded. */
export function groupDevboxChats<T extends DevboxChat>(rows: readonly T[]) {
  const byAgent = new Map<string, Map<string, T[]>>();
  for (const row of rows) {
    let tasks = byAgent.get(row.agentId);
    if (!tasks) {
      tasks = new Map();
      byAgent.set(row.agentId, tasks);
    }
    const chats = tasks.get(row.taskId);
    if (chats) chats.push(row);
    else tasks.set(row.taskId, [row]);
  }
  return byAgent;
}

export function groupRunningChats(rows: readonly RunningSidebarChat[]) {
  return groupDevboxChats(rows.map(row => ({
    agentId: row.agent_id, taskId: row.task_id, chatId: row.chat_id,
    taskName: row.task_name, taskPinned: Boolean(row.task_pinned),
    chatTitle: row.chat_title, provider: row.provider, chatKind: row.chat_kind,
  })));
}
