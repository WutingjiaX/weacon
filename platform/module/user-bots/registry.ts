import 'server-only';

import { executeWeacon, queryWeaconRows, queryOneWeaconRow, withWeaconTransaction } from '../rds';
import { ensureWeaconSchema, groupInitializationSchemaAvailable } from '../rds/schema';
import { getUserBySsoId } from '../auth/users';
import { botAgentBinding, validateBotAgentBinding, lockBotAgentBinding, persistCanonicalBotBinding } from './agent-config-bindings';
import { teamAgentConfigSchemaAvailable } from '../agent-configs/schema';
import { isChatProvider, type ChatProvider } from '../tasks/providers';
import { decryptBotSecret, encryptBotSecret } from './credentials';
import { fetchLarkAppMetadata, resolveLarkOpenIdByEmail, type LarkAppMetadata } from './lark-app';
import { parseStoredWorktreeActions, type WorktreeWelcomeAction } from './worktree-welcome';
import { normalizePlatformButtonStyle, type PlatformButtonStyle } from './platform-button-style';

import { storedTopicAutoReplyConfig, type TopicAutoReplyConfig } from './topic-auto-reply';

import { getEditableBotRow, lockEditableBot, type BotActor } from './config-access';
import { lockBotRepositoryTemplate } from './repository-template-binding';

const METADATA_CONCURRENCY = 5;
export type GroupReplyMode = 'update_card' | 'replace_with_new_card';

export function isGroupReplyMode(value: unknown): value is GroupReplyMode {
  return value === 'update_card' || value === 'replace_with_new_card';
}

export interface UserBotRow {
  id: number;
  scope: 'user' | 'team';
  team_id: number | null;
  devbox_cursor: number;
  owner_sso_id: string;
  app_id: string;
  app_secret_encrypted: string;
  owner_open_id: string | null;
  conversation_enabled: number | boolean;
  agent_id: string | null;
  task_id: string | null;
  provider: string | null;
  worktree_agent_id: string | null;
  worktree_provider: string | null;
  agent_config_id?: number | null;
  worktree_agent_config_id: number | null;
  worktree_team_agent_config_id?: number | null;
  repository_template_id: number | null;
  allow_group_mentions_from_others: number | boolean;
  allow_cross_team_group_mentions: number | boolean;
  group_reply_mode: string;
  group_platform_button_style: string;
  topic_auto_reply_enabled: number | boolean;
  topic_auto_reply_scope: string;
  topic_auto_reply_chat_ids: string | string[] | null;
  system_prompt: string;
  help_text: string;
  help_actions_json: string | WorktreeWelcomeAction[] | null;
  worktree_welcome_text: string | null;
  worktree_welcome_actions_json: string | WorktreeWelcomeAction[] | null;
  config_version: number;
  created_at: string | Date;
  updated_at: string | Date;
}
interface ConnectionRow {
  status: string;
  last_event_at: string | Date | null;
  last_error: string | null;
}
export interface UserBot extends LarkAppMetadata, TopicAutoReplyConfig {
  id: number;
  scope: 'user' | 'team';
  teamId: number | null;
  ownerSsoId: string;
  devboxIds: string[];
  configVersion: number;
  canEditConfig?: boolean;
  appSecretMasked: string;
  metadataError: string | null;
  conversationEnabled: boolean;
  agentId: string | null;
  taskId: string | null;
  provider: ChatProvider | null;
  worktreeAgentId: string | null;
  worktreeProvider: ChatProvider | null;
  agentConfigId?: number | null;
  worktreeAgentConfigId: number | null;
  worktreeTeamAgentConfigId?: number | null;
  repositoryTemplateId: number | null;
  repositoryTemplateName: string | null;
  allowGroupMentionsFromOthers: boolean;
  allowCrossTeamGroupMentions: boolean;
  groupReplyMode: GroupReplyMode;
  groupPlatformButtonStyle: PlatformButtonStyle;
  systemPrompt: string;
  helpText: string;
  helpActions: WorktreeWelcomeAction[];
  worktreeWelcomeText: string;
  worktreeWelcomeActions: WorktreeWelcomeAction[];
  connectionStatus: string;
  connectionError: string | null;
  lastEventAt: string | null;
  createdAt: string;
  updatedAt: string;
}
export interface UserBotRuntimeConfig extends TopicAutoReplyConfig {
  id: number;
  scope: 'user' | 'team';
  teamId: number | null;
  ownerSsoId: string;
  appId: string;
  appSecret: string;
  ownerOpenId: string;
  agentId: string | null;
  taskId: string | null;
  provider: ChatProvider | null;
  worktreeAgentId: string | null;
  worktreeProvider: ChatProvider | null;
  agentConfigId?: number | null;
  worktreeAgentConfigId: number | null;
  worktreeTeamAgentConfigId?: number | null;
  repositoryTemplateId: number | null;
  allowGroupMentionsFromOthers: boolean;
  allowCrossTeamGroupMentions: boolean;
  groupReplyMode: GroupReplyMode;
  systemPrompt: string;
  helpText: string;
  helpActions: WorktreeWelcomeAction[];
  worktreeWelcomeText: string;
  worktreeWelcomeActions: WorktreeWelcomeAction[];
  configVersion: number;
}
interface BotDevboxRow { agent_id: string; position: number }
async function listBotDevboxes(botId: number): Promise<BotDevboxRow[]> {
  return queryWeaconRows<BotDevboxRow>(
    'SELECT agent_id, position FROM weacon_user_bot_devboxes WHERE bot_id = ? ORDER BY position',
    [botId],
  );
}
export interface UserBotNotificationConfig {
  id: number;
  appId: string;
  appSecret: string;
  ownerOpenId: string;
}

