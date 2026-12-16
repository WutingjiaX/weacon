import 'server-only';

import type { DigitalEmployeeGrant } from '../auth/digital-employees';
import { digitalEmployeesSchemaAvailable } from '../rds/schema';
import { createHash, randomUUID } from 'node:crypto';
import { executeWeacon, queryWeaconRows, queryOneWeaconRow, withWeaconTransaction, type WeaconTransaction } from '../rds';
import { agentChatSchemaAvailable, botContextSchemaAvailable, ensureAgentRuntimeSnapshotSchema, ensureUserBotTopicSchema } from '../rds/schema';
import { createTrackedBotLink, publicBotConfigUrl, publicBotTasksUrl } from '../analytics/bot-links';
import type { ChatProvider } from '../tasks/providers';
import type { AgentConfig } from '../agent-configs/types';
import { decryptBotSecret, encryptBotSecret } from '../user-bots/credentials';
import type { GroupReplyMode, UserBotRuntimeConfig } from '../user-bots/registry';
import { parseBotMessageCommand } from './commands';
import { commandNeedsGroupTarget } from './command-policy';
import { botMessageAttachments, botMessageText } from './attachments';
import type { UserBotQuestion } from './cards';
import type { WorktreeWelcomeAction } from '../user-bots/worktree-welcome';
import { recordUserBotLogBestEffort, userBotTraceId } from './logs';
import { externalAppMentionAllowed } from './external-app-policy.mjs';

export interface IncomingBotMessage {
  botId: number;
  ownerSsoId: string;
  ownerOpenId: string;
  feishuMessageId: string;
  feishuParentMessageId?: string | null;
  feishuChatId: string;
  feishuCreateTime: number;
  senderOpenId: string;
  senderKind: 'user' | 'app';
  senderExternalId: string;
  senderAppId: string | null;
  senderOpenBotId: string | null;
  senderSsoId: string | null;
  digitalEmployee?: DigitalEmployeeGrant | null;
  allowGroupMentionsFromOthers: boolean;
  allowCrossTeamGroupMentions: boolean;
  groupReplyMode?: GroupReplyMode;
  privateTargetConfigured: boolean;
  groupTargetReady?: boolean;
  groupPreflightError?: string | null;
  senderResolutionError?: string | null;
  chatType: 'p2p' | 'group';
  messageType: string;
  content: string;
  hasAttachments?: boolean;
  mentionedBot?: boolean;
  triggerSource?: 'topic_created' | null;
  feishuChatMode?: string | null;
  feishuThreadId?: string | null;
  replyToMessageId?: string | null;
  routingIntent?: 'new_chat';
  cardActionConversationKind?: 'new_chat' | 'resume_chat';
  targetTaskId?: string | null;
  targetChatId?: string | null;
  targetProvider?: string | null;
  allowCommands?: boolean;
  onAccepted?: () => void;
}

export interface IncomingBotMessageClassification {
  command: ReturnType<typeof parseBotMessageCommand>;
  ingressResult: 'accepted' | 'ignored' | 'rejected' | 'failed';
  ingressReason: string | null;
  configurationError: string | null;
  status: string;
}

export function classifyIncomingBotMessage(input: IncomingBotMessage): IncomingBotMessageClassification {
  const effectiveMention = input.mentionedBot === true
    || (input.triggerSource === 'topic_created' && input.senderKind === 'user');
  const groupForward = input.chatType === 'group' && input.messageType === 'merge_forward';
  const supportedMessage = input.messageType === 'text' || input.messageType === 'post' || input.messageType === 'image'
    || input.messageType === 'file' || groupForward;
  const hasPrompt = Boolean(input.content.trim()) || input.hasAttachments === true;
  const ownerSender = input.senderKind === 'user' && (input.senderOpenId === input.ownerOpenId || (input.chatType === 'group' && input.digitalEmployee?.ownerSsoId === input.ownerSsoId));
  const allowedGroupUser = input.senderKind === 'user' && input.chatType === 'group' && effectiveMention
    && input.allowGroupMentionsFromOthers && Boolean(input.digitalEmployee?.ownerSsoId || input.senderSsoId);
  const allowedGroupApp = input.senderKind === 'app' && externalAppMentionAllowed({
    chatType: input.chatType,
    mentionedBot: input.mentionedBot === true,
    allowGroupMentionsFromOthers: input.allowGroupMentionsFromOthers,
    allowCrossTeamGroupMentions: input.allowCrossTeamGroupMentions,
  });
  const accepted = supportedMessage && hasPrompt
    && ((input.chatType === 'p2p' && ownerSender)
      || (input.chatType === 'group' && (ownerSender || allowedGroupUser || allowedGroupApp)));
  const command = accepted && !groupForward && input.allowCommands !== false
    ? parseBotMessageCommand(input.content, input.chatType, input.hasAttachments) : null;
  const missingPrivateTarget = accepted && input.chatType === 'p2p' && !command && !input.privateTargetConfigured;
  const failedGroupPreflight = accepted && input.chatType === 'group' && !command
    ? input.groupPreflightError?.trim() || null : null;
  const configurationError = missingPrivateTarget
    ? '机器人长连接已建立，但尚未配置 DevBox、Task 和 AI Agent' : failedGroupPreflight;
  const status = !supportedMessage || (input.chatType === 'group' && !effectiveMention)
    ? 'ignored' : configurationError ? 'failed'
      : accepted ? (input.chatType === 'group' && !input.groupTargetReady && commandNeedsGroupTarget(command?.name) ? 'provisioning' : 'queued')
        : 'rejected_sender';
  const ingressResult = status === 'ignored' ? 'ignored' : status === 'rejected_sender' ? 'rejected'
    : status === 'failed' ? 'failed' : 'accepted';
  const ingressReason = !supportedMessage ? 'unsupported_message' : !hasPrompt ? 'empty_prompt'
    : input.chatType === 'group' && !effectiveMention ? 'group_not_mentioned'
      : input.senderResolutionError ? 'sender_unresolved' : !accepted ? 'sender_not_allowed'
        : missingPrivateTarget ? 'private_target_missing' : failedGroupPreflight ? 'group_target_not_ready' : null;
  return { command, ingressResult, ingressReason, configurationError, status };
}

export interface ClaimedBotMessage {
  message_type: string;
  feishu_chat_mode: string | null;
  feishu_thread_id: string | null;
  id: number;
  bot_id: number;
  conversation_id: string;
  feishu_message_id: string;
  feishu_parent_message_id: string | null;
  feishu_chat_id: string;
  chat_type: 'p2p' | 'group';
  feishu_create_time: string | null;
  sender_open_id: string;
  sender_kind: 'user' | 'app' | null;
  sender_external_id: string | null;
  sender_app_id: string | null;
  sender_open_bot_id: string | null;
  sender_sso_id: string | null;
  digital_employee_json?: DigitalEmployeeGrant | string | null;
  content_encrypted: string;
  command: string | null;
  action_id: string | null;
  target_chat_id: string | null;
  target_task_id: string | null;
  target_provider: string | null;
  resumed_from_chat_id: string | null;
  routing_intent: string | null;
  card_action_conversation_kind: string | null;
  attempt: number;
  age_seconds: number;
}

export interface ClaimedGroupProvisioning {
  id: number;
  bot_id: number;
  feishu_message_id: string;
  feishu_chat_id: string;
  action_id: string | null;
}

export interface BotConversation {
  conversation_id: string;
  current_chat_id: string | null;
  generation: number;
}

export interface BotOutboxRow {
  receive_id_type: 'chat_id' | 'open_id';
  receive_id: string | null;
  delivered_chat_id: string | null;
  source_chat_name: string | null;
  feishu_chat_mode: string | null;
  sender_kind: 'user' | 'app' | null;
  sender_app_id: string | null;
  sender_open_bot_id: string | null;
  sender_open_id: string | null;
  id: number;
  bot_id: number;
  source_message_id: number | null;
  idempotency_key: string;
  feishu_chat_id: string;
  chat_type: 'p2p' | 'group' | null;
  reply_to_message_id: string | null;
  content_encrypted: string;
  card_state: 'queued' | 'processing' | 'awaiting_user' | 'conclusion' | 'error';
  card_kind: 'turn' | 'worktree_setup' | 'group_archive' | 'help' | 'tasks';
  platform_url: string;
  sent_message_id: string | null;
  delivery_mode: GroupReplyMode;
  processing_card_retracted_at: string | Date | null;
  terminal_message_id: string | null;
  owner_sso_id: string;
  target_owner_sso_id?: string | null;
  target_provider: string | null;
  target_task_id: string | null;
  target_worktree_status: string | null;
  attempt: number;
  target_chat_id: string | null;
  resumed_from_chat_id: string | null;
  response_images_json: string | BotResponseImage[] | null;
  response_images_error: string | null;
  interaction_request_id: string | null;
  interaction_questions_json: string | UserBotQuestion[] | null;
  worktree_welcome_text: string | null;
  worktree_welcome_actions_json: string | WorktreeWelcomeAction[] | null;
  help_actions_json: string | WorktreeWelcomeAction[] | null;
  card_action_operator_open_id: string | null;
  card_action_conversation_kind: string | null;
}

export interface BotResponseImage {
  resourceId: string;
  fileName: string;
  imageKey?: string;
}

export interface BotSentMessageContent {
  content: string;
  cardState: 'queued' | 'processing' | 'conclusion' | 'error';
}

export interface ReferencedBotTurn extends BotSentMessageContent {
  taskId: string;
  chatId: string;
  provider: string;
}

