import 'server-only';

import { randomUUID } from 'node:crypto';
import { getUserBySsoId } from '../auth/users';
import { getMeegoWorkItem, parseMeegoLink, resolveMeegoUser, type MeegoLink, type MeegoWorkItem } from '../meego';
import { findMeegoLinkInText } from '../meego/link';
import { resolveGroupTemplate } from './group-template-options';
import { enqueueGroupInitialization, type GroupInitialization } from './group-initialization-store';
import { encryptBotSecret } from '../user-bots/credentials';
import { executeWeacon, queryOneWeaconRow, withWeaconTransaction, type WeaconTransaction } from '../rds';
import { materializeTeamRepositoryConfigs } from '../team-repositories';
import type { TaskRepoSpec } from '../tasks/registry';
import type { UserBotRuntimeConfig } from '../user-bots/registry';
import { hasBotAgentConfig, resolveBotAgentConfig } from '../user-bots/agent-config-bindings';
import { insertGroupWorktreeSetupCard } from './worktree-setup-card';
import { groupEnvironmentSchemaAvailable } from '../rds/schema';
import type { ChatProvider } from '../tasks/providers';
import { assertGroupDevboxAccess } from './group-initialization-environment';
import { getBotChatById } from './bot-chat';
import { decideBotReplyRouting } from './reply-routing.mjs';
import { resolveReferencedBotTurn } from './store';

export interface GroupWorktreeBinding {
  bot_id: number;
  owner_sso_id: string;
  feishu_chat_id: string;
  feishu_chat_name: string;
  team_id: number;
  requirement_id: number;
  agent_id: string | null;
  assignment_position: number | null;
  worktree_provider?: ChatProvider | null;
  task_id: string;
}

export type GroupTurnReadiness =
  | { ready: true }
  | { ready: false; recoverable: boolean; error: string };

async function canResumeGroupBotTurn(
  config: UserBotRuntimeConfig, binding: GroupWorktreeBinding, provider: ChatProvider, quotedMessageId: string,
): Promise<boolean> {
  const referencedTurn = await resolveReferencedBotTurn({ botId: config.id, chatId: binding.feishu_chat_id, sentMessageId: quotedMessageId });
  if (!referencedTurn || referencedTurn.taskId !== binding.task_id || referencedTurn.provider !== provider) return false;
  const referencedChat = await getBotChatById(referencedTurn.chatId);
  return decideBotReplyRouting({
    collaborationActor: null, referencedTurn, referencedChat, ownerSsoId: config.ownerSsoId, taskId: binding.task_id, provider,
  }).resumeReferencedChat;
}