export async function getUserBotNotificationConfig(
  ownerSsoId: string,
  appId: string,
): Promise<UserBotNotificationConfig | null> {
  const row = await queryOneWeaconRow<UserBotRow>(
    'SELECT * FROM weacon_user_bots WHERE owner_sso_id = ? AND app_id = ?',
    [ownerSsoId, appId],
  );
  if (!row?.owner_open_id) return null;
  return {
    id: row.id,
    appId: row.app_id,
    appSecret: decryptBotSecret(row.app_secret_encrypted),
    ownerOpenId: row.owner_open_id,
  };
}

/** Resolve a User Bot for an external webhook where no owner identity exists. */
export async function getWebhookUserBotNotificationConfig(
  appId: string,
): Promise<UserBotNotificationConfig | null> {
  const rows = await queryWeaconRows<UserBotRow>(
    'SELECT * FROM weacon_user_bots WHERE app_id = ? LIMIT 2',
    [appId],
  );
  if (rows.length > 1) throw new Error('the requested User Bot app ID is ambiguous');
  const row = rows[0];
  if (!row?.owner_open_id) return null;
  return {
    id: row.id,
    appId: row.app_id,
    appSecret: decryptBotSecret(row.app_secret_encrypted),
    ownerOpenId: row.owner_open_id,
  };
}

function iso(value: string | Date | null): string | null {
  return value == null ? null : new Date(value).toISOString();
}

async function publicBot(row: UserBotRow, metadata: LarkAppMetadata | null, metadataError: string | null): Promise<UserBot> {
  const [connection, repositoryTemplate, devboxes] = await Promise.all([
    queryOneWeaconRow<ConnectionRow>(
      'SELECT status, last_event_at, last_error FROM weacon_user_bot_connections WHERE bot_id = ?',
      [row.id],
    ),
    row.repository_template_id == null
      ? Promise.resolve(null)
      : queryOneWeaconRow<{ name: string }>('SELECT name FROM weacon_requirement_templates WHERE id = ?', [row.repository_template_id]),
    listBotDevboxes(row.id),
  ]);
  return {
    id: row.id,
    scope: row.scope === 'team' ? 'team' : 'user',
    teamId: row.team_id,
    ownerSsoId: row.owner_sso_id,
    configVersion: Number(row.config_version),
    devboxIds: devboxes.map((item) => item.agent_id),
    appId: row.app_id,
    name: metadata?.name || row.app_id,
    avatarUrl: metadata?.avatarUrl ?? null,
    description: metadata?.description || '',
    appSecretMasked: '********',
    metadataError,
    conversationEnabled: Boolean(row.conversation_enabled),
    agentId: row.agent_id,
    taskId: row.task_id,
    provider: isChatProvider(row.provider) ? row.provider : null,
    worktreeAgentId: row.worktree_agent_id,
    worktreeProvider: isChatProvider(row.worktree_provider) ? row.worktree_provider : null,
    agentConfigId: row.agent_config_id,
    worktreeAgentConfigId: row.worktree_agent_config_id,
    worktreeTeamAgentConfigId: row.worktree_team_agent_config_id ?? null,
    repositoryTemplateId: row.repository_template_id,
    repositoryTemplateName: repositoryTemplate?.name ?? null,
    allowGroupMentionsFromOthers: Boolean(row.allow_group_mentions_from_others),
    allowCrossTeamGroupMentions: Boolean(row.allow_cross_team_group_mentions),
    ...storedTopicAutoReplyConfig(row),
    groupReplyMode: isGroupReplyMode(row.group_reply_mode) ? row.group_reply_mode : 'update_card',
    groupPlatformButtonStyle: normalizePlatformButtonStyle(row.group_platform_button_style),
    systemPrompt: row.system_prompt || '',
    helpText: row.help_text || '',
    helpActions: parseStoredWorktreeActions(row.help_actions_json),
    worktreeWelcomeText: row.worktree_welcome_text || '',
    worktreeWelcomeActions: parseStoredWorktreeActions(row.worktree_welcome_actions_json),
    connectionStatus: connection?.status ?? 'disconnected',
    connectionError: connection?.last_error ?? null,
    lastEventAt: iso(connection?.last_event_at ?? null),
    createdAt: iso(row.created_at)!,
    updatedAt: iso(row.updated_at)!,
  };
}

