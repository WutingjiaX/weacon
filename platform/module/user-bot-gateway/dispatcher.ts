import { agentAssetFiles } from '../../app/lib/agentAssets';
import { authorizedDigitalEmployee, validateDigitalEmployeeMessage } from './digital-employees';
import { captureSubagentInjectionPause, dispatchUserTurn } from '../tasks/subagent-injection-control';
import { buildFeishuTopicHistoryPrompt } from './topic-history';
import 'server-only';
import { buildUserBotIdentitySystemPrompt, buildFeishuGroupSystemPrompt, buildFeishuCurrentRequestPrompt, buildFeishuGroupHistoryPrompt, buildFeishuQuotedMessagePrompt } from './bot-prompt-context';
export { buildUserBotIdentitySystemPrompt, buildFeishuGroupSystemPrompt, buildFeishuCurrentRequestPrompt, buildFeishuGroupHistoryPrompt, buildFeishuQuotedMessagePrompt } from './bot-prompt-context';
import { createBotChat, getBotChatById, prepareBotAgentChat } from './bot-chat';
import { BotAgentCapabilityError, legacyBotAgentSkills } from './bot-agent-compatibility';

import { createHash, randomUUID } from 'node:crypto';
import { botTurnContext, firstTurnContextPrompt } from '../tasks/turn-context';
import { dispatchAction } from '../agents/registry';
import { prepareSubagentTurn } from '../tasks/subagent-policy';
import { analyticsEventId, markAnalyticsEventSucceededBestEffort, recordAnalyticsBestEffort, type PromptTrigger } from '../analytics/events';
import { createTrackedBotLink, publicBotTasksUrl } from '../analytics/bot-links';
import { chatSettings } from '../tasks/app-server';
import { buildWeaconChatContextSystemPrompt } from '../tasks/chat-context-prompt';
import { generateChatTitle } from '../tasks/chat-title';
import { saveChatWorkingDirectory } from '../tasks/chat-working-directory-settings';
import {
  beginChatTitleGeneration,
  clearMissingChatSession,
  createChatCollaboration,
  deleteChatById,
  getTask,
  getTaskRequirementPrompt,
  failChatTitleGeneration,
  listChats,
  reserveChatSession,
  setInitialChatTitle,
  touchChatUserMessage,
  updateChatSession,
  updateChatSettings,
} from '../tasks/registry';
import { isAppServerProvider, isChatProvider, providerAction } from '../tasks/providers';
import type { UserBotRuntimeConfig } from '../user-bots/registry';
import { hasBotAgentConfig, resolveBotAgentConfig } from '../user-bots/agent-config-bindings';
import { resolveRequirementForTask } from '../teams';
import { getTeamCollaborationPrompt } from '../team-collaboration-config';
import { buildObserverInquiryPrompt } from '../tasks/collaboration-prompt';
import { getUserBotGlobalSystemPrompt } from '../user-bots/global-system-prompt';
import { markResourcesUsed, uploadChatResourceBytes } from '../tasks/resources';
import { drainChatMessageQueue, enqueueChatMessageInTransaction } from '../tasks/chat-message-queue';
import { queryOneWeaconRow, withWeaconTransaction } from '../rds';
import { ensureChatMessageQueueSchema } from '../rds/schema';
import { botCommandAllowsGroupCollaborators, executeBotCommand, parseBotCommand } from './commands';
import { listGroupTasks } from './group-tasks';
import { GroupTasksEnqueueUnknownError, resumeGroupTask } from './group-tasks-resume';
import { connectGroupRequirementToMeego, getGroupWorktreeBinding } from './group-worktrees';
import { prepareGroupArchiveCard } from './group-archive-card';
import { imageFileName, type BotAttachmentRef, type DownloadedBotAttachment } from './attachments';
import { quotedAttachmentReport, selectRequestAttachmentRefs, strictMap } from './attachment-policy';
import { decideBotReplyRouting } from './reply-routing.mjs';
import {
  botMessageAttachmentRefs,
  botMessageContent,
  completeBotCommand,
  deferBotMessage,
  failBotMessage,
  getBotConversation,
  hasPinnedLegacyBotAgentChat,
  markBotMessageDispatching,
  markBotMessageQueuedForChat,
  markBotMessageRunning,
  queueBotProcessingCard,
  queueBotQueuedCard,
  resolveReferencedBotTurn,
  settleBotTurn,
  validateLegacyBotAgentFirstTurn,
  type ClaimedBotMessage,
} from './store';

const TASK_PENDING_STATUSES = new Set(['creating', 'preparing']);
const TASK_RUNNABLE_STATUSES = new Set(['ready', 'ready_with_warnings']);
const TASK_INITIALIZATION_WAIT_SECONDS = 30 * 60;
const BOT_AGENT_PROBE_RETRY_SECONDS = 60;

type CollaborationActor =
  | { kind: 'user'; ssoId: string }
  | { kind: 'app'; appId: string | null; openBotId: string | null; displayId: string }
  | null;

class TaskPendingError extends Error {}

