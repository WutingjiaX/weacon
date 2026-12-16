import { authorizedDigitalEmployee, assertDigitalEmployeeGroupAccess } from './digital-employees';
import type { DigitalEmployeeGrant } from '../auth/digital-employees';
import 'server-only';

import { randomUUID } from 'node:crypto';
import { executeWeacon, queryOneWeaconRow, withWeaconTransaction } from '../rds';
import type { UserBotRuntimeConfig } from '../user-bots/registry';
import { parseStoredWorktreeActions } from '../user-bots/worktree-welcome';
import { recordIncomingBotMessage } from './store';
import { encodeBotMessage } from './attachments';
import { invokeNotifyWebhookTarget } from './notify-webhook';
import { getGroupWorktreeBinding } from './group-worktrees';
import { resolveRequirementForTask } from '../teams';

interface WorktreeWelcomeCardRow {
  feishu_chat_id: string;
  receive_id_type: string;
  card_state: string;
  target_task_id: string | null;
  worktree_welcome_actions_json: string | unknown[] | null;
  worktree_status: string | null;
}

interface HelpCardRow {
  card_state: string;
  help_actions_json: string | unknown[] | null;
  chat_type: string;
}

async function helpCard(botId: number, messageId: string, feishuChatId: string): Promise<HelpCardRow | null> {
  return queryOneWeaconRow<HelpCardRow>(
    `SELECT outbox.card_state, outbox.help_actions_json, message.chat_type
       FROM weacon_user_bot_outbox outbox
       JOIN weacon_user_bot_messages message ON message.id = outbox.source_message_id
      WHERE outbox.bot_id = ? AND outbox.sent_message_id = ? AND outbox.feishu_chat_id = ?
        AND outbox.card_kind = 'help'`,
    [botId, messageId, feishuChatId],
  );
}

async function welcomeCard(botId: number, messageId: string, feishuChatId: string): Promise<WorktreeWelcomeCardRow | null> {
  return queryOneWeaconRow<WorktreeWelcomeCardRow>(
    `SELECT outbox.card_state, outbox.target_task_id, outbox.worktree_welcome_actions_json,
            outbox.feishu_chat_id, outbox.receive_id_type,
            task.worktree_status
       FROM weacon_user_bot_outbox outbox
       JOIN weacon_user_bot_group_worktrees binding
         ON binding.bot_id = outbox.bot_id AND binding.feishu_chat_id = outbox.feishu_chat_id
        AND binding.task_id = outbox.target_task_id
       LEFT JOIN weacon_tasks task ON task.task_id = outbox.target_task_id
      WHERE outbox.bot_id = ? AND outbox.sent_message_id = ? AND COALESCE(outbox.delivered_chat_id, outbox.feishu_chat_id) = ?
        AND outbox.card_kind = 'worktree_setup'`,
    [botId, messageId, feishuChatId],
  );
}

export async function authorizedOperator(input: {
  config: UserBotRuntimeConfig;
  feishuChatId: string;
  operatorOpenId: string;
  operatorSsoId: string | null;
  digitalEmployee?: DigitalEmployeeGrant | null;
  chatType?: string;
}): Promise<boolean> {
  if (input.operatorOpenId === input.config.ownerOpenId) return true;
  if (input.chatType !== 'p2p') {
    const employee = await authorizedDigitalEmployee(input.config, { sender_kind: 'user', digital_employee_json: input.digitalEmployee });
    if (employee) {
      await assertDigitalEmployeeGroupAccess(input.config, employee, input.feishuChatId);
      return true;
    }
  }
  if (input.chatType === 'p2p' || !input.config.allowGroupMentionsFromOthers || !input.operatorSsoId) return false;
  const binding = await getGroupWorktreeBinding(input.config.id, input.feishuChatId);
  if (!binding) return false;
  try {
    await resolveRequirementForTask(binding.requirement_id,
      input.config.allowCrossTeamGroupMentions ? input.config.ownerSsoId : input.operatorSsoId);
    return true;
  } catch {
    return false;
  }
}