export async function updateUserBotConfig(input: {
  ownerSsoId: string;
  botId: number;
  expectedConfigVersion: number;
  privateChat?: {
    enabled: boolean;
    agentId: string | null;
    taskId: string | null;
    provider: ChatProvider | null;
    systemPrompt: string;
    validateTarget: boolean;
  };
  groupChat?: {
    agentId: string | null;
    provider: ChatProvider | null;
    repositoryTemplateId: number | null;
    userAgentConfigId: number | null;
    teamAgentConfigId?: number | null;
    allowGroupMentionsFromOthers: boolean;
    allowCrossTeamGroupMentions: boolean;
    groupReplyMode: GroupReplyMode;
    systemPrompt: string;
  };
}): Promise<UserBot> {
  const current = await getUserBotRow(input.ownerSsoId, input.botId);
  if (!current) throw new Error('机器人不存在');
  let teamActor: BotActor | undefined;
  if (current.scope === 'team') {
    const owner = await getUserBySsoId(input.ownerSsoId);
    teamActor = { ssoId: input.ownerSsoId, email: owner?.email ?? '', username: owner?.username ?? '' };
    await getEditableBotRow(teamActor, input.botId);
  }
  const privateChat = input.privateChat;
  const groupChat = input.groupChat;
  let ownerOpenId = current.owner_open_id;
  if (privateChat) {
    const targetValues = [privateChat.agentId, privateChat.taskId, privateChat.provider];
    const configuredValues = targetValues.filter((value) => value != null).length;
    if (privateChat.validateTarget && configuredValues !== 0 && configuredValues !== targetValues.length) throw new Error('DevBox、Task 和 AI Agent 需要同时配置或同时留空');
    if (privateChat.provider && !isChatProvider(privateChat.provider)) throw new Error('无效的 AI Agent');
    if (privateChat.validateTarget && configuredValues === targetValues.length) {
      const [agent, task] = await Promise.all([
        current.scope === 'team'
          ? queryOneWeaconRow<{ agent_id: string }>(`SELECT agent.agent_id FROM weacon_agents agent JOIN weacon_devbox_team_shares share ON share.agent_id = agent.agent_id AND share.team_id = ? WHERE agent.agent_id = ?`, [current.team_id, privateChat.agentId])
          : queryOneWeaconRow<{ agent_id: string }>('SELECT agent_id FROM weacon_agents WHERE agent_id = ? AND owner_sso_id = ?', [privateChat.agentId, input.ownerSsoId]),
        queryOneWeaconRow<{ agent_id: string; status: string; archived_at: string | Date | null }>(
          current.scope === 'team' ? 'SELECT agent_id, status, archived_at FROM weacon_tasks WHERE task_id = ?' : 'SELECT agent_id, status, archived_at FROM weacon_tasks WHERE task_id = ? AND owner_sso_id = ?',
          current.scope === 'team' ? [privateChat.taskId] : [privateChat.taskId, input.ownerSsoId],
        ),
      ]);
      if (!agent) throw new Error(current.scope === 'team' ? '所选 DevBox 未共享给当前团队' : '所选 DevBox 不属于当前用户');
      if (!task || task.agent_id !== privateChat.agentId || task.status !== 'ready' || task.archived_at) throw new Error('所选 Task 不属于该 DevBox或当前不可运行');
    }
    if (privateChat.enabled) {
      if (configuredValues !== targetValues.length) throw new Error('启用私聊时需完整配置 DevBox、Task 和 AI Agent');
      const owner = await getUserBySsoId(input.ownerSsoId);
      if (!owner?.email) throw new Error('当前用户没有可用于确认飞书身份的邮箱');
      ownerOpenId = await resolveLarkOpenIdByEmail(current.app_id, decryptBotSecret(current.app_secret_encrypted), owner.email);
    }
  }
  if (groupChat) {
    if (!isGroupReplyMode(groupChat.groupReplyMode)) throw new Error('回复消息方式无效');
    if ((groupChat.agentId == null) !== (groupChat.provider == null)) throw new Error('DevBox 和 AI Agent 需要同时配置或同时留空');
    if (groupChat.agentId) {
      const agent = current.scope === 'team'
        ? await queryOneWeaconRow<{ agent_id: string }>(`SELECT agent.agent_id FROM weacon_agents agent JOIN weacon_devbox_team_shares share ON share.agent_id = agent.agent_id AND share.team_id = ? WHERE agent.agent_id = ?`, [current.team_id, groupChat.agentId])
        : await queryOneWeaconRow<{ agent_id: string }>('SELECT agent_id FROM weacon_agents WHERE agent_id = ? AND owner_sso_id = ?', [groupChat.agentId, input.ownerSsoId]);
      if (!agent) throw new Error(current.scope === 'team' ? '所选 DevBox 未共享给当前团队' : '所选 DevBox 不属于当前用户');
    }
  }
  const nextPrivate = privateChat ?? {
    enabled: Boolean(current.conversation_enabled), agentId: current.agent_id, taskId: current.task_id,
    provider: isChatProvider(current.provider) ? current.provider : null, systemPrompt: current.system_prompt,
  };
  const nextGroup = groupChat ?? {
    agentId: current.worktree_agent_id, provider: isChatProvider(current.worktree_provider) ? current.worktree_provider : null,
    repositoryTemplateId: current.repository_template_id, userAgentConfigId: current.worktree_agent_config_id,
    teamAgentConfigId: current.worktree_team_agent_config_id ?? null,
    allowGroupMentionsFromOthers: Boolean(current.allow_group_mentions_from_others),
    allowCrossTeamGroupMentions: Boolean(current.allow_cross_team_group_mentions),
    groupReplyMode: isGroupReplyMode(current.group_reply_mode) ? current.group_reply_mode : 'update_card',
  };
  const actor = teamActor ?? { ssoId: input.ownerSsoId, email: '', username: '' };
  const binding = botAgentBinding(current, nextGroup);
  const keepGroupBinding = !groupChat && current.scope === 'user' && binding.teamAgentConfigId != null;
  const agentTeamId = keepGroupBinding ? null : await validateBotAgentBinding(actor, current, binding);
  const hasTeamSchema = await teamAgentConfigSchemaAvailable();
  const hasGroupAgent = binding.userAgentConfigId != null || binding.teamAgentConfigId != null;
  const systemPrompt = groupChat && !hasGroupAgent ? groupChat.systemPrompt : nextPrivate.systemPrompt;
  await withWeaconTransaction(async (transaction) => {
    if (!keepGroupBinding) await lockBotAgentBinding(transaction, actor, current, binding, agentTeamId);
    const locked = teamActor
      ? await lockEditableBot(transaction, teamActor, current, input.expectedConfigVersion)
      : await transaction.queryOne<UserBotRow>('SELECT * FROM weacon_user_bots WHERE id = ? AND owner_sso_id = ? FOR UPDATE', [input.botId, input.ownerSsoId]);
    if (!locked) throw new Error('机器人不存在');
    if (Number(locked.config_version) !== input.expectedConfigVersion) throw new Error('机器人配置已被其他操作更新，请重试');
    if (nextGroup.repositoryTemplateId != null && nextGroup.repositoryTemplateId !== locked.repository_template_id) {
      await lockBotRepositoryTemplate(transaction, nextGroup.repositoryTemplateId, locked.scope === 'team' ? locked.team_id : undefined);
    }
    const targetChanged = locked.agent_id !== nextPrivate.agentId || locked.task_id !== nextPrivate.taskId || locked.provider !== nextPrivate.provider;
    await transaction.execute(
      `UPDATE weacon_user_bots SET owner_open_id = ?, conversation_enabled = ?, agent_id = ?, task_id = ?, provider = ?,
         worktree_agent_id = ?, worktree_provider = ?, worktree_agent_config_id = ?, ${hasTeamSchema ? 'worktree_team_agent_config_id = ?,' : ''} repository_template_id = ?,
         allow_group_mentions_from_others = ?, allow_cross_team_group_mentions = ?, group_reply_mode = ?, system_prompt = ?, config_version = config_version + 1
       WHERE id = ? AND owner_sso_id = ?`,
      [ownerOpenId, nextPrivate.enabled ? 1 : 0, nextPrivate.agentId, nextPrivate.taskId, nextPrivate.provider,
        nextGroup.agentId, nextGroup.provider, binding.userAgentConfigId, ...(hasTeamSchema ? [binding.teamAgentConfigId] : []), nextGroup.repositoryTemplateId,
        nextGroup.allowGroupMentionsFromOthers ? 1 : 0,
        nextGroup.allowGroupMentionsFromOthers && nextGroup.allowCrossTeamGroupMentions ? 1 : 0,
        nextGroup.groupReplyMode, systemPrompt, input.botId, input.ownerSsoId],
    );
    if (!keepGroupBinding) await persistCanonicalBotBinding(transaction, input.botId, binding);
    if (targetChanged) await transaction.execute('UPDATE weacon_user_bot_conversations SET current_chat_id = NULL, generation = generation + 1 WHERE bot_id = ?', [input.botId]);
  });
  const updated = await getUserBotRow(input.ownerSsoId, input.botId);
  if (!updated) throw new Error('机器人配置保存后读取失败');
  return enrich(updated);
}

