import 'server-only';
import { createHash } from 'node:crypto';
import { createTrackedBotLink, recordBotPushSent } from '../analytics/bot-links';
import { getUserBySsoId } from '../auth/users';
import { sendCardMessage } from '../lark/messages';
import { resolveOpenIdByEmail } from '../lark/users';
import { getChatById } from '../tasks/registry';
import { getSubagentTurnByAction } from '../tasks/subagent-turns';

/** Only confirmed main-initiated resume rounds produce this status card. */
export async function notifySubagentResumed(chatId: string, actionId: string): Promise<void> {
  const turn = await getSubagentTurnByAction(chatId, actionId);
  if (!turn || turn.status === 'rejected') return;
  const child = await getChatById(chatId);
  if (!child || child.parent_chat_id !== turn.main_chat_id) return;
  const user = await getUserBySsoId(child.owner_sso_id);
  const email = user?.email || (child.owner_sso_id.includes('@') ? child.owner_sso_id : null);
  if (!email) return;
  const openId = await resolveOpenIdByEmail(email);
  // Separate from the same round's completion, stable across callback retries.
  const idempotencyKey = createHash('sha256').update(`subagent-resumed:${actionId}`).digest('hex').slice(0, 40);
  const link = createTrackedBotLink({
    idempotencyKey, cardType: 'subagent_resumed', buttonKey: 'open_chat',
    taskId: child.task_id, chatId,
  });
  const card = {
    schema: '2.0',
    header: { template: 'indigo', title: { tag: 'plain_text', content: '子会话已续接' } },
    body: { elements: [
      { tag: 'div', text: { tag: 'plain_text', content: `主会话已续接子会话「${child.title?.trim() || '未命名会话'}」，已发起新一轮任务。` } },
      { tag: 'markdown', content: `[点击进入平台查看详情](${link.url})` },
    ] },
  };
  const messageId = await sendCardMessage(openId, card, idempotencyKey);
  if (!messageId) throw new Error('Lark did not return a message id for the subagent resume card');
  await recordBotPushSent({ link, actorSsoId: child.owner_sso_id, provider: child.provider, messageId, replyEnabled: false });
}
