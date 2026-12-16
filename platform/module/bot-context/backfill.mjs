// Conservative legacy evidence: the inbound Bot message existed before the Chat
// was created and targets its exact Task/Provider. Later /tasks/link resumes do
// not establish provenance. Ambiguous Bot/conversation mappings are excluded.
export const BOT_ORIGIN_BACKFILL_CANDIDATES = `SELECT chat.id AS rowId, chat.chat_id AS chatId,
       MIN(message.id) AS messageId
  FROM weacon_task_chats chat
  JOIN weacon_tasks task ON task.task_id = chat.task_id
  JOIN weacon_user_bot_messages message ON message.target_chat_id = chat.chat_id
    AND message.target_task_id = chat.task_id AND message.target_provider = chat.provider
    AND message.created_at <= chat.created_at
    AND message.resumed_from_chat_id IS NULL
    AND (message.command IS NULL OR message.command = 'new')
  JOIN weacon_user_bots bot ON bot.id = message.bot_id AND bot.owner_sso_id = chat.owner_sso_id
  JOIN weacon_user_bot_conversations conversation ON conversation.conversation_id = message.conversation_id
    AND conversation.bot_id = message.bot_id AND conversation.feishu_chat_id = message.feishu_chat_id
  LEFT JOIN weacon_bot_chat_origins origin ON origin.chat_id = chat.chat_id
 WHERE chat.id > ? AND chat.id <= ? AND origin.chat_id IS NULL
 GROUP BY chat.id, chat.chat_id
HAVING COUNT(DISTINCT message.bot_id, message.conversation_id, message.feishu_chat_id) = 1
 ORDER BY chat.id LIMIT 200`;

export const BOT_ORIGIN_BACKFILL_INSERT = `INSERT IGNORE INTO weacon_bot_chat_origins
  (chat_id, bot_id, conversation_id, feishu_chat_id, chat_type, requirement_id, source_message_id, chat_created_at, origin_evidence)
 SELECT chat.chat_id, message.bot_id, message.conversation_id, message.feishu_chat_id,
        message.chat_type, task.requirement_id, message.id, chat.created_at, 'legacy-message'
   FROM weacon_task_chats chat
   JOIN weacon_tasks task ON task.task_id = chat.task_id
   JOIN weacon_user_bot_messages message ON message.id = ? AND message.target_chat_id = chat.chat_id
     AND message.target_task_id = chat.task_id AND message.target_provider = chat.provider
   JOIN weacon_user_bots bot ON bot.id = message.bot_id AND bot.owner_sso_id = chat.owner_sso_id
  WHERE chat.chat_id = ?`;