async function claimWelcomeActionCooldown(input: {
  botId: number;
  messageId: string;
  actionIndex: number;
  operatorOpenId: string;
  eventId: string;
}): Promise<string | null> {
  const triggerId = randomUUID();
  return withWeaconTransaction(async (transaction) => {
    await transaction.execute(
      `INSERT INTO weacon_user_bot_worktree_welcome_cooldowns
         (bot_id, message_id, action_index, operator_open_id, trigger_id, last_event_id, last_triggered_at)
       VALUES (?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP(3))
       ON DUPLICATE KEY UPDATE
         trigger_id = IF(last_triggered_at <= DATE_SUB(CURRENT_TIMESTAMP(3), INTERVAL 10 SECOND), VALUES(trigger_id), trigger_id),
         last_event_id = IF(last_triggered_at <= DATE_SUB(CURRENT_TIMESTAMP(3), INTERVAL 10 SECOND), VALUES(last_event_id), last_event_id),
         last_triggered_at = IF(last_triggered_at <= DATE_SUB(CURRENT_TIMESTAMP(3), INTERVAL 10 SECOND), VALUES(last_triggered_at), last_triggered_at)`,
      [input.botId, input.messageId, input.actionIndex, input.operatorOpenId, triggerId, input.eventId],
    );
    const row = await transaction.queryOne<{ trigger_id: string }>(
      `SELECT trigger_id FROM weacon_user_bot_worktree_welcome_cooldowns
        WHERE bot_id = ? AND message_id = ? AND action_index = ? AND operator_open_id = ? FOR UPDATE`,
      [input.botId, input.messageId, input.actionIndex, input.operatorOpenId],
    );
    return row?.trigger_id === triggerId ? triggerId : null;
  });
}

export async function startWorktreeWelcomeChat(input: {
  config: UserBotRuntimeConfig;
  messageId: string;
  feishuChatId: string;
  operatorOpenId: string;
  operatorSsoId: string | null;
  digitalEmployee?: DigitalEmployeeGrant | null;
  actionIndex: number;
  eventId: string;
}): Promise<'accepted' | 'cooldown' | 'forbidden' | 'invalid' | 'missing'> {
  const row = await welcomeCard(input.config.id, input.messageId, input.feishuChatId);
  if (!row || row.card_state !== 'conclusion' || !row.target_task_id || row.worktree_status !== 'ready') return 'missing';
  const actions = parseStoredWorktreeActions(row.worktree_welcome_actions_json);
  const action = actions[input.actionIndex];
  if (!action || action.type !== 'new_chat') return 'invalid';
  const owner = input.operatorOpenId === input.config.ownerOpenId;
  if (row.receive_id_type === 'open_id' && input.operatorOpenId !== input.config.ownerOpenId) return 'forbidden';
  if (!await authorizedOperator({ ...input, feishuChatId: row.feishu_chat_id })) return 'forbidden';
  const triggerId = await claimWelcomeActionCooldown({ botId: input.config.id, messageId: input.messageId,
    actionIndex: input.actionIndex, operatorOpenId: input.operatorOpenId, eventId: input.eventId });
  if (!triggerId) return 'cooldown';
  const actionId = await recordIncomingBotMessage({
    botId: input.config.id,
    ownerSsoId: input.config.ownerSsoId,
    ownerOpenId: input.config.ownerOpenId,
    feishuMessageId: `card-action:${triggerId}`,
    replyToMessageId: input.messageId,
    feishuParentMessageId: null,
    feishuChatId: row.feishu_chat_id,
    feishuCreateTime: Date.now(),
    senderOpenId: input.operatorOpenId,
    senderKind: 'user',
    senderExternalId: `user:${input.operatorOpenId}`,
    senderAppId: null,
    senderOpenBotId: null,
    digitalEmployee: input.digitalEmployee,
    senderSsoId: owner ? input.config.ownerSsoId : input.operatorSsoId,
    allowGroupMentionsFromOthers: input.config.allowGroupMentionsFromOthers,
    allowCrossTeamGroupMentions: input.config.allowCrossTeamGroupMentions,
    privateTargetConfigured: false,
    groupTargetReady: true,
    chatType: 'group',
    messageType: 'text',
    content: encodeBotMessage(action.value, []),
    mentionedBot: true,
    cardActionConversationKind: 'new_chat',
    allowCommands: false,
  });
  return actionId ? 'accepted' : 'invalid';
}

