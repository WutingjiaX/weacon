import 'server-only';
import { queryOneWeaconRow } from '../rds';
import { buildSideChatSystemPrompt, type SideChatSystemPrompt } from './side-chat-system-prompt';
import type { ChatProvider } from './providers';

type Action = { type: string; payload?: unknown };

/** The temporary scope comes from the server's current slot, never from clients. */
export async function prepareTemporaryChatAction(agentId: string, action: Action): Promise<Action> {
  if (!action.payload || typeof action.payload !== 'object' || Array.isArray(action.payload)) return action;
  const { temporaryChat: _untrusted, ...payload } = action.payload as Record<string, unknown>;
  // Reset is an internal two-phase transition: the new Chat is not published yet.
  // Its generation is established by the slot reset service rather than the current Chat.
  if (action.type === 'chat-session-transfer' && payload.operation === 'reset-temporary') return action;
  const plain = { ...action, payload };
  if (typeof payload.chatId !== 'string' || !payload.chatId) return plain;
  const chat = await queryOneWeaconRow<{ chat_kind: string; provider: ChatProvider; task_id: string; agent_id: string; archived_at?: unknown; status?: string; archive_job_id?: string | null }>(
    `SELECT chat.chat_kind, chat.provider, chat.task_id, task.agent_id, task.archived_at, task.status, task.archive_job_id FROM weacon_task_chats chat
      JOIN weacon_tasks task ON task.task_id = chat.task_id WHERE chat.chat_id = ? LIMIT 1`, [payload.chatId]);
  if (!chat && action.type.startsWith('task-chat-send')) throw new Error('对话已删除或不可用');
  if (chat?.chat_kind !== 'temporary-chat') return plain;
  if (payload.taskId !== undefined && payload.taskId !== chat.task_id) throw new Error('临时对话不属于目标工作区');
  if (chat.agent_id !== agentId) throw new Error('临时对话不属于目标开发机');
  if (action.type === 'chat-session-transfer'
    && /^(export-|download-|fork-native$|delete-native$|inspect$|materialize-feature$)/.test(String(payload.operation ?? ''))) {
    throw new Error('临时对话不支持导出、Fork 或普通会话删除');
  }
  const operation = String(payload.operation ?? 'turn');
  const readOrStop = action.type.startsWith('task-chat-send')
    && (['history', 'options', 'interaction-state'].includes(operation) || operation === 'command' && payload.command === 'stop')
    || action.type === 'chat-resource' && ['read', 'stat'].includes(operation);
  if ((chat.archived_at || chat.archive_job_id || ['deleting', 'archiving', 'delete_failed', 'archived'].includes(chat.status ?? '')) && !readOrStop) {
    throw new Error('工作区已归档、正在归档或删除，临时对话仅可查看和停止');
  }
  const { requireCurrentTemporaryChat } = await import('./temporary-chat-store');
  const scope = await requireCurrentTemporaryChat(payload.chatId);
  let temporaryChat: typeof scope & { mainSessionId?: string | null; systemPrompt?: SideChatSystemPrompt | null } = scope;
  if (scope.mainChatId && action.type.startsWith('task-chat-send')) {
    const main = await queryOneWeaconRow<{ session_id: string | null; provider: string; chat_kind: string }>(
      'SELECT session_id, provider, chat_kind FROM weacon_task_chats WHERE chat_id = ? AND task_id = ? LIMIT 1',
      [scope.mainChatId, chat.task_id],
    );
    if (!main || !['task-chat', 'feature-chat'].includes(main.chat_kind) || main.provider !== chat.provider) {
      throw new Error('侧边对话的主对话不存在或类型不匹配，请刷新后重试');
    }
    // Resolve again for every send: an initially empty parent may have started
    // its native session since the side conversation was created.
    temporaryChat = { ...scope, mainSessionId: main.session_id || null, systemPrompt: buildSideChatSystemPrompt(chat.provider) };
  }
  return { ...action, payload: { ...payload, taskId: chat.task_id, temporaryChat } };
}
