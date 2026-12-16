import 'server-only';
import { createTrackedBotLink, recordBotPushSent } from '../analytics/bot-links';
import { getUserBySsoId } from '../auth/users';
import { ANSWER_FIELDS_MAP_FIELD } from '../lark/card-interaction-input';
import { buildAskUserQuestionCard, type AskUserQuestionCardQuestion } from '../lark/cards';
import { sendCardMessage } from '../lark/messages';
import { resolveOpenIdByEmail } from '../lark/users';
import { getChatById } from '../tasks/registry';

export async function notifyAskUserQuestion(input: {
  chatId: string;
  actionId: string;
  toolUseIds: string[];
  interactionKey?: string;
  requestId: string;
  questions: AskUserQuestionCardQuestion[];
}): Promise<void> {
  const chat = await getChatById(input.chatId);
  if (!chat) return;
  const user = await getUserBySsoId(chat.owner_sso_id);
  if (!user?.email) throw new Error('The current Weacon user has no email');
  const openId = await resolveOpenIdByEmail(user.email);
  const link = createTrackedBotLink({
    idempotencyKey: `${input.actionId}-${input.interactionKey || input.toolUseIds[0] || 'ask-user'}`,
    cardType: 'user_attention_required',
    buttonKey: 'answer_question',
    taskId: chat.task_id,
    chatId: chat.chat_id,
  });
  const card = buildAskUserQuestionCard({
    title: chat.title?.trim() || '未命名会话',
    provider: chat.provider,
    questions: input.questions,
    url: link.url,
  });
  const messageId = await sendCardMessage(
    openId,
    card,
    `${input.actionId}-${input.interactionKey || input.toolUseIds[0] || 'ask-user'}`,
  );
  if (!messageId) throw new Error('Lark did not return a message id for the answer card');
  const { createLarkCardInteraction } = await import('../lark/card-interactions');
  await createLarkCardInteraction({
    messageId,
    pushId: link.pushId,
    actionId: input.actionId,
    requestId: input.requestId,
    taskId: chat.task_id,
    chatId: chat.chat_id,
    actorSsoId: chat.owner_sso_id,
    provider: chat.provider,
    questionCount: input.questions.length,
    openId,
    card: { ...card, [ANSWER_FIELDS_MAP_FIELD]: input.questions.map(({ answerKey, required }) => ({ answerKey, required })) },
  });
  await recordBotPushSent({ link, actorSsoId: chat.owner_sso_id, provider: chat.provider, messageId });
}
