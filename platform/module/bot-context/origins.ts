import 'server-only';
import type { WeaconTransaction } from '../rds';
import { queryOneWeaconRow } from '../rds';
import { botContextSchemaAvailable } from '../rds/schema';

export interface BotChatOrigin {
  chat_id: string;
  bot_id: string;
  conversation_id: string;
  feishu_chat_id: string;
  chat_type: 'group' | 'p2p';
  requirement_id: string | null;
}

/** Caller checks the schema before opening the Chat transaction. */
export async function registerBotChatOrigin(tx: WeaconTransaction, input: {
  chatId: string; conversationId: string; sourceMessageId?: number; originEvidence?: string;
}): Promise<boolean> {
  const inserted = await tx.execute(
    `INSERT INTO weacon_bot_chat_origins
       (chat_id, bot_id, conversation_id, feishu_chat_id, chat_type, requirement_id, source_message_id, chat_created_at, origin_evidence)
     SELECT chat.chat_id, conversation.bot_id, conversation.conversation_id, conversation.feishu_chat_id,
            COALESCE(message.chat_type, 'p2p'), task.requirement_id, message.id, chat.created_at, ?
       FROM weacon_task_chats chat
       JOIN weacon_tasks task ON task.task_id = chat.task_id
       JOIN weacon_user_bot_conversations conversation ON conversation.conversation_id = ?
       LEFT JOIN weacon_user_bot_messages message ON message.id = ?
         AND message.conversation_id = conversation.conversation_id AND message.bot_id = conversation.bot_id
      WHERE chat.chat_id = ? AND chat.owner_sso_id = conversation.owner_sso_id`,
    [input.originEvidence ?? 'creation', input.conversationId, input.sourceMessageId ?? null, input.chatId],
  );
  return inserted.affectedRows === 1;
}

export async function botChatOrigin(chatId: string): Promise<BotChatOrigin | null> {
  return queryOneWeaconRow<BotChatOrigin>(
    'SELECT chat_id, bot_id, conversation_id, feishu_chat_id, chat_type, requirement_id FROM weacon_bot_chat_origins WHERE chat_id = ?', [chatId]);
}

/** Optional action enrichment. All Provider actions and transports use this one entry. */
export async function botContextDispatchPayload(agentId: string, value: unknown, turnId: string): Promise<unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
  const payload = { ...value as Record<string, unknown> };
  // A caller can never choose a Bot context through a generic action payload.
  delete payload.botContext;
  if (!payload.chatId || !payload.taskId || !await botContextSchemaAvailable()) return payload;
  const source = await queryOneWeaconRow<{ bot_id: string; app_id: string }>(
    `SELECT origin.bot_id, bot.app_id FROM weacon_bot_chat_origins origin
       JOIN weacon_user_bots bot ON bot.id = origin.bot_id AND bot.conversation_enabled = 1
       JOIN weacon_task_chats chat ON chat.chat_id = origin.chat_id AND chat.owner_sso_id = bot.owner_sso_id
       JOIN weacon_tasks task ON task.task_id = chat.task_id
      WHERE origin.chat_id = ? AND task.task_id = ? AND task.agent_id = ?
        AND task.archived_at IS NULL AND task.status <> 'deleting'`,
    [payload.chatId, payload.taskId, agentId]);
  if (source) payload.botContext = { version: 1, botId: String(source.bot_id), appId: source.app_id, turnId };
  return payload;
}
