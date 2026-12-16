import 'server-only';

import { withWeaconTransaction } from '../rds';
import { ensureChatStatusSchema } from '../rds/schema';
import { getChatForOperator } from './registry';
import { isChatStatus, type ChatStatus } from './chat-status';

export class ChatStatusError extends Error {
  constructor(readonly status: 400 | 403 | 404, message: string) {
    super(message);
    this.name = 'ChatStatusError';
  }
}

function validateStatus(value: unknown): ChatStatus {
  if (!isChatStatus(value)) throw new ChatStatusError(400, 'invalid chat status');
  return value;
}

export async function updateChatStatusForOperator(ssoId: string, chatId: string, value: unknown) {
  const status = validateStatus(value);
  await ensureChatStatusSchema();
  const chat = await getChatForOperator(ssoId, chatId);
  if (!chat) throw new ChatStatusError(404, 'chat not found');
  if (chat.chat_kind === 'temporary-chat') throw new ChatStatusError(400, '临时对话不支持业务状态');
  return withWeaconTransaction(async (tx) => {
    const current = await tx.queryOne<{ chat_id: string }>(
      'SELECT chat_id FROM weacon_task_chats WHERE chat_id = ? AND owner_sso_id = ? FOR UPDATE', [chatId, chat.owner_sso_id],
    );
    if (!current) throw new ChatStatusError(404, 'chat not found');
    // Explicit status edits do not change message/session or lifecycle metadata.
    await tx.execute('UPDATE weacon_task_chats SET status = ? WHERE chat_id = ? AND owner_sso_id = ?', [status, chatId, chat.owner_sso_id]);
    return { chatId, status };
  });
}

/** Lock task/chat while checking machine ownership, including shared DevBox Tasks. */
export async function updateChatStatusForAgent(input: {
  agentId: string; ownerSsoId: string; taskId: string; provider: string; chatId: string; status: unknown;
}) {
  const status = validateStatus(input.status);
  await ensureChatStatusSchema();
  return withWeaconTransaction(async (tx) => {
    const chat = await tx.queryOne<{ chat_id: string; chat_kind?: string }>(
      `SELECT tc.chat_id, tc.chat_kind FROM weacon_task_chats tc
         JOIN weacon_tasks t ON t.task_id = tc.task_id
         JOIN weacon_agents a ON a.agent_id = t.agent_id
        WHERE tc.chat_id = ? AND tc.task_id = ? AND tc.provider = ?
          AND t.agent_id = ? AND a.owner_sso_id = ?
        FOR UPDATE`,
      [input.chatId, input.taskId, input.provider, input.agentId, input.ownerSsoId],
    );
    if (!chat) throw new ChatStatusError(403, 'chat does not belong to this Task, provider and DevBox');
    if (chat.chat_kind === 'temporary-chat') throw new ChatStatusError(400, '临时对话不支持业务状态');
    await tx.execute('UPDATE weacon_task_chats SET status = ? WHERE chat_id = ?', [status, input.chatId]);
    return { chatId: input.chatId, status };
  });
}