export async function recordIncomingBotMessage(input: IncomingBotMessage): Promise<string | null> {
  await ensureUserBotTopicSchema();
  const digitalSchema = await digitalEmployeesSchemaAvailable();
  if (input.digitalEmployee && !digitalSchema) throw new Error('数字员工配置需要 migration 066');
  const { command, configurationError, ingressReason, ingressResult, status } = classifyIncomingBotMessage(input);
  const actionId = ingressResult === 'accepted' && !command && !configurationError ? randomUUID() : null;
  const result = await withWeaconTransaction(async (transaction) => {
    const activeBot = await transaction.queryOne<{ id: number }>(
      'SELECT id FROM weacon_user_bots WHERE id = ? AND conversation_enabled = 1 FOR UPDATE',
      [input.botId],
    );
    if (!activeBot) return null;
    const conversationId = randomUUID();
    await transaction.execute(
      `INSERT INTO weacon_user_bot_conversations
         (conversation_id, bot_id, owner_sso_id, feishu_chat_id, sender_open_id,
          sender_kind, sender_external_id, sender_app_id, sender_open_bot_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE
         sender_kind = COALESCE(sender_kind, VALUES(sender_kind)),
         sender_external_id = COALESCE(sender_external_id, VALUES(sender_external_id)),
         sender_app_id = COALESCE(sender_app_id, VALUES(sender_app_id)),
         sender_open_bot_id = COALESCE(sender_open_bot_id, VALUES(sender_open_bot_id)),
         updated_at = CURRENT_TIMESTAMP(3)`,
      [conversationId, input.botId, input.ownerSsoId, input.feishuChatId, input.senderOpenId,
        input.senderKind, input.senderExternalId, input.senderAppId, input.senderOpenBotId],
    );
    const conversation = await transaction.queryOne<{ conversation_id: string }>(
      `SELECT conversation_id FROM weacon_user_bot_conversations
        WHERE bot_id = ? AND feishu_chat_id = ? AND sender_kind = ? AND sender_external_id = ?`,
      [input.botId, input.feishuChatId, input.senderKind, input.senderExternalId],
    );
    if (!conversation) throw new Error('Bot conversation upsert failed');
    const inserted = await transaction.execute(
      `INSERT INTO weacon_user_bot_messages
         (bot_id, conversation_id, feishu_message_id, feishu_parent_message_id, feishu_chat_id, chat_type, mentioned_bot,
          sender_open_id, sender_kind, sender_external_id, sender_app_id, sender_open_bot_id,
          sender_sso_id, feishu_create_time, message_type, ingress_result, ingress_reason,
          content_encrypted, command, routing_intent, card_action_conversation_kind,
          target_task_id, target_chat_id, target_provider, action_id, status, trigger_source, feishu_chat_mode, feishu_thread_id${digitalSchema ? ', digital_employee_json' : ''})
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?${digitalSchema ? ', ?' : ''})
       ON DUPLICATE KEY UPDATE feishu_message_id = feishu_message_id`,
      [input.botId, conversation.conversation_id, input.feishuMessageId, input.feishuParentMessageId || null, input.feishuChatId,
        input.chatType, input.mentionedBot === true, input.senderOpenId, input.senderKind, input.senderExternalId,
        input.senderAppId, input.senderOpenBotId, input.senderSsoId, input.feishuCreateTime || null,
        input.messageType, ingressResult, ingressReason, encryptBotSecret(input.content), command?.name ?? null,
        input.routingIntent ?? null, input.cardActionConversationKind ?? null,
        input.targetTaskId ?? null, input.targetChatId ?? null, input.targetProvider ?? null, actionId, status, input.triggerSource ?? (input.mentionedBot ? 'mention' : null),
        input.feishuChatMode ?? null, input.feishuThreadId ?? null,
        ...(digitalSchema ? [input.digitalEmployee ? JSON.stringify(input.digitalEmployee) : null] : [])],
    );
    // Put the acknowledgement card in the durable outbox during the ingress
    // transaction. It can now be delivered immediately, without waiting for
    // chat creation, target validation, or the next polling tick.
    const message = await transaction.queryOne<{ id: number; action_id: string | null }>(
      'SELECT id, action_id FROM weacon_user_bot_messages WHERE bot_id = ? AND feishu_message_id = ?',
      [input.botId, input.feishuMessageId],
    );
    if (!message) throw new Error('Bot message insert failed');
    if (inserted.affectedRows === 1 && actionId) {
      await transaction.execute(
        `INSERT INTO weacon_user_bot_outbox
           (bot_id, source_message_id, idempotency_key, feishu_chat_id, reply_to_message_id,
            content_encrypted, card_state, delivery_mode, platform_url)
         VALUES (?, ?, ?, ?, ?, ?, 'processing', ?, ?)`,
        [input.botId, message.id, `turn:${actionId}`, input.feishuChatId, input.replyToMessageId ?? input.feishuMessageId,
          encryptBotSecret('正在处理中'), input.chatType === 'group' && input.groupReplyMode === 'replace_with_new_card'
            ? 'replace_with_new_card' : 'update_card', publicBotTasksUrl()],
      );
    }
    if (inserted.affectedRows === 1 && command?.name === 'archive') {
      await transaction.execute(
        `INSERT INTO weacon_user_bot_outbox
           (bot_id, source_message_id, idempotency_key, feishu_chat_id, reply_to_message_id,
            content_encrypted, card_state, card_kind, platform_url)
         VALUES (?, ?, ?, ?, ?, ?, 'processing', 'group_archive', '')
         ON DUPLICATE KEY UPDATE idempotency_key = idempotency_key`,
        [input.botId, message.id, `archive:${input.botId}:${input.feishuMessageId}`,
          input.feishuChatId, input.feishuMessageId,
          encryptBotSecret(JSON.stringify({ stage: 'searching', tasks: [] }))],
      );
    }
    if (inserted.affectedRows === 1 && input.senderResolutionError) {
      await transaction.execute(
        `INSERT INTO weacon_user_bot_outbox
           (bot_id, source_message_id, idempotency_key, feishu_chat_id, reply_to_message_id,
            content_encrypted, card_state, platform_url)
         VALUES (?, ?, ?, ?, ?, ?, 'error', ?)
         ON DUPLICATE KEY UPDATE idempotency_key = idempotency_key`,
        [input.botId, message.id, `identity:${input.botId}:${input.feishuMessageId}`,
          input.feishuChatId, input.feishuMessageId, encryptBotSecret(input.senderResolutionError), publicBotTasksUrl()],
      );
    }
    if (inserted.affectedRows === 1 && configurationError) {
      await transaction.execute(
        `INSERT INTO weacon_user_bot_outbox
           (bot_id, source_message_id, idempotency_key, feishu_chat_id, reply_to_message_id,
            content_encrypted, card_state, platform_url)
         VALUES (?, ?, ?, ?, ?, ?, 'error', ?)
         ON DUPLICATE KEY UPDATE idempotency_key = idempotency_key`,
        [input.botId, message.id, `configuration:${input.botId}:${input.feishuMessageId}`,
          input.feishuChatId, input.feishuMessageId,
          encryptBotSecret(`消息处理失败：${configurationError}\n\n请完成配置之后，重新发起对话～`),
          publicBotConfigUrl(input.botId)],
      );
    }
    await transaction.execute(
      `INSERT INTO weacon_user_bot_connections (bot_id, config_version, status, last_event_at, last_heartbeat_at)
       VALUES (?, 0, 'connected', CURRENT_TIMESTAMP(3), CURRENT_TIMESTAMP(3))
       ON DUPLICATE KEY UPDATE last_event_at = CURRENT_TIMESTAMP(3), last_heartbeat_at = CURRENT_TIMESTAMP(3)`,
      [input.botId],
    );
    return { actionId: message.action_id, inserted: inserted.affectedRows === 1 };
  });
  if (result?.inserted && ingressResult === 'accepted' && !command && !configurationError) input.onAccepted?.();
  return result?.actionId ?? null;
}

export async function claimGroupProvisioningMessages(
  botIds: number[],
  holderId: string,
  limit = 10,
): Promise<ClaimedGroupProvisioning[]> {
  const activeBotIds = [...new Set(botIds.filter((id) => Number.isSafeInteger(id) && id > 0))];
  if (activeBotIds.length === 0 || !holderId) return [];
  const placeholders = activeBotIds.map(() => '?').join(',');
  return withWeaconTransaction(async (transaction) => {
    const rows = await transaction.query<ClaimedGroupProvisioning>(
      `SELECT message.id, message.bot_id, message.feishu_message_id, message.feishu_chat_id, message.action_id
         FROM weacon_user_bot_messages message
         JOIN weacon_user_bot_connections connection ON connection.bot_id = message.bot_id
           AND connection.holder_id = ? AND connection.status = 'connected'
           AND connection.lease_expires_at > CURRENT_TIMESTAMP(3)
        WHERE message.status = 'provisioning' AND message.bot_id IN (${placeholders})
          AND (message.lease_expires_at IS NULL OR message.lease_expires_at < CURRENT_TIMESTAMP(3))
        ORDER BY message.created_at, message.id
        LIMIT ${Math.max(1, Math.min(50, Math.trunc(limit)))}
        FOR UPDATE SKIP LOCKED`,
      [holderId, ...activeBotIds],
    );
    for (const row of rows) {
      await transaction.execute(
        `UPDATE weacon_user_bot_messages
            SET lease_expires_at = DATE_ADD(CURRENT_TIMESTAMP(3), INTERVAL 10 MINUTE),
                attempt = attempt + 1
          WHERE id = ? AND status = 'provisioning'`,
        [row.id],
      );
    }
    return rows;
  });
}

export async function activateProvisionedGroupMessage(messageId: number): Promise<void> {
  await executeWeacon(
    `UPDATE weacon_user_bot_messages SET status = 'queued', error = NULL, lease_expires_at = NULL
      WHERE id = ? AND status = 'provisioning'`,
    [messageId],
  );
}

export async function deferGroupProvisioningMessage(messageId: number): Promise<void> {
  await executeWeacon(
    `UPDATE weacon_user_bot_messages
        SET lease_expires_at = DATE_ADD(CURRENT_TIMESTAMP(3), INTERVAL 5 SECOND)
      WHERE id = ? AND status = 'provisioning'`,
    [messageId],
  );
}

