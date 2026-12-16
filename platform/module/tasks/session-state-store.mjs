export function createSessionStateStore(execute) {
  return {
    async reserve(chatId, sessionId) {
      const result = await execute(
        'UPDATE weacon_task_chats SET session_id = ? WHERE chat_id = ? AND session_id IS NULL',
        [sessionId, chatId],
      );
      return result.affectedRows > 0;
    },
    async clearMissing(chatId, sessionId) {
      const result = await execute(
        'UPDATE weacon_task_chats SET session_id = NULL WHERE chat_id = ? AND session_id = ?',
        [chatId, sessionId],
      );
      return result.affectedRows > 0;
    },
    async confirm(chatId, sessionId) {
      const result = await execute(
        'UPDATE weacon_task_chats SET session_id = ? WHERE chat_id = ? AND (session_id IS NULL OR session_id = ?)',
        [sessionId, chatId, sessionId],
      );
      return result.affectedRows > 0;
    },
  };
}