export async function invokeWorktreeWelcomeWebhook(input: {
  config: UserBotRuntimeConfig;
  messageId: string;
  feishuChatId: string;
  operatorOpenId: string;
  operatorSsoId: string | null;
  digitalEmployee?: DigitalEmployeeGrant | null;
  actionIndex: number;
  eventId: string;
}): Promise<'accepted' | 'cooldown' | 'forbidden' | 'invalid' | 'missing'> {
  const row = await welcomeCard(input.config.id, input.messageId, input.feishuChatId);
  if (!row || row.card_state !== 'conclusion' || !row.target_task_id || row.worktree_status !== 'ready') return 'missing';
  if (row.receive_id_type === 'open_id' && input.operatorOpenId !== input.config.ownerOpenId) return 'forbidden';
  if (!await authorizedOperator({ ...input, feishuChatId: row.feishu_chat_id })) return 'forbidden';
  const action = parseStoredWorktreeActions(row.worktree_welcome_actions_json)[input.actionIndex];
  if (!action || action.type !== 'webhook') return 'invalid';
  const triggerId = await claimWelcomeActionCooldown({ botId: input.config.id, messageId: input.messageId,
    actionIndex: input.actionIndex, operatorOpenId: input.operatorOpenId, eventId: input.eventId });
  if (!triggerId) return 'cooldown';
  const inserted = await executeWeacon(
    `INSERT IGNORE INTO weacon_user_bot_worktree_welcome_invocations
       (event_id, bot_id, message_id, action_index, operator_open_id)
     VALUES (?, ?, ?, ?, ?)`,
    [triggerId, input.config.id, input.messageId, input.actionIndex, input.operatorOpenId],
  );
  if (inserted.affectedRows !== 1) return 'cooldown';
  try {
    await invokeNotifyWebhookTarget({
      ownerSsoId: input.config.ownerSsoId,
      targetId: action.value,
      eventId: triggerId,
      payload: { event: 'weacon.worktree.welcome.action', eventId: triggerId,
        action: { type: action.type, index: input.actionIndex },
        context: { botId: input.config.id, taskId: row.target_task_id, feishuChatId: row.feishu_chat_id } },
    });
    await executeWeacon(`UPDATE weacon_user_bot_worktree_welcome_invocations
      SET status = 'succeeded', last_error = NULL WHERE event_id = ?`, [triggerId]);
    return 'accepted';
  } catch (error) {
    await executeWeacon(`UPDATE weacon_user_bot_worktree_welcome_invocations
      SET status = 'failed', last_error = ? WHERE event_id = ?`,
    [(error instanceof Error ? error.message : String(error)).slice(0, 1024), triggerId]);
    throw error;
  }
}