export async function claimQueuedBotMessages(botIds: number[], holderId: string, limit = 10): Promise<ClaimedBotMessage[]> {
  const activeBotIds = [...new Set(botIds.filter((id) => Number.isSafeInteger(id) && id > 0))];
  if (activeBotIds.length === 0 || !holderId) return [];
  const placeholders = activeBotIds.map(() => '?').join(',');
  return withWeaconTransaction(async (transaction) => {
    await transaction.execute(
      `UPDATE weacon_user_bot_messages
          SET status = 'failed', lease_expires_at = NULL,
              error = 'inbox expired before processing'
        WHERE status = 'queued' AND bot_id IN (${placeholders})
          AND created_at <= DATE_SUB(CURRENT_TIMESTAMP(3), INTERVAL 10 MINUTE)`,
      activeBotIds,
    );
    const rows = await transaction.query<ClaimedBotMessage>(
      `SELECT m.*, TIMESTAMPDIFF(SECOND, m.created_at, CURRENT_TIMESTAMP(3)) AS age_seconds
         FROM weacon_user_bot_messages m
         JOIN weacon_user_bots bot ON bot.id = m.bot_id AND bot.conversation_enabled = 1
         JOIN weacon_user_bot_connections connection ON connection.bot_id = m.bot_id
           AND connection.holder_id = ? AND connection.status = 'connected'
           AND connection.lease_expires_at > CURRENT_TIMESTAMP(3)
        WHERE m.status = 'queued'
          AND m.bot_id IN (${placeholders})
          AND (m.lease_expires_at IS NULL OR m.lease_expires_at < CURRENT_TIMESTAMP(3))
          AND (
            (m.card_action_conversation_kind IS NOT NULL AND m.target_task_id IS NOT NULL AND m.target_provider IS NOT NULL)
            OR
            EXISTS (
              SELECT 1 FROM weacon_user_bot_group_worktrees group_worktree
               WHERE group_worktree.bot_id = m.bot_id
                 AND group_worktree.feishu_chat_id = m.feishu_chat_id
            )
            OR (m.chat_type = 'p2p' AND m.command IS NULL AND m.feishu_parent_message_id IS NOT NULL AND NOT EXISTS (
              SELECT 1 FROM weacon_user_bot_messages earlier_private
              WHERE earlier_private.conversation_id = m.conversation_id AND earlier_private.id < m.id
                AND earlier_private.status IN ('queued','processing')
            ) AND EXISTS (
              SELECT 1 FROM weacon_user_bot_conversations conversation
              JOIN weacon_task_chats chat ON chat.chat_id = conversation.current_chat_id
              WHERE conversation.conversation_id = m.conversation_id AND chat.session_id IS NOT NULL
                AND chat.owner_sso_id = bot.owner_sso_id
            ))
            OR (
              NOT EXISTS (
                SELECT 1 FROM weacon_user_bot_messages active
                 WHERE active.conversation_id = m.conversation_id
                   AND active.status IN ('processing','dispatching','running','queued_chat')
              )
              AND NOT EXISTS (
                SELECT 1 FROM weacon_user_bot_messages earlier
                 WHERE earlier.conversation_id = m.conversation_id
                   AND earlier.status = 'queued' AND earlier.id < m.id
              )
            )
          )
        ORDER BY m.created_at, m.id
        LIMIT ${Math.max(1, Math.min(50, Math.trunc(limit)))}
        FOR UPDATE SKIP LOCKED`,
      [holderId, ...activeBotIds],
    );
    for (const row of rows) {
      await transaction.execute(
        `UPDATE weacon_user_bot_messages
            SET status = 'processing', attempt = attempt + 1,
                lease_expires_at = DATE_ADD(CURRENT_TIMESTAMP(3), INTERVAL 3 MINUTE)
          WHERE id = ? AND status = 'queued'`,
        [row.id],
      );
    }
    return rows;
  });
}

export async function recoverStaleBotWork(): Promise<void> {
  await executeWeacon(
    `UPDATE weacon_user_bot_messages message
       LEFT JOIN weacon_chat_message_queue queued ON queued.action_id = message.action_id
        SET message.status = 'queued', message.error = 'chat queue handoff interrupted; retrying'
      WHERE message.status = 'queued_chat' AND queued.id IS NULL
        AND message.updated_at < DATE_SUB(CURRENT_TIMESTAMP(3), INTERVAL 10 SECOND)`,
  );
  await executeWeacon(
    `UPDATE weacon_user_bot_messages SET status = 'queued', lease_expires_at = NULL,
       error = 'worker lease expired before dispatch'
     WHERE status = 'processing' AND lease_expires_at < CURRENT_TIMESTAMP(3)`,
  );
  await executeWeacon(
    `UPDATE weacon_user_bot_outbox SET status = 'pending', lease_expires_at = NULL,
       next_attempt_at = CURRENT_TIMESTAMP(3), error = 'outbox worker lease expired'
     WHERE status = 'sending' AND lease_expires_at < CURRENT_TIMESTAMP(3)`,
  );
}

export async function listQueuedBotChatIds(): Promise<string[]> {
  await ensureAgentRuntimeSnapshotSchema();
  const rows = await queryWeaconRows<{ target_chat_id: string }>(
    `SELECT DISTINCT message.target_chat_id
       FROM weacon_user_bot_messages message
       JOIN weacon_chat_message_queue queued ON queued.action_id = message.action_id
       LEFT JOIN weacon_tasks task ON task.task_id = message.target_task_id
       LEFT JOIN weacon_agents agent ON agent.agent_id = task.agent_id
      WHERE message.status = 'queued_chat' AND queued.status = 'queued'
        AND (
          queued.last_error IS NULL OR queued.last_error NOT LIKE 'active-turn:%'
          OR agent.agent_id IS NULL
          OR (agent.runtime_report_at IS NULL OR agent.runtime_report_at < CURRENT_TIMESTAMP - INTERVAL 30 SECOND)
          OR NOT JSON_CONTAINS(COALESCE(agent.active_chats, JSON_ARRAY()), JSON_QUOTE(message.target_chat_id))
        )
        AND message.target_chat_id IS NOT NULL`,
  );
  return rows.map((row) => row.target_chat_id);
}

export async function recoverStaleBotTurns(): Promise<void> {
  const cancelledQueuedTurns = await queryWeaconRows<{ id: number; action_id: string; message_id: string; owner_sso_id: string; chat_id: string; last_error: string | null }>(
    `SELECT message.id, message.action_id, queued.message_id, queued.owner_sso_id, queued.chat_id, queued.last_error
       FROM weacon_user_bot_messages message
       JOIN weacon_chat_message_queue queued ON queued.action_id = message.action_id
      WHERE message.status = 'queued_chat' AND queued.status = 'cancelled'
        AND message.action_id IS NOT NULL`,
  );
  for (const row of cancelledQueuedTurns) {
    const delivery = await queryOneWeaconRow<{ id: number }>(
      `SELECT id FROM weacon_chat_message_deliveries WHERE owner_sso_id = ? AND chat_id = ?
        AND source_queue_id = ? AND status = 'accepted' LIMIT 1`, [row.owner_sso_id, row.chat_id, row.message_id]);
    if (delivery) {
      await settleBotTurn(row.action_id, { answer: '已插入本轮，将与当前轮次一起处理，结果在原对话卡片中回复。' });
      continue;
    }
    const { turnControlsAvailable } = await import('./turn-controls');
    if (await turnControlsAvailable()) {
      const control = await queryOneWeaconRow<{ operation: string; status: string }>(
        'SELECT operation, status FROM weacon_user_bot_turn_controls WHERE source_message_id = ?', [row.id]);
      // The control worker owns convergence; cancellation must not race it into
      // an irreversible failure while its card update is still in flight.
      if (control && control.operation === 'cancel' && control.status !== 'rejected') continue;
    }
    await settleBotTurn(row.action_id, { error: row.last_error || '排队续聊未能开始执行' });
  }
  // A task or chat can be deleted while its Agent action is still running. The
  // callback may never arrive afterwards, so close these turns before the
  // generic timeout.
  const orphaned = await queryWeaconRows<{ action_id: string; reason: string }>(
    `SELECT m.action_id,
            CASE WHEN task.task_id IS NULL THEN '关联 Task 已删除，本轮已自动结束'
                 ELSE '关联 Chat 已删除，本轮已自动结束' END AS reason
       FROM weacon_user_bot_messages m
       LEFT JOIN weacon_tasks task ON task.task_id = m.target_task_id
       LEFT JOIN weacon_task_chats chat
         ON chat.chat_id = m.target_chat_id AND chat.task_id = m.target_task_id
      WHERE m.status IN ('dispatching','running')
        AND m.action_id IS NOT NULL
        AND m.target_task_id IS NOT NULL
        AND m.target_chat_id IS NOT NULL
        AND (task.task_id IS NULL OR chat.chat_id IS NULL)`,
  );
  for (const row of orphaned) {
    await settleBotTurn(row.action_id, { error: row.reason });
  }
  const dispatching = await queryWeaconRows<{
    id: number;
    action_id: string;
    action_status: string | null;
    action_error: string | null;
  }>(
    `SELECT m.id, m.action_id, d.status AS action_status, d.error AS action_error
       FROM weacon_user_bot_messages m
       LEFT JOIN weacon_action_dispatches d ON d.action_id = m.action_id
      WHERE m.status = 'dispatching' AND m.lease_expires_at < CURRENT_TIMESTAMP(3)`,
  );
  for (const row of dispatching) {
    if (!row.action_status) {
      await executeWeacon(
        `UPDATE weacon_user_bot_messages SET status = 'queued',
           lease_expires_at = NULL, error = 'dispatch never started; retrying'
         WHERE id = ? AND status = 'dispatching'`,
        [row.id],
      );
    } else if (row.action_status === 'failed') {
      await settleBotTurn(row.action_id, { error: row.action_error || 'Agent 拒绝执行消息' });
    } else {
      await executeWeacon(
        `UPDATE weacon_user_bot_messages SET status = 'running', lease_expires_at = NULL
          WHERE id = ? AND status = 'dispatching'`,
        [row.id],
      );
    }
  }
  const abandoned = await queryWeaconRows<{ action_id: string }>(
    `SELECT action_id FROM weacon_user_bot_messages
      WHERE status = 'running' AND action_id IS NOT NULL
        AND updated_at < DATE_SUB(CURRENT_TIMESTAMP(3), INTERVAL 6 HOUR)`,
  );
  for (const row of abandoned) {
    await settleBotTurn(row.action_id, { error: '对话超过 6 小时没有收到终态，已自动结束' });
  }
}

export function botMessageContent(row: ClaimedBotMessage): string {
  return botMessageText(decryptBotSecret(row.content_encrypted));
}

export function botMessageAttachmentRefs(row: ClaimedBotMessage) {
  return botMessageAttachments(decryptBotSecret(row.content_encrypted));
}

export async function loadBotSentMessageContents(input: {
  botId: number;
  chatId: string;
  messageIds: string[];
}): Promise<Map<string, BotSentMessageContent>> {
  const messageIds = [...new Set(input.messageIds.filter(Boolean))].slice(0, 50);
  if (messageIds.length === 0) return new Map();
  const placeholders = messageIds.map(() => '?').join(',');
  const rows = await queryWeaconRows<{
    matched_message_id: string;
    content_encrypted: string;
    card_state: BotSentMessageContent['cardState'];
  }>(
    `SELECT CASE WHEN terminal_message_id IN (${placeholders}) THEN terminal_message_id ELSE sent_message_id END AS matched_message_id,
            content_encrypted, card_state
       FROM weacon_user_bot_outbox
      WHERE bot_id = ? AND feishu_chat_id = ?
        AND (sent_message_id IN (${placeholders}) OR terminal_message_id IN (${placeholders}))
      ORDER BY updated_at DESC, id DESC`,
    [...messageIds, input.botId, input.chatId, ...messageIds, ...messageIds],
  );
  const contents = new Map<string, BotSentMessageContent>();
  for (const row of rows) {
    if (contents.has(row.matched_message_id)) continue;
    try {
      contents.set(row.matched_message_id, {
        content: decryptBotSecret(row.content_encrypted),
        cardState: row.card_state,
      });
    } catch {
      // A stale or unreadable row must not prevent the surrounding group turn.
    }
  }
  return contents;
}