export async function enrich(row: UserBotRow): Promise<UserBot> {
  try {
    const metadata = await fetchLarkAppMetadata(row.app_id, decryptBotSecret(row.app_secret_encrypted));
    return publicBot(row, metadata, null);
  } catch (error) {
    return publicBot(row, null, error instanceof Error ? error.message : String(error));
  }
}

async function mapWithConcurrency<T, R>(items: T[], concurrency: number, mapper: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let nextIndex = 0;
  async function worker() {
    while (nextIndex < items.length) {
      const index = nextIndex++;
      results[index] = await mapper(items[index]);
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, () => worker()));
  return results;
}

export async function listUserBots(ownerSsoId: string): Promise<UserBot[]> {
  await ensureWeaconSchema();
  const rows = await queryWeaconRows<UserBotRow>(
    `SELECT * FROM weacon_user_bots WHERE owner_sso_id = ? AND scope = 'user' ORDER BY updated_at DESC, id DESC`,
    [ownerSsoId],
  );
  return mapWithConcurrency(rows, METADATA_CONCURRENCY, enrich);
}

export async function getUserBotRow(ownerSsoId: string, botId: number): Promise<UserBotRow | null> {
  return queryOneWeaconRow<UserBotRow>('SELECT * FROM weacon_user_bots WHERE id = ? AND owner_sso_id = ?', [botId, ownerSsoId]);
}