export async function startHelpChat(input: {
  config: UserBotRuntimeConfig;
  messageId: string;
  feishuChatId: string;
  operatorOpenId: string;
  operatorSsoId: string | null;
  digitalEmployee?: DigitalEmployeeGrant | null;
  actionIndex: number;
  eventId: string;
}): Promise<'accepted' | 'cooldown' | 'forbidden' | 'invalid' | 'missing'> {
  const row = await helpCard(input.config.id, input.messageId, input.feishuChatId);
  if (!row || row.card_state !== 'conclusion') return 'missing';
  if (!await authorizedOperator({ ...input, chatType: row.chat_type })) return 'forbidden';
  const action = parseStoredWorktreeActions(row.help_actions_json)[input.actionIndex];
  if (!action || action.type !== 'new_chat') return 'invalid';
  const group = row.chat_type === 'group';
  if (group && !await getGroupWorktreeBinding(input.config.id, input.feishuChatId)) return 'missing';
  const triggerId = await claimWelcomeActionCooldown({ botId: input.config.id, messageId: input.messageId,
    actionIndex: input.actionIndex, operatorOpenId: input.operatorOpenId, eventId: input.eventId });
  if (!triggerId) return 'cooldown';
  const owner = input.operatorOpenId === input.config.ownerOpenId;
  const actionId = await recordIncomingBotMessage({
    botId: input.config.id, ownerSsoId: input.config.ownerSsoId, ownerOpenId: input.config.ownerOpenId,
    feishuMessageId: `card-action:${input.eventId}`, replyToMessageId: input.messageId, feishuParentMessageId: null,
    feishuChatId: input.feishuChatId, feishuCreateTime: Date.now(), senderOpenId: input.operatorOpenId,
    senderKind: 'user', senderExternalId: `user:${input.operatorOpenId}`, senderAppId: null, senderOpenBotId: null,
    digitalEmployee: input.digitalEmployee,
    senderSsoId: owner ? input.config.ownerSsoId : input.operatorSsoId,
    allowGroupMentionsFromOthers: input.config.allowGroupMentionsFromOthers,
    allowCrossTeamGroupMentions: input.config.allowCrossTeamGroupMentions,
    privateTargetConfigured: Boolean(input.config.agentId && input.config.taskId && input.config.provider),
    groupTargetReady: group, chatType: group ? 'group' : 'p2p', messageType: 'text', content: encodeBotMessage(action.value, []),
    mentionedBot: group, routingIntent: 'new_chat',
    cardActionConversationKind: 'new_chat',
    allowCommands: false,
  });
  return actionId ? 'accepted' : 'invalid';
}

export async function runHelpAction(input: {
  config: UserBotRuntimeConfig;
  messageId: string;
  feishuChatId: string;
  operatorOpenId: string;
  operatorSsoId: string | null;
  digitalEmployee?: DigitalEmployeeGrant | null;
  actionIndex: number;
  eventId: string;
  expectedType: 'webhook';
}): Promise<{ result: 'accepted' } | { result: 'cooldown' | 'forbidden' | 'invalid' | 'missing' }> {
  const row = await helpCard(input.config.id, input.messageId, input.feishuChatId);
  if (!row || row.card_state !== 'conclusion') return { result: 'missing' };
  if (!await authorizedOperator({ ...input, chatType: row.chat_type })) return { result: 'forbidden' };
  const action = parseStoredWorktreeActions(row.help_actions_json)[input.actionIndex];
  if (!action || action.type !== input.expectedType) return { result: 'invalid' };
  const triggerId = await claimWelcomeActionCooldown({ botId: input.config.id, messageId: input.messageId,
    actionIndex: input.actionIndex, operatorOpenId: input.operatorOpenId, eventId: input.eventId });
  if (!triggerId) return { result: 'cooldown' };
  const inserted = await executeWeacon(
    `INSERT IGNORE INTO weacon_user_bot_worktree_welcome_invocations
       (event_id, bot_id, message_id, action_index, operator_open_id)
     VALUES (?, ?, ?, ?, ?)`,
    [input.eventId, input.config.id, input.messageId, input.actionIndex, input.operatorOpenId],
  );
  if (inserted.affectedRows !== 1) return { result: 'cooldown' };
  try {
    await invokeNotifyWebhookTarget({ ownerSsoId: input.config.ownerSsoId, targetId: action.value, eventId: input.eventId,
      payload: { event: 'weacon.help.action', eventId: input.eventId, operator: { openId: input.operatorOpenId, ssoId: input.operatorSsoId },
        action: { type: action.type, index: input.actionIndex }, context: { botId: input.config.id, feishuChatId: input.feishuChatId } } });
    await executeWeacon(`UPDATE weacon_user_bot_worktree_welcome_invocations
      SET status = 'succeeded', last_error = NULL WHERE event_id = ?`, [input.eventId]);
    return { result: 'accepted' };
  } catch (error) {
    await executeWeacon(`UPDATE weacon_user_bot_worktree_welcome_invocations
      SET status = 'failed', last_error = ? WHERE event_id = ?`,
    [(error instanceof Error ? error.message : String(error)).slice(0, 1024), input.eventId]);
    throw error;
  }
}