export async function resolveReferencedBotTurn(input: {
  botId: number;
  chatId: string;
  sentMessageId: string;
}): Promise<ReferencedBotTurn | null> {
  const row = await queryOneWeaconRow<{
    content_encrypted: string;
    card_state: BotSentMessageContent['cardState'];
    target_task_id: string | null;
    target_chat_id: string | null;
    target_provider: string | null;
  }>(
    `SELECT outbox.content_encrypted, outbox.card_state,
            message.target_task_id, message.target_chat_id, message.target_provider
       FROM weacon_user_bot_outbox outbox
       JOIN weacon_user_bot_messages message ON message.id = outbox.source_message_id
      WHERE outbox.bot_id = ? AND outbox.feishu_chat_id = ?
        AND (outbox.sent_message_id = ? OR outbox.terminal_message_id = ?)
        AND outbox.card_kind = 'turn'
        AND (message.command IS NULL OR message.command = 'tasks')
      ORDER BY outbox.updated_at DESC, outbox.id DESC LIMIT 1`,
    [input.botId, input.chatId, input.sentMessageId, input.sentMessageId],
  );
  if (!row) return null;
  if (!row.target_task_id || !row.target_chat_id || !row.target_provider) throw new Error('被引用的 Bot 对话尚未就绪或已失效，请稍后重试');
  try {
    return {
      content: decryptBotSecret(row.content_encrypted),
      cardState: row.card_state,
      taskId: row.target_task_id,
      chatId: row.target_chat_id,
      provider: row.target_provider,
    };
  } catch {
    throw new Error('被引用的 Bot 卡片内容不可读取，请进入平台查看原对话');
  }
}

export async function getBotConversation(conversationId: string): Promise<BotConversation | null> {
  return queryOneWeaconRow<BotConversation>(
    'SELECT conversation_id, current_chat_id, generation FROM weacon_user_bot_conversations WHERE conversation_id = ?',
    [conversationId],
  );
}

export interface BotAgentChatCreation {
  botId: number;
  configVersion: number;
  chatKind?: 'agent-chat' | 'task-chat';
  allowCrossTeam: boolean;
  feishuChatId: string;
  devboxId: string;
  actorSsoId: string | null;
  config: Pick<AgentConfig, 'id' | 'scope' | 'teamId' | 'globalId' | 'revision' | 'name'>;
  collaboration?: { actorSsoId: string; sourceMessageId: string; prompt: string };
}

interface BotChatCreation {
  chatId: string;
  conversationId: string;
  taskId: string;
  ownerSsoId: string;
  provider: ChatProvider;
  title: string | null;
  incrementGeneration: boolean;
  sourceMessageId?: number;
  agentChat?: BotAgentChatCreation;
}

type BotAgentChatTarget = Omit<BotChatCreation, 'incrementGeneration' | 'agentChat' | 'title'> & { title?: string | null };

const LEGACY_BOT_AGENT_ORIGIN_PREFIX = 'legacy-v1:';

function legacyBotAgentOrigin(source: BotAgentChatCreation): string {
  // Persist a 32-character binding fingerprint without adding runtime settings to the Chat.
  const binding = [source.botId, source.configVersion, source.config.globalId, source.config.revision, source.actorSsoId];
  const digest = createHash('sha256').update(JSON.stringify(binding)).digest().subarray(0, 16).toString('base64url');
  return LEGACY_BOT_AGENT_ORIGIN_PREFIX + digest;
}

export async function hasPinnedLegacyBotAgentChat(chatId: string, sourceMessageId: number): Promise<boolean> {
  if (!await botContextSchemaAvailable()) return false;
  const origin = await queryOneWeaconRow<{ origin_evidence: string }>(
    `SELECT origin_evidence FROM weacon_bot_chat_origins WHERE chat_id = ? AND source_message_id = ? AND chat_type = 'group'`,
    [chatId, sourceMessageId],
  );
  return origin?.origin_evidence.startsWith(LEGACY_BOT_AGENT_ORIGIN_PREFIX) === true;
}

export async function validateLegacyBotAgentContinuation(chatId: string, payload: Record<string, unknown>): Promise<void> {
  if (!await botContextSchemaAvailable()) return;
  const chat = await queryOneWeaconRow<{ chat_id: string; task_id: string; provider: ChatProvider; session_id: string | null }>(
    `SELECT chat.chat_id, chat.task_id, chat.provider, chat.session_id
       FROM weacon_bot_chat_origins origin JOIN weacon_task_chats chat ON chat.chat_id = origin.chat_id
      WHERE origin.chat_id = ? AND origin.chat_type = 'group' AND origin.origin_evidence LIKE ? AND chat.chat_kind = 'task-chat'`,
    [chatId, `${LEGACY_BOT_AGENT_ORIGIN_PREFIX}%`],
  );
  if (!chat) return;
  if (payload.taskId !== chat.task_id) throw new Error('Bot Agent 对话的 Task 绑定已失效');
  const { requireBotAgentFirstTurnReceipt } = await import('../tasks/bot-agent-chat-turn');
  await requireBotAgentFirstTurnReceipt(chat, payload);
}

async function prepareBotAgentChat(
  transaction: WeaconTransaction, input: BotAgentChatTarget, source: BotAgentChatCreation,
  options: { createNativeChat: boolean; agentChatReady: boolean; dispatchingActionId?: string },
): Promise<{ existingChatId: string | null; requirementId: number }> {
  const { createNativeChat, agentChatReady, dispatchingActionId } = options;
  const checkingDispatch = dispatchingActionId !== undefined;
  if (input.sourceMessageId == null) throw new Error('Bot 消息已失效或不属于当前群聊');
  const { authorizeBotAgentChat, hashAgentChatInput, insertAgentChat, resolveAgentChatTargetMetadata } = await import('../tasks/agent-chats');
  const task = await transaction.queryOne<{ requirement_id: number | null }>(
    `SELECT requirement_id FROM weacon_tasks WHERE task_id = ? AND owner_sso_id = ? AND agent_id = ?
      AND workspace_kind = 'task' AND archived_at IS NULL AND worktree_status = 'ready'
      AND status IN ('ready', 'ready_with_warnings') FOR UPDATE`,
    [input.taskId, input.ownerSsoId, source.devboxId],
  );
  if (!task?.requirement_id) throw new Error('群聊工作区已失效或不可运行');
  // Acquire Team and Agent locks before locking the Bot and its requirement binding.
  const target = { scope: source.config.scope, agentId: source.config.id, teamId: source.config.teamId };
  const owner = await authorizeBotAgentChat({ target, ownerSsoId: input.ownerSsoId,
    actorSsoId: source.actorSsoId, allowCrossTeam: source.allowCrossTeam }, transaction);
  const config = await resolveAgentChatTargetMetadata(owner, target, false, transaction);
  if (config.globalId !== source.config.globalId) throw new Error('Bot 绑定的 Agent 已失效');
  const bot = await transaction.queryOne<{
    agent_config_id: number | null; config_version: number; worktree_agent_id: string | null;
    allow_group_mentions_from_others: number; allow_cross_team_group_mentions: number;
  }>(
    `SELECT agent_config_id, config_version, worktree_agent_id, allow_group_mentions_from_others, allow_cross_team_group_mentions FROM weacon_user_bots
      WHERE id = ? AND scope = 'user' AND owner_sso_id = ? AND conversation_enabled = 1 FOR UPDATE`,
    [source.botId, input.ownerSsoId],
  );
  // The version check also verifies the collaboration settings used above.
  if (!bot || Number(bot.config_version) !== source.configVersion || Number(bot.agent_config_id) !== config.globalId) {
    throw new Error('Bot 的 Agent 绑定已变化，请重新发送');
  }
  const workspace = await transaction.queryOne<{ agent_id: string | null }>(
    `SELECT binding.agent_id FROM weacon_user_bot_group_worktrees binding
      JOIN weacon_requirements requirement ON requirement.id = binding.requirement_id AND requirement.team_id = binding.team_id
      WHERE binding.bot_id = ? AND binding.feishu_chat_id = ? AND binding.task_id = ?
        AND binding.owner_sso_id = ? AND requirement.id = ?
        AND requirement.deleted_at IS NULL FOR UPDATE`,
    [source.botId, source.feishuChatId, input.taskId, input.ownerSsoId, task.requirement_id],
  );
  if (!workspace) throw new Error('群聊工作区绑定已变化，请重新发送');
  if ((workspace.agent_id ?? bot.worktree_agent_id) !== source.devboxId) throw new Error('群聊开发机已变化，请重新发送');
  const conversation = await transaction.queryOne(
    `SELECT conversation_id FROM weacon_user_bot_conversations
      WHERE conversation_id = ? AND bot_id = ? AND feishu_chat_id = ? AND owner_sso_id = ? FOR UPDATE`,
    [input.conversationId, source.botId, source.feishuChatId, input.ownerSsoId],
  );
  if (!conversation) throw new Error('Bot 对话绑定已变化，请重新发送');
  const message = await transaction.queryOne<{
    target_chat_id: string | null; target_task_id: string | null; target_provider: string | null; sender_kind: 'user' | 'app' | null;
  }>(
    `SELECT target_chat_id, target_task_id, target_provider, sender_kind FROM weacon_user_bot_messages
      WHERE id = ? AND bot_id = ? AND conversation_id = ? AND feishu_chat_id = ? AND chat_type = 'group'
        AND status = ?${checkingDispatch ? ' AND action_id = ?' : ''} FOR UPDATE`,
    [input.sourceMessageId, source.botId, input.conversationId, source.feishuChatId,
      checkingDispatch ? 'dispatching' : 'processing', ...(checkingDispatch ? [dispatchingActionId] : [])],
  );
  if (!message) throw new Error('Bot 消息已失效或不属于当前群聊');
  if ((checkingDispatch || !message.target_chat_id) && config.revision !== source.config.revision) {
    throw new Error('Bot 绑定 Agent 的配置已更新，请重新发送');
  }
  if (checkingDispatch) {
    if (message.target_chat_id !== input.chatId) throw new Error('Bot 首轮的消息与对话绑定已失效');
    const allowCrossTeam = Boolean(bot.allow_group_mentions_from_others && bot.allow_cross_team_group_mentions);
    if (source.allowCrossTeam !== allowCrossTeam || (source.actorSsoId !== input.ownerSsoId && (!bot.allow_group_mentions_from_others
      || (message.sender_kind === 'app' ? !allowCrossTeam : !source.actorSsoId)))) {
      throw new Error('Bot 未允许当前发起人使用群聊协同');
    }
  }
  const requestKey = hashAgentChatInput(['bot', source.botId, input.sourceMessageId]);
  const inputHash = hashAgentChatInput([input.taskId, input.ownerSsoId, input.provider, config.globalId, source.actorSsoId]);
  const existing = agentChatReady ? await transaction.queryOne<{ chat_id: string; input_hash: string; chat_deleted_at: string | null }>(
    'SELECT chat_id, input_hash, chat_deleted_at FROM weacon_agent_chat_refs WHERE request_key = ? FOR UPDATE',
    [requestKey],
  ) : null;
  if (message.target_chat_id) {
    const chat = await transaction.queryOne<{ chat_kind: string }>(
      `SELECT chat_kind FROM weacon_task_chats
        WHERE chat_id = ? AND task_id = ? AND owner_sso_id = ? AND provider = ? FOR UPDATE`,
      [message.target_chat_id, input.taskId, input.ownerSsoId, input.provider],
    );
    if (!chat || message.target_task_id !== input.taskId || message.target_provider !== input.provider) {
      throw new Error('该飞书消息的对话已变化或被删除');
    }
    if (chat.chat_kind !== 'agent-chat' && chat.chat_kind !== 'task-chat') throw new Error('该飞书消息已关联其他对话');
    if (checkingDispatch && chat.chat_kind !== 'task-chat') throw new Error('旧版 Bot Agent 首轮须使用已绑定的 Task 对话');
    if (chat.chat_kind === 'agent-chat'
      ? !existing || existing.input_hash !== inputHash || existing.chat_deleted_at || existing.chat_id !== message.target_chat_id
      : existing != null) throw new Error('该飞书消息的 Agent 对话已变化或被删除');
    const origin = await transaction.queryOne<{ origin_evidence: string }>(
      `SELECT origin_evidence FROM weacon_bot_chat_origins
        WHERE chat_id = ? AND source_message_id = ? AND conversation_id = ? AND bot_id = ?
          AND feishu_chat_id = ? AND chat_type = 'group'`,
      [message.target_chat_id, input.sourceMessageId, input.conversationId, source.botId, source.feishuChatId],
    );
    if (!origin) throw new Error('该飞书消息与原对话来源不符');
    if (origin.origin_evidence.startsWith(LEGACY_BOT_AGENT_ORIGIN_PREFIX) && origin.origin_evidence !== legacyBotAgentOrigin(source)) {
      throw new Error('该飞书消息的 Bot Agent 绑定或配置已变化，请重新发送');
    }
    return { existingChatId: message.target_chat_id, requirementId: task.requirement_id };
  }
  if (existing) throw new Error('该飞书消息的 Agent 对话已变化或被删除');
  if (!createNativeChat && config.scope === 'team') throw new Error('团队 Agent 需要开发机支持会话资产隔离');
  if (createNativeChat) await insertAgentChat(transaction, {
    chatId: input.chatId, taskId: input.taskId, ownerSsoId: input.ownerSsoId, provider: input.provider,
    actorSsoId: source.actorSsoId ?? input.ownerSsoId, config, source: 'bot',
    requestKey, inputHash, sourceMessageId: String(input.sourceMessageId), title: input.title ?? undefined,
  });
  return { existingChatId: null, requirementId: task.requirement_id };
}