export async function listEnabledBotRuntimeConfigs(): Promise<UserBotRuntimeConfig[]> {
  const rows = await queryWeaconRows<UserBotRow>(
    `SELECT * FROM weacon_user_bots
      WHERE conversation_enabled = 1 AND owner_open_id IS NOT NULL`,
  );
  const configs: UserBotRuntimeConfig[] = [];
  for (const row of rows) {
    try {
      configs.push({
        id: row.id,
        scope: row.scope === 'team' ? 'team' : 'user',
        teamId: row.team_id,
        ownerSsoId: row.owner_sso_id,
        appId: row.app_id,
        appSecret: decryptBotSecret(row.app_secret_encrypted),
        ownerOpenId: row.owner_open_id!,
        agentId: row.agent_id,
        taskId: row.task_id,
        provider: isChatProvider(row.provider) ? row.provider : null,
        worktreeAgentId: row.worktree_agent_id,
        worktreeProvider: isChatProvider(row.worktree_provider) ? row.worktree_provider : null,
        agentConfigId: row.agent_config_id,
        worktreeAgentConfigId: row.worktree_agent_config_id,
        worktreeTeamAgentConfigId: row.worktree_team_agent_config_id ?? null,
        repositoryTemplateId: row.repository_template_id,
        allowGroupMentionsFromOthers: Boolean(row.allow_group_mentions_from_others),
        allowCrossTeamGroupMentions: Boolean(row.allow_cross_team_group_mentions),
        ...storedTopicAutoReplyConfig(row),
        groupReplyMode: isGroupReplyMode(row.group_reply_mode) ? row.group_reply_mode : 'update_card',
        systemPrompt: row.system_prompt || '',
        helpText: row.help_text || '',
        helpActions: parseStoredWorktreeActions(row.help_actions_json),
        worktreeWelcomeText: row.worktree_welcome_text || '',
        worktreeWelcomeActions: parseStoredWorktreeActions(row.worktree_welcome_actions_json),
        configVersion: Number(row.config_version),
      });
    } catch (error) {
      await executeWeacon(
        `INSERT INTO weacon_user_bot_connections (bot_id, config_version, status, last_error)
         VALUES (?, ?, 'configuration_error', ?)
         ON DUPLICATE KEY UPDATE config_version = VALUES(config_version),
           status = 'configuration_error', last_error = VALUES(last_error), holder_id = NULL, lease_expires_at = NULL`,
        [row.id, row.config_version, error instanceof Error ? error.message.slice(0, 1024) : '机器人凭证无法解密'],
      );
    }
  }
  return configs;
}

