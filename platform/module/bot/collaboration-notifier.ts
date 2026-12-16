import 'server-only';
import { createTrackedBotLink, recordBotPushSent } from '../analytics/bot-links';
import { getUserBySsoId } from '../auth/users';
import { buildCollaborationRequestCard, withBotReplyForm } from '../lark/cards';
import { createLarkPromptInteraction } from '../lark/card-interactions';
import { sendCardMessage } from '../lark/messages';
import { resolveOpenIdByEmail } from '../lark/users';
import { createCollaborationNotification } from '../notifications/registry';
import type { ChatProvider, TaskRow } from '../tasks/registry';

export async function notifyCollaborationStarted(input: {
  initiatorSsoId: string;
  targetSsoId: string;
  targetTask: TaskRow;
  chatId: string;
  actionId: string;
  provider: ChatProvider;
  requirementName: string;
  prompt: string;
}): Promise<void> {
  const [initiator, target] = await Promise.all([
    getUserBySsoId(input.initiatorSsoId),
    getUserBySsoId(input.targetSsoId),
  ]);
  const initiatorLabel = initiator?.name || initiator?.email || input.initiatorSsoId;
  await createCollaborationNotification({
    ownerSsoId: input.targetSsoId,
    agentId: input.targetTask.agent_id,
    actionId: input.actionId,
    taskId: input.targetTask.task_id,
    chatId: input.chatId,
    initiator: initiatorLabel,
    requirement: input.requirementName,
    prompt: input.prompt,
  });
  if (!target?.email) return;
  const openId = await resolveOpenIdByEmail(target.email);
  const link = createTrackedBotLink({
    idempotencyKey: `${input.actionId}-collaboration`,
    cardType: 'collaboration_requested',
    buttonKey: 'open_collaboration',
    taskId: input.targetTask.task_id,
    chatId: input.chatId,
  });
  const card = withBotReplyForm(buildCollaborationRequestCard({
    initiator: initiatorLabel,
    requirement: input.requirementName,
    prompt: input.prompt,
    provider: input.provider,
    url: link.url,
  }));
  const messageId = await sendCardMessage(openId, card, `${input.actionId}-collaboration`);
  if (!messageId) throw new Error('Lark did not return a message id for the collaboration card');
  await createLarkPromptInteraction({ messageId, pushId: link.pushId, actionId: input.actionId,
    taskId: input.targetTask.task_id, chatId: input.chatId, actorSsoId: input.targetSsoId,
    provider: input.provider, openId, card });
  await recordBotPushSent({ link, actorSsoId: input.targetSsoId, provider: input.provider, messageId });
}