export async function createAndBindBotChat(input: BotChatCreation): Promise<string> {
  const botContextReady = await botContextSchemaAvailable();
  const createNativeChat = Boolean(input.agentChat && input.agentChat.chatKind !== 'task-chat');
  if (input.agentChat && !botContextReady) throw new Error('Bot Agent 对话需要 Weacon schema migration 065');
  if (createNativeChat) {
    await (await import('../tasks/agent-chats')).requireAgentChatSchema();
  }
  const agentChatReady = createNativeChat || (input.agentChat !== undefined && await agentChatSchemaAvailable());
  return withWeaconTransaction(async (transaction) => {
    if (input.agentChat) {
      const { existingChatId } = await prepareBotAgentChat(transaction, input, input.agentChat,
        { createNativeChat, agentChatReady });
      if (existingChatId) return existingChatId;
    }
    if (!createNativeChat) {
      await transaction.execute(
        `INSERT INTO weacon_task_chats
           (chat_id, task_id, owner_sso_id, provider, chat_kind, title, title_source, status)
         VALUES (?, ?, ?, ?, 'task-chat', ?, 'initial_query', 'in_progress')`,
        [input.chatId, input.taskId, input.ownerSsoId, input.provider, input.title],
      );
    }
    const collaboration = input.agentChat?.collaboration;
    if (collaboration) {
      const { createChatCollaboration } = await import('../tasks/registry');
      await createChatCollaboration({ chatId: input.chatId, sourceTaskId: input.taskId, targetOwnerSsoId: input.ownerSsoId,
        sourceOwnerSsoId: collaboration.actorSsoId, sourceChatId: collaboration.sourceMessageId,
        prompt: collaboration.prompt }, transaction);
    }
    const updated = await transaction.execute(
      `UPDATE weacon_user_bot_conversations
          SET current_chat_id = ?, generation = generation + ?
        WHERE conversation_id = ?`,
      [input.chatId, input.incrementGeneration ? 1 : 0, input.conversationId],
    );
    if (updated.affectedRows !== 1) throw new Error('Bot conversation binding no longer exists');
    if (input.sourceMessageId) {
      const messageUpdated = await transaction.execute(
        `UPDATE weacon_user_bot_messages
            SET target_task_id = ?, target_chat_id = ?, target_provider = ?
          WHERE id = ? AND status = 'processing'`,
        [input.taskId, input.chatId, input.provider, input.sourceMessageId],
      );
      if (messageUpdated.affectedRows !== 1) throw new Error('Bot command is no longer claimable');
    }
    if (botContextReady) {
      const originEvidence = input.agentChat && !createNativeChat ? legacyBotAgentOrigin(input.agentChat) : undefined;
      const registered = await (await import('../bot-context/origins')).registerBotChatOrigin(transaction, { ...input, originEvidence });
      if (input.agentChat && !registered) throw new Error('无法登记 Bot Agent 对话来源');
    }
    return input.chatId;
  });
}

export async function validateLegacyBotAgentFirstTurn(input: BotAgentChatTarget & {
  sourceMessageId: number; actionId: string; agentChat: BotAgentChatCreation;
}): Promise<void> {
  const [botContextReady, agentChatReady] = await Promise.all([botContextSchemaAvailable(), agentChatSchemaAvailable()]);
  if (!botContextReady) throw new Error('Bot Agent 对话需要 Weacon schema migration 065');
  const { requirementId } = await withWeaconTransaction((transaction) => prepareBotAgentChat(transaction, input, input.agentChat, {
    createNativeChat: false, agentChatReady, dispatchingActionId: input.actionId,
  }));
  const requester = input.agentChat.allowCrossTeam ? input.ownerSsoId : input.agentChat.actorSsoId ?? input.ownerSsoId;
  const { getUserBySsoId } = await import('../auth/users');
  const { resolveRequirementForTask } = await import('../teams');
  const user = await getUserBySsoId(requester);
  await resolveRequirementForTask(requirementId, [...new Set([requester, user?.email].filter((id): id is string => Boolean(id)))]);
}

export async function markBotMessageDispatching(input: {
  messageId: number;
  taskId: string;
  chatId: string;
  provider: string;
  actionId: string;
  resumedFromChatId?: string | null;
}): Promise<boolean> {
  const result = await executeWeacon(
    `UPDATE weacon_user_bot_messages
        SET status = 'dispatching', target_task_id = ?, target_chat_id = ?, target_provider = ?, resumed_from_chat_id = ?,
            action_id = ?, lease_expires_at = DATE_ADD(CURRENT_TIMESTAMP(3), INTERVAL 10 MINUTE)
      WHERE id = ? AND status = 'processing' AND (action_id IS NULL OR action_id = ?)`,
    [input.taskId, input.chatId, input.provider, input.resumedFromChatId || null, input.actionId, input.messageId, input.actionId],
  );
  return result.affectedRows === 1;
}

export async function markBotMessageQueuedForChat(input: {
  messageId: number;
  taskId: string;
  chatId: string;
  provider: string;
  actionId: string;
}, transaction?: WeaconTransaction, ready = true): Promise<void> {
  const execute = transaction ? transaction.execute : executeWeacon;
  const result = await execute(
    `UPDATE weacon_user_bot_messages
        SET status = IF(? = 1, 'queued_chat', 'processing'), target_task_id = ?, target_chat_id = ?, target_provider = ?,
            resumed_from_chat_id = ?, action_id = ?, lease_expires_at = IF(? = 1, NULL, lease_expires_at)
      WHERE id = ? AND status = 'processing'`,
    [ready ? 1 : 0, input.taskId, input.chatId, input.provider, input.chatId, input.actionId, ready ? 1 : 0, input.messageId],
  );
  if (ready && result.affectedRows !== 1) throw new Error('Bot 消息已不再等待入队');
}

export async function queueBotQueuedCard(input: {
  messageId: number;
  actionId: string;
  platformUrl: string;
}, transaction?: WeaconTransaction): Promise<void> {
  const execute = transaction ? transaction.execute : executeWeacon;
  await execute(
    `INSERT INTO weacon_user_bot_outbox
       (bot_id, source_message_id, idempotency_key, feishu_chat_id, reply_to_message_id,
        content_encrypted, card_state, platform_url)
     SELECT bot_id, id, ?, feishu_chat_id, feishu_message_id, ?, 'queued', ?
       FROM weacon_user_bot_messages WHERE id = ?
     ON DUPLICATE KEY UPDATE
       platform_url = VALUES(platform_url),
       pending_content_encrypted = IF(
         weacon_user_bot_outbox.sent_message_id IS NULL AND weacon_user_bot_outbox.status = 'sending',
         VALUES(content_encrypted), NULL
       ),
       pending_card_state = IF(
         weacon_user_bot_outbox.sent_message_id IS NULL AND weacon_user_bot_outbox.status = 'sending',
         'queued', NULL
       ),
       content_encrypted = IF(
         weacon_user_bot_outbox.sent_message_id IS NULL AND weacon_user_bot_outbox.status = 'sending',
         weacon_user_bot_outbox.content_encrypted, VALUES(content_encrypted)
       ),
       card_state = IF(
         weacon_user_bot_outbox.sent_message_id IS NULL AND weacon_user_bot_outbox.status = 'sending',
         weacon_user_bot_outbox.card_state, 'queued'
       ),
       status = IF(weacon_user_bot_outbox.sent_message_id IS NOT NULL, 'pending', weacon_user_bot_outbox.status),
       lease_expires_at = IF(weacon_user_bot_outbox.sent_message_id IS NOT NULL, NULL, weacon_user_bot_outbox.lease_expires_at),
       next_attempt_at = IF(weacon_user_bot_outbox.sent_message_id IS NOT NULL, CURRENT_TIMESTAMP(3), weacon_user_bot_outbox.next_attempt_at),
       error = NULL`,
    [`turn:${input.actionId}`, encryptBotSecret('已加入对话队列'), input.platformUrl, input.messageId],
  );
}