export async function createUserBot(ownerSsoId: string, appId: string, appSecret: string): Promise<UserBot> {
  await ensureWeaconSchema();
  const owner = await getUserBySsoId(ownerSsoId);
  if (!owner?.email) throw new Error('当前用户没有可用于确认飞书身份的邮箱');
  const [metadata, ownerOpenId] = await Promise.all([
    fetchLarkAppMetadata(appId, appSecret),
    resolveLarkOpenIdByEmail(appId, appSecret, owner.email),
  ]);
  const existing = await queryOneWeaconRow<UserBotRow>('SELECT * FROM weacon_user_bots WHERE app_id = ?', [appId]);
  if (existing && (existing.scope !== 'user' || existing.owner_sso_id !== ownerSsoId)) {
    throw new Error('该飞书应用已绑定到其他机器人');
  }
  if (existing) {
    await executeWeacon(
      `UPDATE weacon_user_bots SET app_secret_encrypted = ?, owner_open_id = ?, conversation_enabled = 1,
         config_version = config_version + 1, updated_at = CURRENT_TIMESTAMP(3) WHERE id = ?`,
      [encryptBotSecret(appSecret), ownerOpenId, existing.id],
    );
  } else {
    await executeWeacon(
      `INSERT INTO weacon_user_bots (owner_sso_id, app_id, app_secret_encrypted, owner_open_id, conversation_enabled)
       VALUES (?, ?, ?, ?, 1)`,
      [ownerSsoId, appId, encryptBotSecret(appSecret), ownerOpenId],
    );
  }
  const row = await queryOneWeaconRow<UserBotRow>(
    'SELECT * FROM weacon_user_bots WHERE owner_sso_id = ? AND app_id = ?', [ownerSsoId, appId],
  );
  if (!row) throw new Error('机器人保存后读取失败');
  await executeWeacon(
    `INSERT INTO weacon_user_bot_connections (bot_id, config_version, status)
     VALUES (?, ?, 'connecting')
     ON DUPLICATE KEY UPDATE holder_id = NULL, config_version = VALUES(config_version),
       status = 'connecting', last_error = NULL, retry_at = NULL, lease_expires_at = NULL`,
    [row.id, row.config_version],
  );
  return publicBot(row, metadata, null);
}