export async function getGroupTurnReadiness(
  config: UserBotRuntimeConfig,
  feishuChatId: string,
  quotedMessageId?: string,
): Promise<GroupTurnReadiness> {
  const binding = await getGroupWorktreeBinding(config.id, feishuChatId);
  const provider = binding?.worktree_provider ?? config.worktreeProvider;
  const setupHint = config.scope === 'user'
    ? '请 Bot 所有者在与 Bot 的私聊中打开初始化卡片，确认本群的运行环境'
    : '请 Bot 所有者在初始化卡片中确认本群的运行环境';
  if ((!binding && config.scope === 'user' && !config.worktreeAgentId) || !provider) {
    return { ready: false, recoverable: false, error: setupHint };
  }
  const resuming = config.scope === 'user' && config.worktreeTeamAgentConfigId != null && quotedMessageId && binding
    && await canResumeGroupBotTurn(config, binding, provider, quotedMessageId);
  if (!resuming && hasBotAgentConfig(config)) {
    const agentConfig = await resolveBotAgentConfig(config);
    if (!agentConfig) return { ready: false, recoverable: false, error: 'Bot 绑定的 Agent 配置不存在或已不可访问' };
    if (agentConfig.agentsMd.length > 16_000) {
      return { ready: false, recoverable: false, error: 'Bot 绑定 Agent 的 AGENTS.md 不能超过 16000 个字符' };
    }
  }
  if (!binding) return { ready: false, recoverable: true, error: setupHint };
  const assignedAgentId = binding.agent_id ?? config.worktreeAgentId;
  const agent = assignedAgentId == null ? null : await queryOneWeaconRow<{ agent_id: string }>(
    config.scope === 'team'
      ? `SELECT agent.agent_id FROM weacon_agents agent
          JOIN weacon_devbox_team_shares share ON share.agent_id = agent.agent_id AND share.team_id = ?
         WHERE agent.agent_id = ?`
      : 'SELECT agent_id FROM weacon_agents WHERE agent_id = ? AND owner_sso_id = ?',
    config.scope === 'team' ? [config.teamId, assignedAgentId] : [assignedAgentId, config.ownerSsoId],
  );
  if (!agent) return { ready: false, recoverable: false, error: 'Bot 配置的 DevBox 不存在或已不可访问' };
  const row = await queryOneWeaconRow<{
    agent_id: string;
    status: string;
    archived_at: string | Date | null;
  }>(
    `SELECT task.agent_id, task.status, task.archived_at
       FROM weacon_user_bot_group_worktrees binding
       JOIN weacon_tasks task ON task.task_id = binding.task_id
      WHERE binding.bot_id = ? AND binding.feishu_chat_id = ? AND binding.owner_sso_id = ?`,
    [config.id, feishuChatId, config.ownerSsoId],
  );
  if (!row || row.status === 'creating' || row.status === 'preparing') {
    return { ready: false, recoverable: true, error: '群聊工作环境尚未初始化完成' };
  }
  if (row.agent_id !== assignedAgentId || row.archived_at
    || (row.status !== 'ready' && row.status !== 'ready_with_warnings')) {
    return { ready: false, recoverable: false, error: '群聊 Task 当前不可运行，请检查 Bot 配置' };
  }
  return { ready: true };
}

export async function getGroupWorktreeBinding(
  botId: number,
  feishuChatId: string,
): Promise<GroupWorktreeBinding | null> {
  const environmentAvailable = await groupEnvironmentSchemaAvailable();
  return queryOneWeaconRow<GroupWorktreeBinding>(
    `SELECT binding.*${environmentAvailable ? ', init.selected_provider AS worktree_provider' : ''}
       FROM weacon_user_bot_group_worktrees binding
       ${environmentAvailable ? 'LEFT JOIN weacon_user_bot_group_initializations init ON init.bot_id = binding.bot_id AND init.feishu_chat_id = binding.feishu_chat_id AND init.task_id = binding.task_id' : ''}
      WHERE binding.bot_id = ? AND binding.feishu_chat_id = ?`,
    [botId, feishuChatId],
  );
}

export function meegoLinkFromChatDescription(description: string | undefined): MeegoLink | null {
  return findMeegoLinkInText(description);
}

async function loadMeegoSource(ownerSsoId: string, description: string | undefined): Promise<{
  link: MeegoLink;
  item: MeegoWorkItem;
} | null> {
  const link = meegoLinkFromChatDescription(description);
  if (!link) return null;
  return loadMeegoUrl(ownerSsoId, link);
}