export async function markQueuedBotTurnRunning(queueRowId: number, actionId: string): Promise<void> {
  await withWeaconTransaction(async (transaction) => {
    const queueUpdated = await transaction.execute(
      `UPDATE weacon_chat_message_queue
          SET status = 'running', dispatched_at = CURRENT_TIMESTAMP(3), lease_expires_at = NULL
        WHERE id = ? AND action_id = ? AND status = 'dispatching'`,
      [queueRowId, actionId],
    );
    if (queueUpdated.affectedRows !== 1) throw new Error('User Bot chat queue row is no longer dispatching');
    const row = await transaction.queryOne<{ id: number }>(
      `SELECT id FROM weacon_user_bot_messages
        WHERE action_id = ? AND status = 'queued_chat' FOR UPDATE`,
      [actionId],
    );
    if (!row) throw new Error('User Bot turn is no longer queued');
    await transaction.execute(
      `UPDATE weacon_user_bot_messages SET status = 'running', lease_expires_at = NULL WHERE id = ?`,
      [row.id],
    );
    await transaction.execute(
      `UPDATE weacon_user_bot_outbox
          SET pending_content_encrypted = IF(weacon_user_bot_outbox.sent_message_id IS NULL AND weacon_user_bot_outbox.status = 'sending', ?, NULL),
              pending_card_state = IF(weacon_user_bot_outbox.sent_message_id IS NULL AND weacon_user_bot_outbox.status = 'sending', 'processing', NULL),
              content_encrypted = IF(weacon_user_bot_outbox.sent_message_id IS NULL AND weacon_user_bot_outbox.status = 'sending', weacon_user_bot_outbox.content_encrypted, ?),
              card_state = IF(weacon_user_bot_outbox.sent_message_id IS NULL AND weacon_user_bot_outbox.status = 'sending', weacon_user_bot_outbox.card_state, 'processing'),
              status = IF(weacon_user_bot_outbox.sent_message_id IS NOT NULL, 'pending', weacon_user_bot_outbox.status),
              lease_expires_at = IF(weacon_user_bot_outbox.sent_message_id IS NOT NULL, NULL, weacon_user_bot_outbox.lease_expires_at),
              next_attempt_at = IF(weacon_user_bot_outbox.sent_message_id IS NOT NULL, CURRENT_TIMESTAMP(3), weacon_user_bot_outbox.next_attempt_at), error = NULL
        WHERE source_message_id = ? AND idempotency_key = ?`,
      [encryptBotSecret('正在处理中'), encryptBotSecret('正在处理中'), row.id, `turn:${actionId}`],
    );
  });
}

export async function markBotMessageRunning(messageId: number): Promise<void> {
  await executeWeacon(
    `UPDATE weacon_user_bot_messages SET status = 'running', lease_expires_at = NULL
      WHERE id = ? AND status = 'dispatching'`,
    [messageId],
  );
}

export async function failBotMessage(messageId: number, error: string): Promise<void> {
  await executeWeacon(
    `UPDATE weacon_user_bot_messages SET status = 'failed', error = ?, lease_expires_at = NULL
      WHERE id = ? AND status IN ('processing','dispatching','running')`,
    [error.slice(0, 1024), messageId],
  );
}

export async function retryBotMessage(messageId: number, error: string): Promise<void> {
  await executeWeacon(
    `UPDATE weacon_user_bot_messages SET status = 'queued', error = ?, lease_expires_at = NULL
      WHERE id = ? AND status = 'processing'`,
    [error.slice(0, 1024), messageId],
  );
}

/** Keep the message and its target while a prerequisite is still progressing. */
export async function deferBotMessage(messageId: number, reason: string, delaySeconds = 2, notDispatchedActionId?: string): Promise<void> {
  const delay = Math.max(1, Math.min(60, Math.trunc(delaySeconds)));
  const state = notDispatchedActionId === undefined ? "status = 'processing'" : `status = 'dispatching' AND action_id = ?
        AND NOT EXISTS (SELECT 1 FROM weacon_action_dispatches dispatch WHERE dispatch.action_id = weacon_user_bot_messages.action_id)`;
  await executeWeacon(
    `UPDATE weacon_user_bot_messages SET status = 'queued', error = ?,
        lease_expires_at = DATE_ADD(CURRENT_TIMESTAMP(3), INTERVAL ${delay} SECOND)
      WHERE id = ? AND ${state}`,
    [reason.slice(0, 1024), messageId, ...(notDispatchedActionId === undefined ? [] : [notDispatchedActionId])],
  );
}

export async function completeBotCommand(
  messageId: number,
  response: string,
  platformUrl: string,
  failed = false,
  options: { helpActions?: WorktreeWelcomeAction[]; tasksCard?: import('./group-tasks-card').GroupTasksCard } = {},
): Promise<void> {
  await withWeaconTransaction(async (transaction) => {
    const row = await transaction.queryOne<{ bot_id: number; feishu_chat_id: string; feishu_message_id: string }>(
      'SELECT bot_id, feishu_chat_id, feishu_message_id FROM weacon_user_bot_messages WHERE id = ? FOR UPDATE',
      [messageId],
    );
    if (!row) return;
    await transaction.execute(
      `INSERT INTO weacon_user_bot_outbox
         (bot_id, source_message_id, idempotency_key, feishu_chat_id, reply_to_message_id,
          content_encrypted, card_state, card_kind, help_actions_json, platform_url)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE idempotency_key = idempotency_key`,
      [row.bot_id, messageId, `command:${row.bot_id}:${row.feishu_message_id}`,
        row.feishu_chat_id, row.feishu_message_id, encryptBotSecret(options.tasksCard ? JSON.stringify(options.tasksCard) : response),
        failed ? 'error' : 'conclusion', options.tasksCard ? 'tasks' : options.helpActions ? 'help' : 'turn',
        options.helpActions?.length ? JSON.stringify(options.helpActions) : null, platformUrl],
    );
    await transaction.execute(
      'UPDATE weacon_user_bot_messages SET status = ?, lease_expires_at = NULL, completed_at = CURRENT_TIMESTAMP(3) WHERE id = ?',
      [failed ? 'failed' : 'succeeded', messageId],
    );
  });
}

export async function queueBotProcessingCard(input: {
  messageId: number;
  actionId: string;
  platformUrl: string;
}): Promise<void> {
  await executeWeacon(
    `INSERT INTO weacon_user_bot_outbox
       (bot_id, source_message_id, idempotency_key, feishu_chat_id, reply_to_message_id,
        content_encrypted, card_state, platform_url)
     SELECT bot_id, id, ?, feishu_chat_id, feishu_message_id, ?, 'processing', ?
       FROM weacon_user_bot_messages WHERE id = ?
     ON DUPLICATE KEY UPDATE
       platform_url = VALUES(platform_url),
       pending_content_encrypted = IF(
         weacon_user_bot_outbox.sent_message_id IS NULL AND weacon_user_bot_outbox.status = 'sending',
         weacon_user_bot_outbox.content_encrypted, weacon_user_bot_outbox.pending_content_encrypted
       ),
       pending_card_state = IF(
         weacon_user_bot_outbox.sent_message_id IS NULL AND weacon_user_bot_outbox.status = 'sending',
         'processing', weacon_user_bot_outbox.pending_card_state
       ),
       status = IF(weacon_user_bot_outbox.sent_message_id IS NOT NULL, 'pending', weacon_user_bot_outbox.status),
       lease_expires_at = IF(weacon_user_bot_outbox.sent_message_id IS NOT NULL, NULL, weacon_user_bot_outbox.lease_expires_at),
       next_attempt_at = IF(weacon_user_bot_outbox.sent_message_id IS NOT NULL, CURRENT_TIMESTAMP(3), weacon_user_bot_outbox.next_attempt_at),
       error = NULL`,
    [`turn:${input.actionId}`, encryptBotSecret('正在处理中'), input.platformUrl, input.messageId],
  );
}

export async function updateBotTurnProgress(input: {
  actionId: string;
  state: 'queued' | 'processing';
  seq: number;
  position?: number | null;
  message?: string | null;
  elapsedSeconds?: number;
}): Promise<boolean> {
  const elapsedMinutes = Math.max(0, Math.floor((input.elapsedSeconds ?? 0) / 60));
  const details = [
    input.position != null ? `当前排在第 ${input.position} 位` : null,
    elapsedMinutes > 0 ? `已等待 ${elapsedMinutes} 分钟` : '刚刚进入队列',
    input.message?.trim() || null,
  ].filter(Boolean).join(' · ');
  const content = input.state === 'queued' ? `TraeX 正在等待模型资源。${details}` : '正在处理中';
  const encrypted = encryptBotSecret(content);
  const result = await executeWeacon(
    `UPDATE weacon_user_bot_outbox SET
       pending_content_encrypted = IF(weacon_user_bot_outbox.sent_message_id IS NULL AND weacon_user_bot_outbox.status = 'sending', ?, pending_content_encrypted),
       pending_card_state = IF(weacon_user_bot_outbox.sent_message_id IS NULL AND weacon_user_bot_outbox.status = 'sending', ?, pending_card_state),
       content_encrypted = IF(weacon_user_bot_outbox.sent_message_id IS NULL AND weacon_user_bot_outbox.status = 'sending', content_encrypted, ?),
       card_state = IF(weacon_user_bot_outbox.sent_message_id IS NULL AND weacon_user_bot_outbox.status = 'sending', card_state, ?),
       status = IF(weacon_user_bot_outbox.sent_message_id IS NOT NULL, 'pending', status),
       lease_expires_at = IF(weacon_user_bot_outbox.sent_message_id IS NOT NULL, NULL, lease_expires_at),
       next_attempt_at = IF(weacon_user_bot_outbox.sent_message_id IS NOT NULL, CURRENT_TIMESTAMP(3), next_attempt_at),
       error = NULL,
       progress_seq = ?
     WHERE idempotency_key = ?
       AND progress_seq < ?
       AND card_state IN ('queued','processing')
       AND (pending_card_state IS NULL OR pending_card_state IN ('queued','processing'))
       AND EXISTS (
         SELECT 1 FROM weacon_user_bot_messages
          WHERE weacon_user_bot_messages.id = weacon_user_bot_outbox.source_message_id
            AND weacon_user_bot_messages.status IN ('processing','dispatching','running')
       )`,
    [encrypted, input.state, encrypted, input.state, input.seq, `turn:${input.actionId}`, input.seq],
  );
  return result.affectedRows > 0;
}

