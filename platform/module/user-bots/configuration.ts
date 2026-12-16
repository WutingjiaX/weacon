import 'server-only';

import { queryWeaconRows, queryOneWeaconRow, withWeaconTransaction } from '../rds';
import { ensureUserBotPlatformButtonStyleSchema, ensureUserBotTopicSchema } from '../rds/schema';
import { getUserBySsoId } from '../auth/users';
import { botAgentBinding, validateBotAgentBinding, lockBotAgentBinding, persistCanonicalBotBinding } from './agent-config-bindings';
import { teamAgentConfigSchemaAvailable } from '../agent-configs/schema';
import { isChatProvider, type ChatProvider } from '../tasks/providers';
import { decryptBotSecret } from './credentials';
import { resolveLarkOpenIdByEmail } from './lark-app';
import { parseStoredWorktreeActions, type WorktreeWelcomeAction } from './worktree-welcome';
import { isPlatformButtonStyle, type PlatformButtonStyle } from './platform-button-style';
import type { TopicAutoReplyConfig } from './topic-auto-reply';
import { enrich, getUserBotRow, isGroupReplyMode, type GroupReplyMode, type UserBot } from './registry';
import { getEditableBotRow, lockEditableBot, type BotActor, BotConfigError } from './config-access';
import { validateTeamBotDevboxes, replaceTeamBotDevboxes } from './team-devboxes';
import { lockBotRepositoryTemplate } from './repository-template-binding';

export async function updateUserBotWorktreeConfig(input: {
  actor: BotActor;
  expectedConfigVersion?: number;
  botId: number;
  agentId: string | null;
  agentIds?: string[];
  provider: ChatProvider | null;
  repositoryTemplateId: number | null;
  userAgentConfigId: number | null;
  teamAgentConfigId?: number | null;
  allowGroupMentionsFromOthers: boolean;
  allowCrossTeamGroupMentions: boolean;
  groupReplyMode: GroupReplyMode;
  /** @deprecated Accepted for old clients; the effective style is always text. */
  groupPlatformButtonStyle?: PlatformButtonStyle;
  topicAutoReply?: TopicAutoReplyConfig;
  systemPrompt: string;
  worktreeWelcomeText?: string;
  worktreeWelcomeActions?: WorktreeWelcomeAction[];
}): Promise<UserBot> {
  const row = await getEditableBotRow(input.actor, input.botId);
  const ownerSsoId = row.owner_sso_id;
  if (!isGroupReplyMode(input.groupReplyMode)) throw new Error('回复消息方式无效');
  if (input.groupPlatformButtonStyle !== undefined && !isPlatformButtonStyle(input.groupPlatformButtonStyle)) {
    throw new Error('进入平台按钮样式无效');
  }
  if ((input.agentId == null) !== (input.provider == null)) throw new Error('DevBox 和 AI Agent 需要同时配置或同时留空');
  if (input.agentId) {
    const agent = await queryOneWeaconRow<{ agent_id: string }>(
      row.scope === 'team'
        ? `SELECT agent.agent_id FROM weacon_agents agent JOIN weacon_devbox_team_shares share
            ON share.agent_id = agent.agent_id AND share.team_id = ? WHERE agent.agent_id = ?`
        : 'SELECT agent_id FROM weacon_agents WHERE agent_id = ? AND owner_sso_id = ?',
      row.scope === 'team' ? [row.team_id, input.agentId] : [input.agentId, ownerSsoId],
    );
    if (!agent) throw new Error(row.scope === 'team' ? '所选 DevBox 未共享给当前团队' : '所选 DevBox 不属于当前用户');
  }
  if (input.provider && !isChatProvider(input.provider)) throw new Error('无效的 AI Agent');
  const binding = botAgentBinding(row, input);
  const agentTeamId = await validateBotAgentBinding(input.actor, row, binding);
  const hasTeamSchema = await teamAgentConfigSchemaAvailable();
  const agentIds = input.agentIds === undefined ? undefined
    : await validateTeamBotDevboxes(row, input.agentIds);
  if (agentIds && input.agentId !== agentIds[0]) throw new BotConfigError(400, '群聊 DevBox 必须与共享池首项一致');
  const worktreeWelcomeText = input.worktreeWelcomeText ?? row.worktree_welcome_text ?? '';
  const worktreeWelcomeActions = input.worktreeWelcomeActions
    ?? parseStoredWorktreeActions(row.worktree_welcome_actions_json);
  await ensureUserBotPlatformButtonStyleSchema();
  await ensureUserBotTopicSchema();
  await withWeaconTransaction(async (transaction) => {
    await lockBotAgentBinding(transaction, input.actor, row, binding, agentTeamId);
    const current = await lockEditableBot(transaction, input.actor, row, input.expectedConfigVersion);
    const hasGroupAgent = binding.userAgentConfigId != null || binding.teamAgentConfigId != null;
    const systemPrompt = hasGroupAgent ? current.system_prompt : input.systemPrompt;
    if (input.repositoryTemplateId != null) {
      await lockBotRepositoryTemplate(transaction, input.repositoryTemplateId, row.scope === 'team' ? row.team_id : undefined);
    }
    if (agentIds) await replaceTeamBotDevboxes(transaction, row.id, agentIds);
    await transaction.execute(
    `UPDATE weacon_user_bots
       SET worktree_agent_id = ?, worktree_provider = ?, worktree_agent_config_id = ?, ${hasTeamSchema ? 'worktree_team_agent_config_id = ?,' : ''} repository_template_id = ?,
           allow_group_mentions_from_others = ?, allow_cross_team_group_mentions = ?, group_reply_mode = ?,
           group_platform_button_style = ?,
           topic_auto_reply_enabled = COALESCE(?, topic_auto_reply_enabled),
           topic_auto_reply_scope = COALESCE(?, topic_auto_reply_scope),
           topic_auto_reply_chat_ids = COALESCE(?, topic_auto_reply_chat_ids),
           system_prompt = ?, worktree_welcome_text = ?, worktree_welcome_actions_json = ?, config_version = config_version + 1
     WHERE id = ? AND owner_sso_id = ?`,
    [input.agentId, input.provider, binding.userAgentConfigId, ...(hasTeamSchema ? [binding.teamAgentConfigId] : []), input.repositoryTemplateId, input.allowGroupMentionsFromOthers ? 1 : 0,
      input.allowGroupMentionsFromOthers && input.allowCrossTeamGroupMentions ? 1 : 0, input.groupReplyMode,
      'text',
      input.topicAutoReply ? Number(input.topicAutoReply.topicAutoReplyEnabled) : null,
      input.topicAutoReply?.topicAutoReplyScope ?? null,
      input.topicAutoReply ? JSON.stringify(input.topicAutoReply.topicAutoReplyChatIds) : null,
      systemPrompt, worktreeWelcomeText || null, worktreeWelcomeActions.length ? JSON.stringify(worktreeWelcomeActions) : null,
      input.botId, ownerSsoId],
    );
    await persistCanonicalBotBinding(transaction, input.botId, binding);
  });
  const updated = await getUserBotRow(ownerSsoId, input.botId);
  if (!updated) throw new Error('机器人配置保存后读取失败');
  return { ...await enrich(updated), canEditConfig: true };
}

