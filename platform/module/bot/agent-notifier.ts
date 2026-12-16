import 'server-only';
import { getAgent } from '../agents/registry';
import { getUserBySsoId } from '../auth/users';
import { buildAgentNotificationCard } from '../lark/cards';
import { buildNotifyFormCard, parseNotifyFormSchema } from './notify-form';
import { getInteractiveChatContext } from '../tasks/claude';
import { createNotifyFormInteraction } from '../user-bot-gateway/notify-form-interactions';
import { sendCardMessage } from '../lark/messages';
import { resolveOpenIdByEmail } from '../lark/users';
import { getUserBotNotificationConfig } from '../user-bots/registry';
import { sendUserBotCardMessage } from '../user-bots/lark-app';
import { parseNotifyUiForChannel } from './notify-ui';

type Level = 'info' | 'success' | 'warning' | 'error';

export async function notifyAgentOwnerByBot(input: {
  eventId?: string;
  agentId?: string;
  payload?: unknown;
}): Promise<'sent' | 'skipped'> {
  const payload = (input.payload ?? {}) as Record<string, unknown>;
  if (Object.hasOwn(payload, 'targetUsersEmail')) throw new Error('指定收件人通知必须使用鉴权通知入口');
  const ui = parseNotifyUiForChannel(payload.ui, payload.channel);
  if (payload.channel === 'platform') return 'skipped';
  if (!input.eventId) throw new Error('agent notification is missing eventId');
  if (!input.agentId) throw new Error('agent notification is missing agentId');

  const agent = await getAgent(input.agentId);
  if (!agent?.owner_sso_id) throw new Error('agent notification has no bound owner');
  const title = typeof payload.title === 'string' ? payload.title.trim().slice(0, 120) : 'Weacon notification';
  const message = typeof payload.message === 'string' ? payload.message.trim().slice(0, 4_000) : '';
  const candidate = typeof payload.level === 'string' ? payload.level : 'info';
  const level: Level = ['info', 'success', 'warning', 'error'].includes(candidate)
    ? candidate as Level
    : 'info';
  if (!message) throw new Error('agent notification message is empty');

  const interaction = payload.interaction && typeof payload.interaction === 'object'
    ? payload.interaction as Record<string, unknown> : null;
  const chatId = typeof payload.chatId === 'string' ? payload.chatId.trim() : '';
  const formSchema = interaction?.type === 'form' ? parseNotifyFormSchema(interaction.schema) : null;
  if (interaction && !formSchema) throw new Error('unsupported agent notification interaction');
  const interactionId = formSchema ? `notify_${input.eventId}` : '';
  let card = buildAgentNotificationCard({
    title,
    message,
    level,
    ui,
    devboxName: agent.name?.trim() || agent.hostname?.trim() || agent.agent_id,
  });
  const botId = typeof payload.botId === 'string' ? payload.botId.trim() : '';
  const groupId = typeof payload.groupId === 'string' ? payload.groupId.trim() : '';
  if (groupId && !botId) throw new Error('agent notification groupId requires botId');
  if (formSchema && (!botId || !groupId || !chatId)) {
    throw new Error('interactive agent notification requires botId, groupId, and chatId');
  }
  if (botId) {
    const bot = await getUserBotNotificationConfig(agent.owner_sso_id, botId);
    if (!bot) throw new Error('the requested User Bot is not bound to the current Weacon developer');
    let context: Awaited<ReturnType<typeof getInteractiveChatContext>> | null = null;
    if (formSchema) {
      if (!groupId || !chatId) throw new Error('interactive agent notification requires groupId and chatId');
      context = await getInteractiveChatContext(agent.owner_sso_id, chatId);
      if (context.task.agent_id !== agent.agent_id || !context.chat.session_id) {
        throw new Error('interactive agent notification chat is not active on this agent');
      }
      card = buildNotifyFormCard({ title, message, level, devboxName: agent.name?.trim() || agent.hostname?.trim() || agent.agent_id,
        interactionId, schema: formSchema, ui });
    }
    const messageId = await sendUserBotCardMessage({
      appId: bot.appId,
      appSecret: bot.appSecret,
      receiveId: groupId || bot.ownerOpenId,
      receiveIdType: groupId ? 'chat_id' : 'open_id',
      card,
      idempotencyKey: input.eventId,
    });
    if (formSchema && context) await createNotifyFormInteraction({ interactionId, eventId: input.eventId,
      messageId, botId: bot.id, groupId, ownerSsoId: agent.owner_sso_id, operatorOpenId: bot.ownerOpenId,
      agentId: agent.agent_id, taskId: context.task.task_id, chatId: context.chat.chat_id,
      provider: context.chat.provider, schema: formSchema });
    return 'sent';
  }

  const user = await getUserBySsoId(agent.owner_sso_id);
  const email = user?.email?.trim() || (agent.owner_sso_id.includes('@') ? agent.owner_sso_id : '');
  if (!email) throw new Error('the current Weacon developer has no email');

  const openId = await resolveOpenIdByEmail(email);
  await sendCardMessage(openId, card, input.eventId);
  return 'sent';
}