export async function settleBotTurn(actionId: string, result: {
  answer?: string;
  error?: string;
  interrupted?: boolean;
  completedTurn?: { agentId: string; taskId: string; chatId: string; provider: ChatProvider };
}): Promise<boolean> {
  const outcome = await withWeaconTransaction(async (transaction) => {
    const row = await transaction.queryOne<{
      id: number;
      bot_id: number;
      feishu_chat_id: string;
      feishu_message_id: string;
      status: string;
      target_task_id: string | null;
      target_chat_id: string | null;
      chat_type: 'p2p' | 'group';
      sender_sso_id: string | null;
      sender_kind: 'user' | 'app' | null;
      trigger_source: string | null;
      ingress_result: string | null;
      mentioned_bot: number | boolean;
      command: string | null;
      card_action_conversation_kind: string | null;
      target_provider: string | null;
    }>(
      `SELECT id, bot_id, feishu_chat_id, feishu_message_id, status, target_task_id, target_chat_id,
              chat_type, sender_sso_id, sender_kind, trigger_source, ingress_result, mentioned_bot, command,
              card_action_conversation_kind, target_provider
         FROM weacon_user_bot_messages WHERE action_id = ? FOR UPDATE`,
      [actionId],
    );
    if (!row) return { settled: false as const, row: null };
    if (result.interrupted && row.status !== 'succeeded' && row.status !== 'failed') {
      const { turnControlsAvailable, refreshTurnControlCard } = await import('./turn-controls');
      if (await turnControlsAvailable()) {
        const changed = await transaction.execute(`UPDATE weacon_user_bot_turn_controls
          SET status = 'done', outcome = 'stopped', lease_token = NULL, lease_expires_at = NULL
          WHERE source_message_id = ? AND operation = 'stop' AND status IN ('queued','running','pending','unknown')`, [row.id]);
        if (changed.affectedRows) await refreshTurnControlCard(row.id, transaction);
      }
    }
    // Recovery and Agent callbacks may race. Once a turn reached a terminal
    // state, the first result wins so a late callback cannot resurrect an error
    // card with a dead Task/Chat link.
    if (row.status === 'succeeded' || row.status === 'failed') return { settled: true as const, row };
    const answer = result.answer?.trim();
    const completion = result.completedTurn;
    const groupCompletion = completion && !result.error && !result.interrupted
      && row.chat_type === 'group' && row.trigger_source === 'mention' && row.ingress_result === 'accepted'
      && row.sender_kind === 'user' && row.sender_sso_id && Number(row.mentioned_bot) === 1
      && !row.command && !row.card_action_conversation_kind
      && /^om_[A-Za-z0-9_-]+$/.test(row.feishu_message_id) && /^oc_[A-Za-z0-9_-]+$/.test(row.feishu_chat_id)
      && ['dispatching', 'queued_chat', 'running'].includes(row.status)
      ? await import('../bot/group-completion-outbox') : null;
    if (completion && row.sender_sso_id && groupCompletion && await groupCompletion.groupCompletionSchemaAvailable(transaction)) {
      // The new DM is only authorized by an Agent completion for the durable
      // target. Other settlement callers can still update the User Bot card.
      if (completion.chatId !== row.target_chat_id || completion.taskId !== row.target_task_id
        || completion.provider !== row.target_provider) return { settled: true as const, row: null };
      const target = await transaction.queryOne<{ chat_id: string }>(
        `SELECT chat.chat_id FROM weacon_task_chats chat
          JOIN weacon_tasks task ON task.task_id = chat.task_id
         WHERE chat.chat_id = ? AND chat.task_id = ? AND chat.provider = ? AND task.agent_id = ?`,
        [completion.chatId, completion.taskId, completion.provider, completion.agentId],
      );
      if (!target) return { settled: true as const, row: null };
      await groupCompletion.enqueueGroupCompletion(transaction, {
        actionId,
        sourceMessageId: row.id,
        recipientSsoId: row.sender_sso_id,
        taskId: completion.taskId,
        chatId: completion.chatId,
        provider: completion.provider,
        answer,
      });
    }
    const content = result.error ? `执行失败：${result.error}` : answer || '对话已完成，但没有可展示的文本结果。';
    const platformUrl = row.target_task_id && row.target_chat_id
      ? createTrackedBotLink({
          idempotencyKey: actionId,
          cardType: result.error ? 'chat_failed' : 'chat_completed',
          buttonKey: 'open_chat',
          taskId: row.target_task_id,
          chatId: row.target_chat_id,
        }).url
      : '';
    await transaction.execute(
      `INSERT INTO weacon_user_bot_outbox
         (bot_id, source_message_id, idempotency_key, feishu_chat_id, reply_to_message_id,
          content_encrypted, card_state, platform_url)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE
         pending_content_encrypted = IF(sent_message_id IS NULL, VALUES(content_encrypted), NULL),
         pending_card_state = IF(sent_message_id IS NULL, VALUES(card_state), NULL),
         content_encrypted = IF(sent_message_id IS NULL, content_encrypted, VALUES(content_encrypted)),
         card_state = IF(sent_message_id IS NULL, card_state, VALUES(card_state)),
         response_images_json = NULL,
         response_images_error = NULL,
         status = IF(sent_message_id IS NULL, status, 'pending'),
         lease_expires_at = IF(sent_message_id IS NULL, lease_expires_at, NULL),
         next_attempt_at = IF(sent_message_id IS NULL, next_attempt_at, CURRENT_TIMESTAMP(3)),
         error = NULL`,
      [row.bot_id, row.id, `turn:${actionId}`, row.feishu_chat_id, row.feishu_message_id,
        encryptBotSecret(content), result.error ? 'error' : 'conclusion', platformUrl],
    );
    await transaction.execute(
      'UPDATE weacon_user_bot_messages SET status = ?, error = ?, lease_expires_at = NULL, completed_at = CURRENT_TIMESTAMP(3) WHERE id = ?',
      [result.error ? 'failed' : 'succeeded', result.error?.slice(0, 1024) ?? null, row.id],
    );
    await transaction.execute(
      `UPDATE weacon_action_dispatches SET status = ?, error = ?
        WHERE action_id = ? AND status NOT IN ('done','failed')`,
      [result.error ? 'failed' : 'done', result.error?.slice(0, 1024) ?? null, actionId],
    );
    return { settled: true as const, row };
  });
  if (outcome.settled && outcome.row) {
    const row = outcome.row;
    recordUserBotLogBestEffort({
      eventId: `action:${actionId}:settled`, traceId: userBotTraceId(row.bot_id, row.feishu_message_id),
      botId: row.bot_id, botMessageId: row.id, feishuMessageId: row.feishu_message_id,
      feishuChatId: row.feishu_chat_id, chatType: row.chat_type, senderSsoId: row.sender_sso_id,
      stage: 'agent', eventType: result.error ? 'agent_turn_failed' : 'agent_turn_completed',
      result: result.error ? 'failure' : 'success', reasonCode: result.error ? 'provider_turn_failed' : null,
      targetTaskId: row.target_task_id, targetChatId: row.target_chat_id, provider: row.target_provider,
      actionId, error: result.error,
    });
  }
  return outcome.settled;
}

export async function isUserBotAction(actionId: string): Promise<boolean> {
  const row = await queryOneWeaconRow<{ request_payload: Record<string, unknown> | string | null }>(
    'SELECT request_payload FROM weacon_action_dispatches WHERE action_id = ?',
    [actionId],
  );
  if (!row?.request_payload) return false;
  try {
    const payload = typeof row.request_payload === 'string' ? JSON.parse(row.request_payload) as Record<string, unknown> : row.request_payload;
    return payload.origin === 'user_bot';
  } catch {
    return false;
  }
}

export async function beginBotTurnInteraction(input: {
  actionId: string;
  requestId: string;
  interactionKey: string;
  questions: UserBotQuestion[];
}): Promise<boolean> {
  return withWeaconTransaction(async (transaction) => {
    const row = await transaction.queryOne<{ id: number; bot_id: number; sender_open_id: string }>(
      `SELECT id, bot_id, sender_open_id FROM weacon_user_bot_messages
        WHERE action_id = ? AND status NOT IN ('succeeded','failed') FOR UPDATE`,
      [input.actionId],
    );
    if (!row) return false;
    const existing = await transaction.queryOne<{ interaction_key: string | null }>(
      `SELECT interaction_key FROM weacon_user_bot_outbox
        WHERE idempotency_key = ? AND card_kind = 'turn' FOR UPDATE`,
      [`turn:${input.actionId}`],
    );
    if (existing?.interaction_key === input.interactionKey) return true;
    const updated = await transaction.execute(
      `UPDATE weacon_user_bot_outbox SET
         content_encrypted = ?, card_state = 'awaiting_user', status = 'pending',
         lease_expires_at = NULL, next_attempt_at = CURRENT_TIMESTAMP(3), error = NULL,
         interaction_request_id = ?, interaction_key = ?, interaction_questions_json = ?,
         interaction_answers_json = NULL, interaction_operator_open_id = ?, interaction_status = 'pending',
         interaction_submission_action_id = NULL
       WHERE idempotency_key = ? AND card_kind = 'turn'
         AND (interaction_key IS NULL OR interaction_status NOT IN ('pending','queued'))`,
      [encryptBotSecret('Agent 需要你的回答后才能继续'), input.requestId, input.interactionKey,
        JSON.stringify(input.questions), row.sender_open_id, `turn:${input.actionId}`],
    );
    return updated.affectedRows > 0;
  });
}