async function loadMeegoSourceBestEffort(input: {
  ownerSsoId: string;
  botId: number;
  chatId: string;
  description: string | undefined;
}): Promise<{ link: MeegoLink; item: MeegoWorkItem } | null> {
  try {
    return await loadMeegoSource(input.ownerSsoId, input.description);
  } catch (error) {
    console.warn('[weacon-user-bot-gateway] Meego description auto-link skipped:', {
      botId: input.botId,
      chatId: input.chatId,
      message: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}

async function loadMeegoUrl(ownerSsoId: string, link: MeegoLink): Promise<{
  link: MeegoLink;
  item: MeegoWorkItem;
}> {
  const owner = await getUserBySsoId(ownerSsoId);
  if (!owner?.email) throw new Error('Bot 所属用户缺少企业邮箱，无法关联 Meego 需求');
  const meegoUser = await resolveMeegoUser({ ssoId: ownerSsoId, email: owner.email });
  return { link, item: await getMeegoWorkItem(link, meegoUser.userKey) };
}

async function writeMeegoSource(
  transaction: WeaconTransaction,
  teamId: number,
  requirementId: number,
  source: { link: MeegoLink; item: MeegoWorkItem },
): Promise<void> {
  const { item, link } = source;
  if (item.id !== link.workItemId) throw new Error('Meego 工作项与链接不匹配');
  const linkedElsewhere = await transaction.queryOne(
    `SELECT requirement_id FROM weacon_requirement_meego_links
      WHERE team_id = ? AND work_item_id = ? AND requirement_id <> ?
        AND ((project_key = ? AND work_item_type_key = ?) OR (project_key = ? AND work_item_type_key = ?)) FOR UPDATE`,
    [teamId, item.id, requirementId, link.projectKey, link.workItemTypeKey, item.projectKey, item.workItemTypeKey],
  );
  if (linkedElsewhere) throw new Error('群 Description 中的 Meego 需求已关联当前团队的其他需求');
  // Only a verified write to this exact group requirement may enable Meego webhook routing.
  // An upsert on either unique key could instead promote a different team's/group's manual link.
  const current = await transaction.queryOne(
    'SELECT id FROM weacon_requirement_meego_links WHERE requirement_id = ? AND team_id = ? FOR UPDATE',
    [requirementId, teamId]);
  const values = [link.url, item.projectKey, item.projectSimpleName, item.workItemTypeKey, item.id,
    item.stateKey, item.createdAt, item.updatedAt];
  if (current) {
    await transaction.execute(
      `UPDATE weacon_requirement_meego_links SET url = ?, project_key = ?, project_simple_name = ?,
        work_item_type_key = ?, work_item_id = ?, state_key = ?, meego_created_at = ?, meego_updated_at = ?, source_kind = 'api'
        WHERE requirement_id = ? AND team_id = ?`, [...values, requirementId, teamId]);
  } else {
    await transaction.execute(
      `INSERT INTO weacon_requirement_meego_links
         (requirement_id, team_id, url, project_key, project_simple_name, work_item_type_key,
          work_item_id, state_key, meego_created_at, meego_updated_at, source_kind)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'api')`, [requirementId, teamId, ...values]);
  }
}

async function attachMeegoSource(
  binding: GroupWorktreeBinding,
  source: { link: MeegoLink; item: MeegoWorkItem },
): Promise<void> {
  await withWeaconTransaction((transaction) => writeMeegoSource(
    transaction,
    binding.team_id,
    binding.requirement_id,
    source,
  ));
}

export async function connectGroupRequirementToMeego(input: {
  config: UserBotRuntimeConfig;
  chatId: string;
  url: string;
}): Promise<GroupWorktreeBinding> {
  const binding = await getGroupWorktreeBinding(input.config.id, input.chatId);
  if (!binding) throw new Error('当前群尚未关联平台需求，请先重新邀请 Bot 入群');
  if (binding.owner_sso_id !== input.config.ownerSsoId) throw new Error('当前群需求不属于 Bot 所属用户');
  const source = await loadMeegoUrl(input.config.ownerSsoId, parseMeegoLink(input.url));
  await attachMeegoSource(binding, source);
  return binding;
}

export const ensureGroupWorktree = enqueueGroupInitialization;

export async function provisionGroupWorktree(input: {
  initialization: GroupInitialization;
  config: UserBotRuntimeConfig;
  chatId: string;
  chatName: string;
  chatDescription?: string;
  chatMode: 'group' | 'topic' | 'p2p';
}): Promise<{ binding: GroupWorktreeBinding; created: boolean }> {
  // Description enrichment is optional. A stale/inaccessible Meego link must
  // not prevent the group's primary Task, worktree and setup card from being
  // created. Explicit /connect-meego requests still use the strict loader.
  const meegoSource = await loadMeegoSourceBestEffort({
    ownerSsoId: input.config.ownerSsoId,
    botId: input.config.id,
    chatId: input.chatId,
    description: input.chatDescription,
  });
  const existing = await getGroupWorktreeBinding(input.config.id, input.chatId);
  if (existing) {
    if (meegoSource) await attachMeegoSource(existing, meegoSource);
    return { binding: existing, created: false };
  }
  if ((input.config.scope === 'user' && !input.config.worktreeAgentId) || !input.config.worktreeProvider || !input.config.repositoryTemplateId) {
    throw new Error('Bot 尚未完整配置默认 DevBox 和 AI Agent');
  }
  if (hasBotAgentConfig(input.config)) {
    const userAgentConfig = await resolveBotAgentConfig(input.config);
    if (!userAgentConfig) throw new Error('Bot 绑定的 Agent 配置不存在或已不可访问');
    if (userAgentConfig.agentsMd.length > 16_000) throw new Error('Bot 绑定 Agent 的 AGENTS.md 不能超过 16000 个字符');
  }
  const template = await resolveGroupTemplate(input.config, input.config.repositoryTemplateId);
  const templateTeamId = template.teamId;
  if (input.config.scope === 'team' && templateTeamId !== input.config.teamId) {
    throw new Error('团队机器人绑定的仓库模板不属于机器人所属团队');
  }
  const repos: TaskRepoSpec[] = template.repos.map((repo) => ({
    name: repo.name,
    branch: repo.branch,
    targetPath: repo.targetPath,
  }));
  const managedConfigs = await materializeTeamRepositoryConfigs(
    templateTeamId,
    template.actor,
    template.repos.map((repo) => ({ name: repo.name, gitPath: repo.gitUrl })),
  );
  const taskId = randomUUID();
  const actionId = randomUUID();
  let requirementId = 0;
  let assignedAgentId = input.config.worktreeAgentId;
  let assignmentPosition: number | null = null;
  try {
    await withWeaconTransaction(async (transaction) => {
      const activeBot = await transaction.queryOne<{ id: number }>(
        `SELECT id FROM weacon_user_bots
          WHERE id = ? AND conversation_enabled = 1 AND config_version = ? FOR UPDATE`,
        [input.config.id, input.config.configVersion],
      );
      if (!activeBot) throw new Error('机器人已停用或删除');
      const current = await transaction.queryOne<GroupInitialization>(
        'SELECT * FROM weacon_user_bot_group_initializations WHERE id = ? FOR UPDATE', [input.initialization.id],
      );
      if (!current || current.state !== 'working' || current.lease_token !== input.initialization.lease_token || current.task_id) {
        throw new Error('初始化执行权已变化');
      }
      await assertGroupDevboxAccess(input.config, transaction);
      if (input.config.scope === 'team') {
        const bot = await transaction.queryOne<{ devbox_cursor: number; team_id: number }>(
          `SELECT devbox_cursor, team_id FROM weacon_user_bots
            WHERE id = ? AND scope = 'team' AND team_id = ? FOR UPDATE`,
          [input.config.id, input.config.teamId],
        );
        if (!bot) throw new Error('团队机器人不存在或所属团队已变化');
        const candidates = await transaction.query<{
          agent_id: string; position: number;
        }>(
          `SELECT target.agent_id, target.position
             FROM weacon_user_bot_devboxes target
             JOIN weacon_agents agent ON agent.agent_id = target.agent_id
             JOIN weacon_devbox_team_shares share ON share.agent_id = target.agent_id AND share.team_id = ?
            WHERE target.bot_id = ? AND (
              (agent.device_type = 'local' AND agent.connection_status = 'connected'
                AND TIMESTAMPDIFF(SECOND, agent.last_connected_at, CURRENT_TIMESTAMP) <= 300)
              OR (agent.device_type <> 'local'
                AND TIMESTAMPDIFF(SECOND, agent.last_report_at, CURRENT_TIMESTAMP) <= 300)
            ) ORDER BY target.position`,
          [bot.team_id, input.config.id],
        );
        if (!candidates.length) throw new Error('当前没有在线的共享 DevBox，暂时无法初始化群聊工作环境');
        const selected = candidates.find((candidate) => candidate.position >= Number(bot.devbox_cursor)) ?? candidates[0];
        assignedAgentId = selected.agent_id;
        assignmentPosition = selected.position;
        await transaction.execute(
          'UPDATE weacon_user_bots SET devbox_cursor = ? WHERE id = ?',
          [selected.position + 1, input.config.id],
        );
      }
      if (!assignedAgentId) throw new Error('Bot 尚未配置可用 DevBox');
      const requirement = await transaction.queryOne<{ id: number }>(
        `SELECT id FROM weacon_requirements
          WHERE team_id = ? AND feishu_chat_id = ? AND deleted_at IS NULL FOR UPDATE`,
        [templateTeamId, input.chatId],
      );
      if (requirement) {
        requirementId = requirement.id;
      } else {
        const result = await transaction.execute(
          `INSERT INTO weacon_requirements
             (team_id, owner_sso_id, name, description, association_values, feishu_chat_id)
           VALUES (?, ?, ?, ?, JSON_OBJECT(), ?)`,
          [templateTeamId, input.config.ownerSsoId, input.chatName, input.chatDescription?.trim() || null, input.chatId],
        );
        requirementId = result.insertId;
      }
      if (meegoSource) await writeMeegoSource(transaction, templateTeamId, requirementId, meegoSource);
      await transaction.execute(
        `INSERT INTO weacon_tasks
           (task_id, owner_sso_id, requirement_id, agent_id, name, description, feature_id,
            workspace_kind, repos, status, worktree_status, setup_status, setup_blocking, task_create_action_id)
         VALUES (?, ?, ?, ?, ?, ?, NULL, 'task', ?, 'creating', 'creating', 'pending', 0, ?)`,
        [taskId, input.config.ownerSsoId, requirementId, assignedAgentId,
          input.chatName, input.chatDescription?.trim() || null, JSON.stringify(repos), actionId],
      );
      await transaction.execute(
        `INSERT INTO weacon_user_bot_group_worktrees
           (bot_id, owner_sso_id, feishu_chat_id, feishu_chat_name, team_id, requirement_id, agent_id, assignment_position, task_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [input.config.id, input.config.ownerSsoId, input.chatId, input.chatName,
          templateTeamId, requirementId, assignedAgentId, assignmentPosition, taskId],
      );
      await transaction.execute(
        `UPDATE weacon_user_bot_group_initializations SET task_id = ?, template_label = ?, action_id = ?,
           action_type = 'task-create', action_payload_encrypted = ?, create_payload_encrypted = ? WHERE id = ?`,
        [taskId, template.label.slice(0, 512), actionId, encryptBotSecret(JSON.stringify({ taskId, repos, managedConfigs })),
          encryptBotSecret(JSON.stringify({ taskId, repos, managedConfigs })), current.id],
      );
      await insertGroupWorktreeSetupCard(transaction, {
        botId: input.config.id,
        scope: input.config.scope,
        chatId: input.chatId,
        taskId,
        ownerOpenId: input.config.ownerOpenId, chatMode: input.chatMode, chatName: input.chatName,
      });
    });
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'ER_DUP_ENTRY') {
      const raced = await getGroupWorktreeBinding(input.config.id, input.chatId);
      if (raced) return { binding: raced, created: false };
    }
    throw error;
  }
  const binding = await getGroupWorktreeBinding(input.config.id, input.chatId);
  if (!binding) throw new Error('群聊 Task 绑定创建后读取失败');
  return { binding, created: true };
}

export async function removeGroupWorktreeBindingForTask(taskId: string): Promise<void> {
  await executeWeacon('DELETE FROM weacon_user_bot_group_worktrees WHERE task_id = ?', [taskId]);
}