export async function updateUserBotHelpText(
  actor: BotActor,
  botId: number,
  helpText: string,
  helpActions?: WorktreeWelcomeAction[],
  expectedConfigVersion?: number,
): Promise<UserBot> {
  const current = await getEditableBotRow(actor, botId);
  const ownerSsoId = current.owner_sso_id;
  const actions = helpActions ?? parseStoredWorktreeActions(current.help_actions_json);
  await withWeaconTransaction(async (transaction) => {
    await lockEditableBot(transaction, actor, current, expectedConfigVersion);
    await transaction.execute(
    `UPDATE weacon_user_bots SET help_text = ?, help_actions_json = ?, config_version = config_version + 1
      WHERE id = ? AND owner_sso_id = ?`,
    [helpText, actions.length ? JSON.stringify(actions) : null, botId, ownerSsoId],
  );
  });
  const updated = await getUserBotRow(ownerSsoId, botId);
  if (!updated) throw new Error('机器人帮助文案保存后读取失败');
  return { ...await enrich(updated), canEditConfig: true };
}

export async function reconnectUserBot(actor: BotActor, botId: number, expectedConfigVersion?: number): Promise<UserBot> {
  const row = await getEditableBotRow(actor, botId);
  const ownerSsoId = row.owner_sso_id;
  let ownerOpenId = row.owner_open_id;
  if (!ownerOpenId) {
    const owner = await getUserBySsoId(ownerSsoId);
    if (!owner?.email) throw new Error('当前用户没有可用于确认飞书身份的邮箱');
    ownerOpenId = await resolveLarkOpenIdByEmail(row.app_id, decryptBotSecret(row.app_secret_encrypted), owner.email);
  }
  await withWeaconTransaction(async (transaction) => {
    await lockEditableBot(transaction, actor, row, expectedConfigVersion);
    await transaction.execute(
      `UPDATE weacon_user_bots SET owner_open_id = ?, conversation_enabled = 1,
         config_version = config_version + 1 WHERE id = ? AND owner_sso_id = ?`,
      [ownerOpenId, botId, ownerSsoId],
    );
    await transaction.execute(
      `INSERT INTO weacon_user_bot_connections (bot_id, config_version, status)
       VALUES (?, 0, 'connecting')
       ON DUPLICATE KEY UPDATE holder_id = NULL, status = 'connecting', last_error = NULL,
         retry_at = NULL, lease_expires_at = NULL`,
      [botId],
    );
  });
  const updated = await getUserBotRow(ownerSsoId, botId);
  if (!updated) throw new Error('机器人重连配置保存后读取失败');
  return { ...await enrich(updated), canEditConfig: true };
}