type TargetedUserBotRuntimeConfig = UserBotRuntimeConfig & {
  agentId: string;
  taskId: string;
  provider: NonNullable<UserBotRuntimeConfig['provider']>;
};

function assertBotTarget(config: UserBotRuntimeConfig): asserts config is TargetedUserBotRuntimeConfig {
  if (!config.agentId || !config.taskId || !config.provider) {
    throw new Error('机器人长连接已建立，但尚未配置 DevBox、Task 和 AI Agent');
  }
}

export type BotMessageProcessResult =
  | { kind: 'command_completed'; command: string }
  | { kind: 'queued'; actionId: string; taskId: string; chatId: string; provider: string }
  | { kind: 'dispatched'; actionId: string; taskId: string; chatId: string; provider: string }
  | { kind: 'deferred'; reason: string }
  | { kind: 'failed'; reason: string; actionId: string | null };

export async function processBotMessage(
  row: ClaimedBotMessage,
  config: UserBotRuntimeConfig,
  onProcessingCardReady?: () => void,
  loadGroupHistory?: (chatId: string, beforeMessageId: string, beforeCreateTime?: string) => Promise<{
    scope?: 'topic';
    threadId?: string;
    text: string;
  }>,
  downloadAttachments?: (
    attachments: BotAttachmentRef[],
    mode: 'current' | 'quoted',
  ) => Promise<DownloadedBotAttachment[]>,
  loadReferencedMessage?: (chatId: string, messageId: string) => Promise<{
    text: string;
    attachments: BotAttachmentRef[];
  } | null>,
): Promise<BotMessageProcessResult> {
  let activeActionId: string | null = null;
  let pendingTitleGeneration: { chatId: string; actionId: string } | null = null;
  let titleGenerationLaunched = false;
  let firstAgentReservation: { chatId: string; sessionId: string } | null = null;
  let firstAgentDispatchMayHaveStarted = false;
  try {
    const conversation = await getBotConversation(row.conversation_id);
    if (!conversation) throw new Error('飞书私聊绑定不存在');
    const groupBinding = await getGroupWorktreeBinding(row.bot_id, row.feishu_chat_id);
    const groupTurn = row.chat_type === 'group';
    const digitalEmployee = row.digital_employee_json ? await authorizedDigitalEmployee(config, row) : null;
    if (digitalEmployee && !groupTurn) throw new Error('数字员工仅支持群聊协作');
    if (digitalEmployee) await validateDigitalEmployeeMessage(row.id, digitalEmployee);
    const collaborationActor: CollaborationActor = !groupTurn || digitalEmployee?.ownerSsoId === config.ownerSsoId ? null
      : digitalEmployee ? { kind: 'user', ssoId: digitalEmployee.ownerSsoId }
      : row.sender_kind === 'app'
        ? {
            kind: 'app', appId: row.sender_app_id, openBotId: row.sender_open_bot_id,
            displayId: row.sender_app_id ?? row.sender_open_bot_id ?? row.sender_external_id ?? 'app:unknown',
          }
        : row.sender_sso_id && row.sender_sso_id !== config.ownerSsoId
          ? { kind: 'user', ssoId: row.sender_sso_id }
          : null;
    const actorSsoId = row.sender_kind !== 'app'
      ? digitalEmployee?.ownerSsoId ?? row.sender_sso_id ?? (row.sender_open_id === config.ownerOpenId ? config.ownerSsoId : null)
      : null;
    const text = botMessageContent(row).trim();
    const messageAttachments = botMessageAttachmentRefs(row);
    const command = row.command ? parseBotCommand(text, groupTurn ? 'group' : 'p2p') : null;
    if (command) {
      if (collaborationActor && !botCommandAllowsGroupCollaborators(command.name)) {
        throw new Error('只有 Bot 所有者可以执行群聊管理命令');
      }
      const result = await executeBotCommand(command, {
        helpText: config.helpText,
        async tasks(command) {
          if (command.kind === 'list') {
            if (messageAttachments.length) throw new Error('/tasks 清单查询不接受附件；请使用 /tasks #编号 指令 来发送附件。');
            return { message: '', platformUrl: '', tasksCard: await listGroupTasks(config, row.feishu_chat_id, command.page, row) };
          }
          return resumeGroupTask({
            config, row, number: command.number, prompt: command.prompt, attachments: messageAttachments,
            formatPrompt: buildFeishuCurrentRequestPrompt, downloadAttachments, loadReferencedMessage,
          });
        },
        async createNewConversation() {
          assertBotTarget(config);
          const existing = row.target_chat_id ? await getBotChatById(row.target_chat_id) : null;
          const chatId = existing?.owner_sso_id === config.ownerSsoId
            && existing.task_id === config.taskId
            && existing.provider === config.provider
            ? existing.chat_id
            : await createBotChat(config, conversation.conversation_id, true, row.id);
          const link = createTrackedBotLink({
            idempotencyKey: `new:${row.bot_id}:${row.feishu_message_id}`,
            cardType: 'chat_completed',
            buttonKey: 'open_chat',
            taskId: config.taskId,
            chatId,
          });
          return { message: '已创建新对话。接下来发送的消息会进入新的 Chat。', platformUrl: link.url };
        },
        async connectMeego(url) {
          if (!groupBinding) throw new Error('当前命令只能在已绑定需求的群聊中使用');
          await connectGroupRequirementToMeego({ config, chatId: row.feishu_chat_id, url });
          return { message: '已将当前群对应的平台需求关联到该 Meego 需求。', platformUrl: publicBotTasksUrl() };
        },
        async prepareArchive() {
          if (!groupBinding) throw new Error('当前命令只能在已绑定需求的群聊中使用');
          const prepared = await prepareGroupArchiveCard({
            messageId: row.id,
            botId: row.bot_id,
            ownerSsoId: config.ownerSsoId,
            feishuChatId: row.feishu_chat_id,
          });
          if (!prepared) throw new TaskPendingError('等待“正在搜索 Task”卡片发送完成');
          return { message: '', platformUrl: '' };
        },
      });
      if (result.execution) {
        onProcessingCardReady?.();
        return { kind: 'queued', ...result.execution };
      }
      if (command.name === 'archive') onProcessingCardReady?.();
      if (command.name !== 'archive') await completeBotCommand(row.id, result.message, result.platformUrl, false,
        result.tasksCard ? { tasksCard: result.tasksCard } : command.name === 'help' ? { helpActions: config.helpActions } : {});
      return { kind: 'command_completed', command: command.name };
    }
    if (!groupTurn) assertBotTarget(config);
    const cardActionTarget = Boolean(row.card_action_conversation_kind && row.target_task_id && row.target_provider);
    const taskId = cardActionTarget ? row.target_task_id : groupBinding?.task_id ?? config.taskId;
    const providerCandidate = cardActionTarget ? row.target_provider : groupBinding ? (groupBinding.worktree_provider ?? config.worktreeProvider) : config.provider;
    const configuredAgentId = groupBinding ? (groupBinding.agent_id ?? config.worktreeAgentId) : config.agentId;
    const agentId = cardActionTarget ? null : configuredAgentId;
    if (!taskId || !providerCandidate || !isChatProvider(providerCandidate) || (!cardActionTarget && !agentId)) throw new Error(groupTurn ? '机器人缺少群聊 worktree 配置' : '机器人长连接已建立，但尚未配置 DevBox、Task 和 AI Agent');
    const provider = providerCandidate;
    const task = await getTask(config.ownerSsoId, taskId);
    const dispatchAgentId = cardActionTarget ? task?.agent_id : agentId;
    if (task && task.agent_id === dispatchAgentId && !task.archived_at && TASK_PENDING_STATUSES.has(task.status)) {
      if (row.age_seconds >= TASK_INITIALIZATION_WAIT_SECONDS) {
        throw new Error(`Task 初始化超过 30 分钟（${task.status}），请检查 worktree 或 Script 后重试`);
      }
      throw new TaskPendingError(`Task 正在初始化（${task.status}），等待 worktree 和 Script 完成`);
    }
    if (!task || !dispatchAgentId || task.agent_id !== dispatchAgentId || !TASK_RUNNABLE_STATUSES.has(task.status) || task.archived_at) {
      throw new Error('机器人配置的 Task 当前不可运行');
    }
    if (!text && messageAttachments.length === 0) {
      await completeBotCommand(row.id, '暂时只支持非空文本消息。', publicBotTasksUrl());
      return { kind: 'command_completed', command: 'empty_message' };
    }
    const currentRequest = text || '请查看本条消息附带的图片。';
    let dispatchText = groupTurn ? buildFeishuCurrentRequestPrompt(currentRequest) : currentRequest;
    const referencedTurn = !cardActionTarget && row.feishu_parent_message_id
      ? await resolveReferencedBotTurn({
          botId: row.bot_id,
          chatId: row.feishu_chat_id,
          sentMessageId: row.feishu_parent_message_id,
        })
      : null;
    if (collaborationActor) {
      if (!config.allowGroupMentionsFromOthers
        || (collaborationActor.kind === 'app' && !config.allowCrossTeamGroupMentions)
        || !groupBinding) {
        throw new Error(collaborationActor.kind === 'app'
          ? '当前 Bot 未开放其他团队成员发起群聊协同。'
          : 'Bot 未允许其他用户发起群聊协同');
      }
      const requirement = await resolveRequirementForTask(
        groupBinding.requirement_id,
        config.allowCrossTeamGroupMentions || collaborationActor.kind === 'app'
          ? config.ownerSsoId : collaborationActor.ssoId,
      );
      const [targetChats, promptTemplate] = await Promise.all([
        listChats(config.ownerSsoId, task.task_id),
        getTeamCollaborationPrompt(requirement.team_id),
      ]);
      dispatchText = buildObserverInquiryPrompt({
        question: buildFeishuCurrentRequestPrompt(currentRequest),
        initiator: collaborationActor.kind === 'user'
          ? { kind: 'user', displayId: collaborationActor.ssoId }
          : { kind: 'app', displayId: collaborationActor.displayId.startsWith('app:')
              ? collaborationActor.displayId : `app:${collaborationActor.displayId}` },
        targetTask: task,
        requirement,
        chats: targetChats,
        promptTemplate,
      });
    }
    if (groupTurn && row.message_type === 'merge_forward') {
      const forward = await loadReferencedMessage?.(row.feishu_chat_id, row.feishu_message_id);
      if (!forward?.text) throw new Error('无法读取合并转发的消息，请检查群消息读取权限或稍后重试。');
      dispatchText += `\n\n${buildFeishuQuotedMessagePrompt(forward.text)}`;
    }
    const referencedMessage = !cardActionTarget && groupTurn && row.feishu_parent_message_id && loadReferencedMessage
      ? await loadReferencedMessage(row.feishu_chat_id, row.feishu_parent_message_id)
      : null;
    const quotedContent = referencedTurn?.content || referencedMessage?.text;
    if (groupTurn && row.feishu_parent_message_id && !quotedContent?.trim()) {
      throw new Error('无法读取被引用的飞书消息，请稍后重试；本轮未在缺少引用上下文的情况下执行');
    }
    if (quotedContent?.trim()) {
      dispatchText = `${dispatchText}\n\n${buildFeishuQuotedMessagePrompt(quotedContent)}`;
    }
    const referencedChat = referencedTurn
      && referencedTurn.taskId === taskId
      && referencedTurn.provider === provider
      ? await getBotChatById(referencedTurn.chatId)
      : null;
    const replyRouting = decideBotReplyRouting({
      collaborationActor,
      referencedTurn,
      referencedChat,
      ownerSsoId: config.ownerSsoId,
      taskId,
      provider,
    });
    const resumableReferencedChat = replyRouting.resumeReferencedChat ? referencedChat : null;
    if (referencedTurn && !resumableReferencedChat) {
      // A known Bot card must never silently fall back to creating another Chat.
      if (referencedChat && !referencedChat.session_id) throw new TaskPendingError('被引用的 Bot 对话正在启动，等待原生 session 就绪');
      throw new Error('被引用的 Bot 对话已失效或不属于当前运行环境');
    }
    const explicitlyResumedChat = cardActionTarget && row.card_action_conversation_kind === 'resume_chat' && row.target_chat_id
      ? await getBotChatById(row.target_chat_id)
      : null;
    if (cardActionTarget && row.card_action_conversation_kind === 'resume_chat'
      && (!explicitlyResumedChat || explicitlyResumedChat.owner_sso_id !== config.ownerSsoId
        || explicitlyResumedChat.task_id !== taskId || explicitlyResumedChat.provider !== provider
        || !explicitlyResumedChat.session_id)) {
      throw new Error('要续聊的 Weacon Chat 已不可用');
    }
    let chatId = row.routing_intent === 'new_chat'
      ? null
      : explicitlyResumedChat?.chat_id ?? resumableReferencedChat?.chat_id ?? (groupTurn ? null : conversation.current_chat_id);
    let chat = chatId ? await getBotChatById(chatId) : null;
    let openingGroupChat = false;
    let preparedAgent: Awaited<ReturnType<typeof prepareBotAgentChat>> | undefined;
    if (!chat || chat.owner_sso_id !== config.ownerSsoId || chat.task_id !== taskId || chat.provider !== provider) {
      if (groupTurn && config.scope === 'user' && config.worktreeTeamAgentConfigId != null && groupBinding?.task_id !== taskId) {
        throw new Error('团队 Agent 只能在当前群聊绑定的工作区中发起新对话');
      }
      const agentContext = groupTurn && config.scope === 'user' && groupBinding?.task_id === taskId
        ? {
            devboxId: dispatchAgentId, feishuChatId: row.feishu_chat_id, actorSsoId,
            ...(collaborationActor?.kind === 'user' && replyRouting.createCollaboration
              ? { collaboration: { actorSsoId: collaborationActor.ssoId, sourceMessageId: row.feishu_message_id.slice(0, 64), prompt: text } } : {}),
          }
        : undefined;
      const priorGroupChatId = groupTurn ? row.target_chat_id : null;
      const previous = priorGroupChatId ? await getBotChatById(priorGroupChatId) : null;
      if (priorGroupChatId && !previous) throw new Error('该飞书消息的原对话已不可用，请重新发送');
      if (agentContext && hasBotAgentConfig(config)) {
        preparedAgent = await prepareBotAgentChat(config, agentContext, provider, previous?.chat_kind);
      } else if (priorGroupChatId && (previous?.chat_kind === 'agent-chat' || await hasPinnedLegacyBotAgentChat(priorGroupChatId, row.id))) {
        throw new Error('Bot 的 Agent 或群聊工作区绑定已变化，请重新发送');
      }
      chatId = await createBotChat(config, conversation.conversation_id, Boolean(conversation.current_chat_id), row.id,
        groupTurn ? { taskId, provider, agentChat: preparedAgent?.binding } : undefined);
      chat = await getBotChatById(chatId);
      openingGroupChat = groupTurn;
    }
    if (!chat) throw new Error('创建 Bot Chat 失败');
    const resolvedChatId = chat.chat_id;
    const nativeAgentFirstTurn = openingGroupChat && chat.chat_kind === 'agent-chat';
    const boundAgentFirstTurn = nativeAgentFirstTurn || Boolean(preparedAgent);
    if (nativeAgentFirstTurn && preparedAgent?.mode !== 'native') {
      throw new Error('当前 DevBox 缺少已创建的 Bot Agent 对话所需能力');
    }
    if (boundAgentFirstTurn && row.action_id && row.target_chat_id === chat.chat_id && await queryOneWeaconRow(
      'SELECT action_id FROM weacon_action_dispatches WHERE action_id = ?', [row.action_id],
    )) throw new TaskPendingError('正在确认 Bot Agent 首轮派发状态');
    const observedPauseId = captureSubagentInjectionPause(resolvedChatId, chatSettings(chat.settings_json).subagentInjectionPauseId ?? null);
    const titleText = text.trim();
    const initialTitle = `Bot ${Array.from(titleText || messageAttachments[0]?.fileName || '附件对话').slice(0, 251).join('')}`;
    const titleActionId = randomUUID();
    const shouldGenerateTitle = !chat.title && !chat.session_id && Boolean(titleText)
      && await beginChatTitleGeneration(resolvedChatId, initialTitle, titleActionId);
    if (shouldGenerateTitle) pendingTitleGeneration = { chatId: resolvedChatId, actionId: titleActionId };
    if (!chat.title && !shouldGenerateTitle) await setInitialChatTitle(resolvedChatId, initialTitle);
    if (!boundAgentFirstTurn && chat.chat_kind !== 'agent-chat' && collaborationActor?.kind === 'user' && replyRouting.createCollaboration) {
      try {
        await createChatCollaboration({
          chatId: resolvedChatId,
          sourceChatId: row.feishu_message_id.slice(0, 64),
          sourceTaskId: task.task_id,
          sourceOwnerSsoId: collaborationActor.ssoId,
          targetOwnerSsoId: config.ownerSsoId,
          prompt: text,
        });
      } catch (error) {
        await deleteChatById(resolvedChatId).catch(() => undefined);
        throw error;
      }
    }

    const actionId = row.action_id || randomUUID();
    // A reclaimed first message can already have a reserved provider ID.
    const persistedSessionId = boundAgentFirstTurn ? null : chat.session_id;
    const legacyGroupFirstTurn = !persistedSessionId && groupTurn && !nativeAgentFirstTurn;
    const legacyBoundAgent = legacyGroupFirstTurn && hasBotAgentConfig(config);
    const boundAgentConfig = legacyBoundAgent ? preparedAgent?.binding.config ?? await resolveBotAgentConfig(config) : null;
    if (legacyBoundAgent && !boundAgentConfig) {
      throw new Error('Bot 绑定的 Agent 配置不存在或已不可访问');
    }
    if (boundAgentConfig && boundAgentConfig.agentsMd.length > 16_000) {
      throw new Error('Bot 绑定 Agent 的 AGENTS.md 不能超过 16000 个字符');
    }
    const scopedTeamAgent = config.scope === 'user' && boundAgentConfig?.scope === 'team' ? boundAgentConfig : null;
    const scopedRevision = scopedTeamAgent
      ? createHash('sha256').update(JSON.stringify([scopedTeamAgent.globalId, scopedTeamAgent.unifiedVersion])).digest('hex')
      : null;
    const legacySkillsOnly = legacyGroupFirstTurn && preparedAgent?.mode === 'legacy-skills';
    const legacySkills = boundAgentConfig && legacySkillsOnly ? legacyBotAgentSkills(boundAgentConfig) : boundAgentConfig?.skills ?? [];
    let sessionId = chat.session_id ?? '';
    const reservedSession = !persistedSessionId && (provider === 'claude-code' || provider === 'pi' || provider === 'dsh');
    if (reservedSession && !sessionId) {
      sessionId = randomUUID();
      if (!await reserveChatSession(resolvedChatId, sessionId)) throw new Error('Chat 正在初始化，请稍后重试');
    }
    if (boundAgentFirstTurn && reservedSession) firstAgentReservation = { chatId: resolvedChatId, sessionId };
    activeActionId = actionId;
    const link = createTrackedBotLink({
      idempotencyKey: actionId,
      cardType: 'chat_completed',
      buttonKey: 'open_chat',
      taskId: task.task_id,
      chatId: resolvedChatId,
    });
    const queueOnExistingChat = explicitlyResumedChat || resumableReferencedChat;
    if (queueOnExistingChat) {
      await markBotMessageQueuedForChat({
        messageId: row.id,
        taskId: task.task_id,
        chatId: resolvedChatId,
        provider,
        actionId,
      }, undefined, false);
    } else {
      const claimed = await markBotMessageDispatching({
        messageId: row.id,
        taskId: task.task_id,
        chatId: resolvedChatId,
        provider,
        actionId,
      });
      if (boundAgentFirstTurn && claimed === false) {
        return { kind: 'deferred', reason: 'Bot Agent 首轮已由其他处理器领取' };
      }
      await queueBotProcessingCard({ messageId: row.id, actionId, platformUrl: link.url });
    }
    onProcessingCardReady?.();
    const settings = chatSettings(chat.settings_json);
    const cwdRepo = settings.cwdRepo ?? task.repos[0]?.name;
    const cwdPath = settings.cwdPath ?? '.';
    const [requirementSystemPrompt, globalUserBotSystemPrompt] = !persistedSessionId
      ? await Promise.all([getTaskRequirementPrompt(task.task_id), getUserBotGlobalSystemPrompt()])
      : [null, ''];
    const groupHistory = !cardActionTarget && groupTurn && loadGroupHistory
      ? await loadGroupHistory(row.feishu_chat_id, row.feishu_message_id, row.feishu_create_time ?? undefined)
      : { text: '' };
    // Include fresh thread context in every turn, including native-session resumes.
    if (groupHistory.scope === 'topic' && groupHistory.threadId && groupHistory.text) {
      dispatchText = `${buildFeishuTopicHistoryPrompt({ scope: 'topic', threadId: groupHistory.threadId, text: groupHistory.text })}\n\n${dispatchText}`;
    }
    const selectedAttachmentRefs = selectRequestAttachmentRefs(
      messageAttachments,
      referencedMessage?.attachments ?? [],
    );
    const currentAttachmentRefs = selectedAttachmentRefs.current;
    const quotedAttachmentRefs = selectedAttachmentRefs.quoted;
    if ((currentAttachmentRefs.length > 0 || quotedAttachmentRefs.length > 0) && !downloadAttachments) {
      throw new Error('飞书附件下载器不可用');
    }
    // Plain attachments are required. A quoted forward or card can have individually inaccessible parts.
    const currentAttachments = downloadAttachments ? await downloadAttachments(currentAttachmentRefs, 'current') : [];
    const quotedAttachments = downloadAttachments ? await downloadAttachments(quotedAttachmentRefs, 'quoted') : [];
    if (referencedMessage?.attachments.some((ref) => ref.quotedPart)) {
      dispatchText += quotedAttachmentReport(referencedMessage.attachments, quotedAttachmentRefs, quotedAttachments, currentAttachments.length);
    }
    const uploadAttachment = (attachment: DownloadedBotAttachment) => uploadChatResourceBytes(
      config.ownerSsoId,
      resolvedChatId,
      {
        bytes: attachment.bytes,
        fileName: imageFileName(attachment, attachment.mimeType),
        mimeType: attachment.mimeType,
      },
    );
    const currentResources = await strictMap(currentAttachments, uploadAttachment);
    const quotedResources = await strictMap(quotedAttachments, uploadAttachment);
    const resources = [...currentResources, ...quotedResources];
    const turnContext = await botTurnContext(row, config);
    const botIdentitySystemPrompt = !persistedSessionId ? buildUserBotIdentitySystemPrompt(config.appId) : null;
    const botSystemPrompt = !persistedSessionId && !boundAgentConfig && !nativeAgentFirstTurn ? config.systemPrompt.trim() : '';
    const assetDirectory = `~/.weacon/tasks/${task.task_id}/agent-runtime/${scopedRevision ? `chats/${resolvedChatId}/${scopedRevision}/` : ''}files`;
    const boundAgentInstructions = boundAgentConfig?.agentsMd.trim();
    const boundAgentSystemPrompt = boundAgentConfig ? [
      boundAgentInstructions ? `<bound-user-agent name=${JSON.stringify(boundAgentConfig.name)}>\n${boundAgentInstructions}\n</bound-user-agent>` : null,
      !legacySkillsOnly && (boundAgentInstructions || scopedRevision)
        ? `完整 Agent 资产位于 ${assetDirectory}，AGENTS.md 为入口，按原相对路径读取 wiki/、skills/ 等文件。` : null,
    ].filter(Boolean).join('\n') : null;
    const groupSystemPrompt = !persistedSessionId && groupTurn
      ? buildFeishuGroupSystemPrompt(row.feishu_chat_id)
      : null;
    const systemPromptPrefix = [
      !persistedSessionId
        ? buildWeaconChatContextSystemPrompt({ chatId: resolvedChatId, taskId: task.task_id, provider })
        : null,
      requirementSystemPrompt,
      globalUserBotSystemPrompt || null,
      botIdentitySystemPrompt,
      !persistedSessionId ? firstTurnContextPrompt(turnContext) : null,
    ].filter(Boolean).join('\n\n');
    const systemPromptSuffix = [
      botSystemPrompt || null,
      groupSystemPrompt,
      groupHistory.scope !== 'topic' && groupHistory.text ? buildFeishuGroupHistoryPrompt(groupHistory.text) : null,
    ].filter(Boolean).join('\n\n');
    const systemPrompt = [systemPromptPrefix, boundAgentSystemPrompt, systemPromptSuffix].filter(Boolean).join('\n\n');
    const subagentEnabled = await prepareSubagentTurn(chat, Boolean(collaborationActor));
    settings.subagentFullAccess = true;
    const promptTrigger: PromptTrigger = collaborationActor?.kind === 'app' ? 'bot' : 'user';
    const eventId = analyticsEventId('prompt_submitted', actionId);
    await recordAnalyticsBestEffort({
      eventId,
      eventName: 'prompt_submitted',
      eventSource: 'server',
      actorSsoId: collaborationActor?.kind === 'app'
        ? null : digitalEmployee ? row.sender_sso_id : collaborationActor?.ssoId ?? config.ownerSsoId,
      entityType: 'chat',
      entityId: resolvedChatId,
      correlationId: actionId,
      result: 'success',
      properties: {
        chat_id: resolvedChatId,
        provider,
        is_first_turn: !persistedSessionId,
        attachment_count: resources.length,
        trigger: promptTrigger,
        origin: 'user_bot',
        collaboration: Boolean(collaborationActor),
        sender_kind: collaborationActor?.kind === 'app' ? 'app' : 'user',
      },
    });
    if (queueOnExistingChat) {
      await updateChatSettings(config.ownerSsoId, resolvedChatId, { ...settings, cwdRepo, cwdPath });
      await ensureChatMessageQueueSchema();
      try {
        await withWeaconTransaction(async transaction => {
          await enqueueChatMessageInTransaction(transaction, {
            ownerSsoId: config.ownerSsoId,
            chat,
            messageId: `user-bot:${row.id}`,
            actionId,
            payload: {
              text: dispatchText,
              turnContext,
              resourceIds: resources.map((resource) => resource.resourceId),
              mentions: [],
              cwdRepo,
              cwdPath,
              fullAccess: isAppServerProvider(provider) ? true : undefined,
              origin: 'user-bot',
              ...(digitalEmployee ? { digitalEmployeeGrant: digitalEmployee } : {}),
              subagentInjectionResumeId: observedPauseId,
              subagentAllowed: !collaborationActor,
            },
          });
          await markBotMessageQueuedForChat({ messageId: row.id, taskId: task.task_id, chatId: resolvedChatId, provider, actionId }, transaction);
          await queueBotQueuedCard({ messageId: row.id, actionId, platformUrl: link.url }, transaction);
        });
      } catch (error) {
        let accepted;
        try {
          accepted = await queryOneWeaconRow<{ action_id: string }>(
            `SELECT queued.action_id FROM weacon_chat_message_queue queued
              JOIN weacon_user_bot_messages message ON message.action_id = queued.action_id
              WHERE message.id = ? AND message.bot_id = ? AND message.sender_open_id = ?
                AND queued.message_id = ? AND queued.chat_id = ? AND queued.action_id = ?`,
            [row.id, config.id, row.sender_open_id, `user-bot:${row.id}`, resolvedChatId, actionId]);
        } catch {
          activeActionId = null;
          throw new GroupTasksEnqueueUnknownError('续聊入队结果暂时无法确认，平台会使用同一消息身份继续对账。');
        }
        if (!accepted) throw error;
      }
      await markAnalyticsEventSucceededBestEffort(eventId);
      activeActionId = null;
      void drainChatMessageQueue(resolvedChatId);
      return { kind: 'queued', actionId, taskId: task.task_id, chatId: resolvedChatId, provider };
    }
    const dispatch = await dispatchUserTurn(resolvedChatId, async () => {
      if (digitalEmployee) await validateDigitalEmployeeMessage(row.id, digitalEmployee);
      if (preparedAgent && !nativeAgentFirstTurn) {
        await validateLegacyBotAgentFirstTurn({ chatId: resolvedChatId, conversationId: conversation.conversation_id,
          taskId, ownerSsoId: config.ownerSsoId, provider, sourceMessageId: row.id, actionId, agentChat: preparedAgent.binding });
      }
      firstAgentDispatchMayHaveStarted = boundAgentFirstTurn;
      return dispatchAction(dispatchAgentId, {
        type: providerAction(provider),
        payload: {
          operation: isAppServerProvider(provider) ? 'turn' : undefined,
          taskId: task.task_id,
          chatId: resolvedChatId,
          sessionId: sessionId || undefined,
          text: dispatchText,
          turnContext,
          resume: Boolean(persistedSessionId),
          cwdRepo,
          cwdPath,
          settings,
          fullAccess: isAppServerProvider(provider) ? true : undefined,
          subagentEnabled,
          requirementSystemPrompt: !nativeAgentFirstTurn ? systemPrompt || undefined : undefined,
          taskAgentRuntime: legacyGroupFirstTurn ? {
            agentConfigId: scopedTeamAgent?.globalId ?? boundAgentConfig?.id ?? null,
            revision: scopedRevision ?? boundAgentConfig?.updatedAt ?? 'unbound',
            skills: legacySkills,
            ...(scopedRevision ? { chatScoped: true } : {}),
            ...(boundAgentConfig && !legacySkillsOnly ? { agentsMd: boundAgentConfig.agentsMd, files: agentAssetFiles(boundAgentConfig) } : {}),
          } : undefined,
          resources: resources.map((resource) => ({ resourceId: resource.resourceId, kind: resource.kind })),
        },
      }, {
        timeoutMs: 120_000,
        actionId,
        persist: true,
        ...(nativeAgentFirstTurn ? { botAgentFirstTurn: { botId: config.id, messageId: row.id, systemPromptPrefix, systemPromptSuffix } } : {}),
        ...(preparedAgent && boundAgentConfig?.scope === 'personal' ? { guardLegacyBotOverlay: true as const } : {}),
        ...(scopedTeamAgent ? { requireStableAgentChatRuntime: true as const } : {}),
        persistedRequestPayload: {
          origin: 'user_bot',
          taskId: task.task_id,
          chatId: resolvedChatId,
          provider,
        },
      });
    }, observedPauseId, actionId);
    if (boundAgentFirstTurn && !dispatch.ok) {
      const response = dispatch.body as { ok?: boolean; type?: string; code?: string; error?: string } | null;
      const rejectedByProvider = response?.ok === false && response.type === providerAction(provider);
      firstAgentDispatchMayHaveStarted = !dispatch.notDispatched && !rejectedByProvider;
      if (dispatch.notDispatched && response?.code === 'BOT_AGENT_CAPABILITY_UNAVAILABLE'
        && (row.age_seconds ?? 0) < BOT_AGENT_PROBE_RETRY_SECONDS) {
        const reason = response.error || '暂时无法确认开发机对话能力，请检查 DevBox 连接后重试';
        if (shouldGenerateTitle) await failChatTitleGeneration(resolvedChatId, titleActionId).catch(() => undefined);
        await deferBotMessage(row.id, reason, 5, actionId);
        return { kind: 'deferred', reason };
      }
      if (firstAgentDispatchMayHaveStarted) {
        // Leave the inbox dispatching. Receipt/callback reconciliation owns this turn now.
        return { kind: 'deferred', reason: 'Bot Agent 首轮派发结果尚未确认' };
      }
    }
    if (!dispatch.ok && (dispatch.status !== 504 || boundAgentFirstTurn)) {
      await Promise.all([
        ...(reservedSession && !boundAgentFirstTurn ? [clearMissingChatSession(resolvedChatId, sessionId)] : []),
        ...(shouldGenerateTitle ? [failChatTitleGeneration(resolvedChatId, titleActionId)] : []),
      ]).catch(() => undefined);
      throw new Error((dispatch.body as { error?: string } | null)?.error || 'DevBox 拒绝启动对话');
    }
    const result = dispatch.body && typeof dispatch.body === 'object'
      ? (dispatch.body as { result?: { sessionId?: unknown } }).result
      : undefined;
    const effectiveSessionId = sessionId || (typeof result?.sessionId === 'string' ? result.sessionId : '');
    await Promise.all([
      markBotMessageRunning(row.id),
      markResourcesUsed(resources.map((resource) => resource.resourceId)),
      markAnalyticsEventSucceededBestEffort(eventId),
      provider === 'traex'
        ? saveChatWorkingDirectory(config.ownerSsoId, resolvedChatId, { cwdRepo, cwdPath })
        : updateChatSettings(config.ownerSsoId, resolvedChatId, { ...settings, cwdRepo, cwdPath }),
      touchChatUserMessage(resolvedChatId),
      ...(effectiveSessionId && !chat.session_id ? [updateChatSession(resolvedChatId, effectiveSessionId)] : []),
    ]);
    if (shouldGenerateTitle) {
      titleGenerationLaunched = true;
      void generateChatTitle({
        chatId: resolvedChatId,
        taskId: task.task_id,
        agentId: dispatchAgentId,
        provider,
        model: typeof settings.model === 'string' ? settings.model : undefined,
        modelProviderId: settings.modelProviderId,
        text: titleText,
        actionId: titleActionId,
        prefix: 'Bot',
      });
    }
    return { kind: 'dispatched', actionId, taskId: task.task_id, chatId: resolvedChatId, provider };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (firstAgentDispatchMayHaveStarted) return { kind: 'deferred', reason: 'Bot Agent 首轮派发结果尚未确认' };
    if (firstAgentReservation) {
      await clearMissingChatSession(firstAgentReservation.chatId, firstAgentReservation.sessionId).catch(() => undefined);
    }
    if (pendingTitleGeneration && !titleGenerationLaunched) {
      await failChatTitleGeneration(pendingTitleGeneration.chatId, pendingTitleGeneration.actionId).catch(() => undefined);
    }
    const retryAgentProbe = error instanceof BotAgentCapabilityError && error.retryable
      && (row.age_seconds ?? 0) < BOT_AGENT_PROBE_RETRY_SECONDS;
    if (retryAgentProbe && !activeActionId) {
      await deferBotMessage(row.id, message, 5).catch(() => undefined);
      return { kind: 'deferred', reason: message };
    }
    if ((error instanceof TaskPendingError || error instanceof GroupTasksEnqueueUnknownError) && !activeActionId) {
      await deferBotMessage(row.id, message).catch(() => undefined);
      return { kind: 'deferred', reason: message };
    }
    if (activeActionId) {
      await settleBotTurn(activeActionId, { error: message }).catch(() => undefined);
    } else {
      await failBotMessage(row.id, message).catch(() => undefined);
      await completeBotCommand(row.id, `消息处理失败：${message}`, publicBotTasksUrl(), true).catch(() => undefined);
    }
    return { kind: 'failed', reason: message, actionId: activeActionId };
  }
}
