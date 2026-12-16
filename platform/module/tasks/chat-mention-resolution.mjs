import { ChatMentionValidationError } from '../../app/lib/chatMentions.mjs';

/** Resolve a link-scoped chat mention without applying requirement or team ACLs. */
export async function resolveLinkedChatMention({
  viewerSsoId,
  sourceChatId,
  sourceTask,
  targetChatId,
  getChatForViewer,
  getTask,
}) {
  if (targetChatId === sourceChatId) throw new ChatMentionValidationError();
  const targetChat = await getChatForViewer(viewerSsoId, targetChatId);
  if (!targetChat) throw new Error('无权引用目标会话');
  if (!targetChat.session_id) throw new Error('目标会话尚未生成 session');
  const targetTask = await getTask(targetChat.owner_sso_id, targetChat.task_id);
  if (!targetTask) throw new Error('目标会话所属任务不存在');
  return {
    targetChat,
    targetTask,
    source: targetTask.agent_id === sourceTask.agent_id ? 'local' : 'downloaded',
  };
}
