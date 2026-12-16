import 'server-only';

import { createTrackedBotLink, recordBotPushSent } from '../analytics/bot-links';
import { getUserBySsoId } from '../auth/users';
import { buildScheduledTaskFailureCard, buildScheduledTaskTriggeredCard, withBotReplyForm } from '../lark/cards';
import { createLarkPromptInteraction } from '../lark/card-interactions';
import { sendCardMessage } from '../lark/messages';
import { resolveOpenIdByEmail } from '../lark/users';
import { createScheduledTaskFailureNotification, createScheduledTaskTriggeredNotification } from '../notifications/registry';
import type { ChatProvider } from '../tasks/providers';
import { claimScheduledRunTriggerNotification, getScheduledRunFollowers, releaseScheduledRunTriggerNotification } from '../scheduled-tasks/registry';

export async function notifyScheduledTaskTriggered(actionId: string): Promise<void> {
  try {
    const followers = await getScheduledRunFollowers(actionId);
    const input = await claimScheduledRunTriggerNotification(actionId);
    if (!input) return;
    // 有关注人的任务只在最终结论产生后通知关注人，不再发送“任务已触发”。
    if (followers?.length) return;
    await createScheduledTaskTriggeredNotification(input);
    const user = await getUserBySsoId(input.ownerSsoId);
    if (!user?.email) return;
    const openId = await resolveOpenIdByEmail(user.email);
    const link = createTrackedBotLink({
      idempotencyKey: `${input.actionId}-scheduled`, cardType: 'scheduled_task_triggered', buttonKey: 'open_scheduled_chat',
      taskId: input.taskId, chatId: input.chatId,
    });
    const card = withBotReplyForm(buildScheduledTaskTriggeredCard({
      name: input.scheduleName, taskName: input.taskName, provider: input.provider, url: link.url,
    }));
    const messageId = await sendCardMessage(openId, card, `${input.actionId}-scheduled`);
    if (!messageId) throw new Error('Lark did not return a message id for the scheduled task card');
    await createLarkPromptInteraction({ messageId, pushId: link.pushId, actionId: input.actionId,
      taskId: input.taskId, chatId: input.chatId, actorSsoId: input.ownerSsoId,
      provider: input.provider, openId, card });
    await recordBotPushSent({ link, actorSsoId: input.ownerSsoId, provider: input.provider, messageId });
  } catch (error) {
    await releaseScheduledRunTriggerNotification(actionId).catch(() => undefined);
    throw error;
  }
}

export async function notifyScheduledTaskDispatchFailed(input: {
  ownerSsoId: string; agentId: string | null; actionId: string; taskId: string | null;
  scheduleName: string; provider: ChatProvider | null; error: string;
}): Promise<void> {
  await createScheduledTaskFailureNotification(input);
  const user = await getUserBySsoId(input.ownerSsoId);
  if (!user?.email) return;
  const openId = await resolveOpenIdByEmail(user.email);
  await sendCardMessage(openId, buildScheduledTaskFailureCard({ name: input.scheduleName, error: input.error }), `${input.actionId}-scheduled-failed`);
}