export function botOutboxQuestions(row: BotOutboxRow): UserBotQuestion[] {
  if (!row.interaction_questions_json) return [];
  try {
    const value = typeof row.interaction_questions_json === 'string'
      ? JSON.parse(row.interaction_questions_json)
      : row.interaction_questions_json;
    return Array.isArray(value) ? value : [];
  } catch {
    return [];
  }
}

export async function claimBotOutbox(botIds: number[], limit = 20): Promise<BotOutboxRow[]> {
  const activeBotIds = [...new Set(botIds.filter((id) => Number.isSafeInteger(id) && id > 0))];
  if (activeBotIds.length === 0) return [];
  await ensureUserBotTopicSchema();
  const placeholders = activeBotIds.map(() => '?').join(',');
  return withWeaconTransaction(async (transaction) => {
    const rows = await transaction.query<BotOutboxRow>(
      `SELECT o.*, bot.owner_sso_id, message.target_provider, message.chat_type, message.feishu_chat_mode,
              message.sender_kind, message.sender_app_id, message.sender_open_bot_id, message.sender_open_id,
              COALESCE(o.target_task_id, message.target_task_id) AS target_task_id,
              task.worktree_status AS target_worktree_status,
              message.target_chat_id, target_chat.owner_sso_id AS target_owner_sso_id, message.resumed_from_chat_id,
              IF(message.card_action_conversation_kind IS NULL, NULL, message.sender_open_id) AS card_action_operator_open_id,
              message.card_action_conversation_kind
         FROM weacon_user_bot_outbox o
         JOIN weacon_user_bots bot ON bot.id = o.bot_id AND bot.conversation_enabled = 1
         LEFT JOIN weacon_user_bot_messages message ON message.id = o.source_message_id
         LEFT JOIN weacon_task_chats target_chat ON target_chat.chat_id = message.target_chat_id
         LEFT JOIN weacon_tasks task ON task.task_id = COALESCE(o.target_task_id, message.target_task_id)
        WHERE o.status = 'pending' AND o.bot_id IN (${placeholders})
          AND (o.next_attempt_at IS NULL OR o.next_attempt_at <= CURRENT_TIMESTAMP(3))
          AND (o.lease_expires_at IS NULL OR o.lease_expires_at < CURRENT_TIMESTAMP(3))
        ORDER BY FIELD(o.card_state, 'error', 'conclusion', 'awaiting_user', 'processing', 'queued'),
                 o.created_at, o.id LIMIT ${Math.max(1, Math.min(50, Math.trunc(limit)))}
        FOR UPDATE SKIP LOCKED`,
      activeBotIds,
    );
    for (const row of rows) {
      await transaction.execute(
        `UPDATE weacon_user_bot_outbox SET status = 'sending', attempt = attempt + 1,
           lease_expires_at = DATE_ADD(CURRENT_TIMESTAMP(3), INTERVAL 1 MINUTE) WHERE id = ?`,
        [row.id],
      );
    }
    return rows;
  });
}

export function botOutboxContent(row: BotOutboxRow): string {
  return decryptBotSecret(row.content_encrypted);
}

export function botOutboxImages(row: BotOutboxRow): BotResponseImage[] | null {
  if (row.response_images_json == null) return null;
  try {
    const parsed = typeof row.response_images_json === 'string'
      ? JSON.parse(row.response_images_json)
      : row.response_images_json;
    return Array.isArray(parsed) ? parsed.filter((item): item is BotResponseImage => (
      item != null && typeof item === 'object' && typeof item.resourceId === 'string'
      && typeof item.fileName === 'string' && (item.imageKey === undefined || typeof item.imageKey === 'string')
    )) : [];
  } catch {
    return [];
  }
}

export async function saveBotOutboxImages(id: number, images: BotResponseImage[], error: string | null = null): Promise<void> {
  await executeWeacon(
    'UPDATE weacon_user_bot_outbox SET response_images_json = ?, response_images_error = ? WHERE id = ?',
    [JSON.stringify(images), error?.slice(0, 1024) ?? null, id],
  );
}

export async function markBotOutboxDelivered(
  id: number,
  sentMessageId: string,
  deliveredState: BotOutboxRow['card_state'],
  deliveredChatId: string | null = null,
): Promise<void> {
  await executeWeacon(
    `UPDATE weacon_user_bot_outbox SET sent_message_id = ?, delivered_chat_id = COALESCE(?, delivered_chat_id), lease_expires_at = NULL,
       next_attempt_at = NULL, error = NULL,
       status = IF(pending_card_state IS NOT NULL, 'pending',
         IF(card_state = ?, IF(card_state IN ('queued','processing'), 'waiting_result', 'sent'), 'pending')),
       content_encrypted = COALESCE(pending_content_encrypted, content_encrypted),
       card_state = COALESCE(pending_card_state, card_state),
       pending_content_encrypted = NULL, pending_card_state = NULL
     WHERE id = ?`,
    [sentMessageId, deliveredChatId, deliveredState, id],
  );
}

export async function markBotProcessingCardRetracted(id: number): Promise<void> {
  await executeWeacon(
    `UPDATE weacon_user_bot_outbox
        SET processing_card_retracted_at = COALESCE(processing_card_retracted_at, CURRENT_TIMESTAMP(3)), error = NULL
      WHERE id = ? AND status = 'sending'`,
    [id],
  );
}

export async function markBotReplacementDelivered(
  id: number, terminalMessageId: string, deliveredState: BotOutboxRow['card_state'], deliveredChatId: string | null = null,
): Promise<void> {
  await executeWeacon(
    `UPDATE weacon_user_bot_outbox SET terminal_message_id = ?, delivered_chat_id = COALESCE(?, delivered_chat_id),
       lease_expires_at = NULL, next_attempt_at = NULL, error = NULL,
       status = IF(pending_card_state IS NOT NULL OR card_state <> ?, 'pending', 'sent'),
       content_encrypted = COALESCE(pending_content_encrypted, content_encrypted),
       card_state = COALESCE(pending_card_state, card_state),
       pending_content_encrypted = NULL, pending_card_state = NULL WHERE id = ?`,
    [terminalMessageId, deliveredChatId, deliveredState, id],
  );
}

export async function retryBotOutbox(
  id: number,
  error: string,
  options: { transient?: boolean } = {},
): Promise<void> {
  const retryDelaySeconds = options.transient ? 2 : null;
  await executeWeacon(
    `UPDATE weacon_user_bot_outbox SET status = 'pending', error = ?, lease_expires_at = NULL,
       attempt = IF(? IS NULL, attempt, GREATEST(0, attempt - 1)),
       next_attempt_at = DATE_ADD(CURRENT_TIMESTAMP(3), INTERVAL
         IF(? IS NULL, LEAST(300, POW(2, LEAST(attempt, 8))), ?) SECOND)
     WHERE id = ?`,
    [error.slice(0, 1024), retryDelaySeconds, retryDelaySeconds, retryDelaySeconds, id],
  );
}

export async function failBotOutbox(id: number, error: string): Promise<void> {
  await executeWeacon(
    `UPDATE weacon_user_bot_outbox SET status = 'failed', error = ?, lease_expires_at = NULL,
       next_attempt_at = NULL WHERE id = ?`,
    [error.slice(0, 1024), id],
  );
}

export async function claimBotConnection(config: UserBotRuntimeConfig, holderId: string): Promise<boolean> {
  return withWeaconTransaction(async (transaction) => {
    const activeBot = await transaction.queryOne<{ id: number }>(
      `SELECT id FROM weacon_user_bots
        WHERE id = ? AND conversation_enabled = 1 AND config_version = ? FOR UPDATE`,
      [config.id, config.configVersion],
    );
    if (!activeBot) return false;
    await transaction.execute(
      `INSERT INTO weacon_user_bot_connections (bot_id, config_version, status)
       VALUES (?, ?, 'disconnected') ON DUPLICATE KEY UPDATE bot_id = bot_id`,
      [config.id, config.configVersion],
    );
    const row = await transaction.queryOne<{
      holder_id: string | null;
      lease_expires_at: string | Date | null;
      retry_at: string | Date | null;
    }>(
      'SELECT holder_id, lease_expires_at, retry_at FROM weacon_user_bot_connections WHERE bot_id = ? FOR UPDATE',
      [config.id],
    );
    if (row?.retry_at && new Date(row.retry_at).getTime() > Date.now()) return false;
    const leaseExpired = !row?.lease_expires_at || new Date(row.lease_expires_at).getTime() <= Date.now();
    if (row?.holder_id && row.holder_id !== holderId && !leaseExpired) return false;
    await transaction.execute(
      `UPDATE weacon_user_bot_connections SET holder_id = ?, config_version = ?, status = 'connecting',
         lease_expires_at = DATE_ADD(CURRENT_TIMESTAMP(3), INTERVAL 30 SECOND), last_error = NULL, retry_at = NULL WHERE bot_id = ?`,
      [holderId, config.configVersion, config.id],
    );
    return true;
  });
}

export async function heartbeatBotConnection(botId: number, holderId: string, status = 'connected'): Promise<boolean> {
  const result = await executeWeacon(
    `UPDATE weacon_user_bot_connections SET status = ?, last_heartbeat_at = CURRENT_TIMESTAMP(3),
       connected_at = COALESCE(connected_at, CURRENT_TIMESTAMP(3)),
       last_error = IF(? = 'connected', NULL, last_error),
       failure_count = IF(? = 'connected', 0, failure_count),
       retry_at = IF(? = 'connected', NULL, retry_at),
       lease_expires_at = DATE_ADD(CURRENT_TIMESTAMP(3), INTERVAL 30 SECOND)
     WHERE bot_id = ? AND holder_id = ?`,
    [status, status, status, status, botId, holderId],
  );
  return result.affectedRows === 1;
}

export async function failBotConnection(botId: number, holderId: string, error: string): Promise<void> {
  await executeWeacon(
    `UPDATE weacon_user_bot_connections SET status = 'reconnecting', last_error = ?, failure_count = failure_count + 1,
       retry_at = DATE_ADD(CURRENT_TIMESTAMP(3), INTERVAL LEAST(300, POW(2, LEAST(failure_count + 1, 8))) SECOND),
       lease_expires_at = DATE_ADD(CURRENT_TIMESTAMP(3), INTERVAL 30 SECOND) WHERE bot_id = ? AND holder_id = ?`,
    [error.slice(0, 1024), botId, holderId],
  );
}

export async function releaseBotConnection(botId: number, holderId: string): Promise<void> {
  await executeWeacon(
    `UPDATE weacon_user_bot_connections SET holder_id = NULL, status = 'disconnected', lease_expires_at = NULL
      WHERE bot_id = ? AND holder_id = ?`,
    [botId, holderId],
  );
}