export async function disableUserBot(actor: BotActor, botId: number, systemPrompt: string, expectedConfigVersion?: number): Promise<UserBot> {
  const row = await getEditableBotRow(actor, botId);
  await withWeaconTransaction(async (transaction) => {
    await lockEditableBot(transaction, actor, row, expectedConfigVersion);
    await transaction.execute(
      `UPDATE weacon_user_bots SET conversation_enabled = 0, system_prompt = ?, config_version = config_version + 1
        WHERE id = ? AND owner_sso_id = ?`,
      [systemPrompt, botId, row.owner_sso_id],
    );
  });
  const updated = await getUserBotRow(row.owner_sso_id, botId);
  if (!updated) throw new Error('机器人配置保存后读取失败');
  return { ...await enrich(updated), canEditConfig: true };
}

export async function updateUserBotTarget(input: {
  actor: BotActor;
  expectedConfigVersion?: number;
  botId: number;
  enabled: boolean;
  agentId: string;
  taskId: string;
  provider: ChatProvider;
  systemPrompt: string;
}): Promise<UserBot> {
  const row = await getEditableBotRow(input.actor, input.botId);
  const ownerSsoId = row.owner_sso_id;
  const owner = await getUserBySsoId(ownerSsoId);
  if (!owner?.email) throw new Error('机器人 Owner 没有可用于确认飞书身份的邮箱');
  const [agent] = await queryWeaconRows<{ default_ai_agent_provider: string | null }>(
    row.scope === 'team'
      ? `SELECT agent.default_ai_agent_provider FROM weacon_agents agent
          JOIN weacon_devbox_team_shares share ON share.agent_id = agent.agent_id AND share.team_id = ?
         WHERE agent.agent_id = ?`
      : 'SELECT default_ai_agent_provider FROM weacon_agents WHERE agent_id = ? AND owner_sso_id = ?',
    row.scope === 'team' ? [row.team_id, input.agentId] : [input.agentId, ownerSsoId],
  );
  const [task] = await queryWeaconRows<{ status: string; archived_at: string | Date | null; agent_id: string }>(
    row.scope === 'team'
      ? 'SELECT status, archived_at, agent_id FROM weacon_tasks WHERE task_id = ?'
      : 'SELECT status, archived_at, agent_id FROM weacon_tasks WHERE task_id = ? AND owner_sso_id = ?',
    row.scope === 'team' ? [input.taskId] : [input.taskId, ownerSsoId],
  );
  if (!agent) throw new Error(row.scope === 'team' ? '所选 DevBox 未共享给当前团队' : '所选 DevBox 不属于当前用户');
  if (!task || task.agent_id !== input.agentId || task.status !== 'ready' || task.archived_at) {
    throw new Error('所选 Task 不属于该 DevBox或当前不可运行');
  }
  if (!isChatProvider(input.provider)) throw new Error('无效的 AI Agent');
  const appSecret = decryptBotSecret(row.app_secret_encrypted);
  const ownerOpenId = await resolveLarkOpenIdByEmail(row.app_id, appSecret, owner.email);
  await withWeaconTransaction(async (transaction) => {
    const current = await lockEditableBot(transaction, input.actor, row, input.expectedConfigVersion);
    const targetChanged = current.agent_id !== input.agentId || current.task_id !== input.taskId || current.provider !== input.provider;
    await transaction.execute(
      `UPDATE weacon_user_bots SET owner_open_id = ?, conversation_enabled = ?, agent_id = ?, task_id = ?, provider = ?, system_prompt = ?,
         config_version = config_version + 1 WHERE id = ? AND owner_sso_id = ?`,
      [ownerOpenId, input.enabled ? 1 : 0, input.agentId, input.taskId, input.provider, input.systemPrompt, input.botId, ownerSsoId],
    );
    if (targetChanged) {
      await transaction.execute(
        'UPDATE weacon_user_bot_conversations SET current_chat_id = NULL, generation = generation + 1 WHERE bot_id = ?',
        [input.botId],
      );
    }
  });
  const updated = await getUserBotRow(ownerSsoId, input.botId);
  if (!updated) throw new Error('机器人配置保存后读取失败');
  return { ...await enrich(updated), canEditConfig: true };
}
