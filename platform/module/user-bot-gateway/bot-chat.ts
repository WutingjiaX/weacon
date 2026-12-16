import 'server-only';
import { randomUUID } from 'node:crypto';
import { getChatById } from '../tasks/registry';
import { analyticsEventId, recordAnalyticsBestEffort } from '../analytics/events';
import { dispatchAction } from '../agents/registry';
import type { AgentConfig } from '../agent-configs/types';
import type { ChatProvider } from '../tasks/providers';
import { resolveBotAgentConfig } from '../user-bots/agent-config-bindings';
import type { UserBotRuntimeConfig } from '../user-bots/registry';
import { BotAgentCapabilityError, classifyBotAgentCapabilities, type BotAgentMode } from './bot-agent-compatibility';
import { createAndBindBotChat, type BotAgentChatCreation } from './store';

export async function getBotChatById(chatId: string) {
  const chat = await getChatById(chatId);
  return chat?.chat_kind === 'temporary-chat' ? null : chat;
}

type BotAgentContext = Pick<BotAgentChatCreation, 'devboxId' | 'feishuChatId' | 'actorSsoId' | 'collaboration'>;
type PreparedBotAgent = { binding: BotAgentChatCreation & { config: AgentConfig }; mode: BotAgentMode };

export async function prepareBotAgentChat(config: UserBotRuntimeConfig, context: BotAgentContext, provider: ChatProvider,
  existingKind?: string): Promise<PreparedBotAgent> {
  const candidate = await resolveBotAgentConfig(config);
  if (!candidate) throw new Error('Bot 绑定的 Agent 配置不存在或已不可访问');
  if (candidate.agentsMd.length > 16_000) throw new Error('Bot 绑定 Agent 的 AGENTS.md 不能超过 16000 个字符');
  const response = await dispatchAction(context.devboxId, { type: 'aiagent-capabilities' }, {
    persist: false, affectsCircuitBreaker: false,
  }).catch(() => ({ ok: false, body: null }));
  const supportedMode = classifyBotAgentCapabilities(response, provider, candidate);
  if (existingKind === 'agent-chat' && supportedMode !== 'native') {
    throw new BotAgentCapabilityError('当前 DevBox 缺少已创建的 Bot Agent 对话所需能力，请更新 weacon-agent 后重试');
  }
  const mode = existingKind === 'task-chat' && supportedMode === 'native' ? 'legacy-files' : supportedMode;
  return {
    mode,
    binding: {
      ...context, botId: config.id, configVersion: config.configVersion,
      allowCrossTeam: config.allowGroupMentionsFromOthers && config.allowCrossTeamGroupMentions,
      config: candidate,
      ...(mode !== 'native' ? { chatKind: 'task-chat' } : {}),
    },
  };
}

export async function createBotChat(
  config: UserBotRuntimeConfig,
  conversationId: string,
  incrementGeneration: boolean,
  sourceMessageId?: number,
  target?: { taskId: string; provider: ChatProvider; agentChat?: BotAgentChatCreation },
): Promise<string> {
  const taskId = target?.taskId ?? config.taskId;
  const provider = target?.provider ?? config.provider;
  if (!taskId || !provider) throw new Error('机器人缺少对话 Task 或 AI Agent 配置');
  const chatId = await createAndBindBotChat({
    chatId: randomUUID(),
    conversationId,
    taskId,
    ownerSsoId: config.ownerSsoId,
    provider,
    title: null,
    incrementGeneration,
    sourceMessageId,
    agentChat: target?.agentChat,
  });
  await recordAnalyticsBestEffort({
    eventId: analyticsEventId('chat_created', chatId),
    eventName: 'chat_created',
    eventSource: 'server',
    actorSsoId: config.ownerSsoId,
    entityType: 'chat',
    entityId: chatId,
    correlationId: chatId,
    result: 'success',
    properties: { chat_id: chatId, task_id: taskId, provider, origin: 'user_bot' },
  });
  return chatId;
}