export async function deleteUserBot(ownerSsoId: string, botId: number): Promise<void> {
  const hasInitializations = await groupInitializationSchemaAvailable();
  await withWeaconTransaction(async (transaction) => {
    const bot = await transaction.queryOne<{ id: number }>(
      'SELECT id FROM weacon_user_bots WHERE id = ? AND owner_sso_id = ? FOR UPDATE',
      [botId, ownerSsoId],
    );
    if (!bot) throw new Error('机器人不存在');
    await transaction.execute('DELETE FROM weacon_notify_form_interactions WHERE bot_id = ?', [botId]);
    await transaction.execute('DELETE FROM weacon_user_bot_worktree_welcome_invocations WHERE bot_id = ?', [botId]);
    await transaction.execute('DELETE FROM weacon_user_bot_worktree_welcome_cooldowns WHERE bot_id = ?', [botId]);
    await transaction.execute('DELETE FROM weacon_user_bot_group_worktrees WHERE bot_id = ?', [botId]);
    if (hasInitializations) await transaction.execute('DELETE FROM weacon_user_bot_group_initializations WHERE bot_id = ?', [botId]);
    await transaction.execute('DELETE FROM weacon_user_bot_outbox WHERE bot_id = ?', [botId]);
    await transaction.execute('DELETE FROM weacon_user_bot_topic_inbox WHERE bot_id = ?', [botId]);
    await transaction.execute('DELETE FROM weacon_user_bot_messages WHERE bot_id = ?', [botId]);
    await transaction.execute('DELETE FROM weacon_user_bot_conversations WHERE bot_id = ?', [botId]);
    await transaction.execute('DELETE FROM weacon_user_bot_connections WHERE bot_id = ?', [botId]);
    await transaction.execute('DELETE FROM weacon_user_bot_devboxes WHERE bot_id = ?', [botId]);
    await transaction.execute('DELETE FROM weacon_user_bots WHERE id = ?', [botId]);
  });
}

export async function prepareUserBotDeletion(ownerSsoId: string, botId: number): Promise<void> {
  await withWeaconTransaction(async (transaction) => {
    const result = await transaction.execute(
      `UPDATE weacon_user_bots SET conversation_enabled = 0, config_version = config_version + 1
        WHERE id = ? AND owner_sso_id = ?`,
      [botId, ownerSsoId],
    );
    if (result.affectedRows === 0) throw new Error('机器人不存在');
    await transaction.execute(
      `UPDATE weacon_chat_message_queue queued
        JOIN weacon_user_bot_messages message ON message.action_id = queued.action_id
        SET queued.status = 'cancelled', queued.lease_expires_at = NULL,
            queued.last_error = '机器人已删除'
        WHERE message.bot_id = ? AND queued.status IN ('queued','dispatch_unknown')`,
      [botId],
    );
  });
}

export async function waitForUserBotWorkersIdle(botId: number, timeoutMs = 15_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (true) {
    const row = await queryOneWeaconRow<{ busy: number }>(
      `SELECT (
        EXISTS(SELECT 1 FROM weacon_user_bot_messages
          WHERE bot_id = ? AND status IN ('processing','dispatching','provisioning')
            AND lease_expires_at > CURRENT_TIMESTAMP(3))
        OR EXISTS(SELECT 1 FROM weacon_user_bot_outbox
          WHERE bot_id = ? AND status = 'sending' AND lease_expires_at > CURRENT_TIMESTAMP(3))
        OR EXISTS(SELECT 1 FROM weacon_chat_message_queue queued
          JOIN weacon_user_bot_messages message ON message.action_id = queued.action_id
          WHERE message.bot_id = ? AND queued.status IN ('dispatching','checking_unknown'))
        OR EXISTS(SELECT 1 FROM weacon_notify_form_interactions
          WHERE bot_id = ? AND (status IN ('dispatching','checking_unknown') OR card_update_status = 'updating'))
        OR EXISTS(SELECT 1 FROM weacon_notify_webhook_invocations invocation
          JOIN weacon_notify_form_interactions interaction ON interaction.interaction_id = invocation.interaction_id
          WHERE interaction.bot_id = ? AND invocation.status IN ('delivering','updating_card','url_delivering','url_updating_card'))
      ) AS busy`,
      [botId, botId, botId, botId, botId],
    );
    if (!Boolean(row?.busy)) return true;
    if (Date.now() >= deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

export async function isUserBotConversationEnabled(botId: number): Promise<boolean> {
  const row = await queryOneWeaconRow<{ id: number }>(
    'SELECT id FROM weacon_user_bots WHERE id = ? AND conversation_enabled = 1',
    [botId],
  );
  return Boolean(row);
}
