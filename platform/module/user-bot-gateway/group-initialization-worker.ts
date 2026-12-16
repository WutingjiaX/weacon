import 'server-only';

import { randomUUID } from 'node:crypto';
import { dispatchAction, getTaskCreatePayload } from '../agents/registry';
import { executeWeacon, queryOneWeaconRow, withWeaconTransaction } from '../rds';
import { groupInitializationSchemaAvailable, ensureGroupEnvironmentSchema } from '../rds/schema';
import { getTask } from '../tasks/registry';
import { resolveWritableRequirementForTask } from '../teams';
import { decryptBotSecret, encryptBotSecret } from '../user-bots/credentials';
import type { UserBotRuntimeConfig } from '../user-bots/registry';
import { groupRetryKind, unfinishedAutomationKeys } from './group-initialization-policy';
import { applyGroupSetupLifecycle, queueSetupCardUpdate, type GroupInitialization } from './group-initialization-store';
import { groupTemplateActor } from './group-template-options';
import { provisionGroupWorktree } from './group-worktrees';
import { updateGroupWorktreeSetupCard } from './worktree-setup-card';
import type { GroupInfo } from './group-info';
import { groupInitializationConfig, missingGroupEnvironment } from './group-initialization-environment';

async function claimInitializations(configs: UserBotRuntimeConfig[], holderId: string): Promise<GroupInitialization[]> {
  if (!await groupInitializationSchemaAvailable()) return [];
  const groupScope = configs.length ? `init.bot_id IN (${configs.map(() => '?').join(',')})` : '0 = 1';
  return withWeaconTransaction(async (tx) => {
    const rows = await tx.query<GroupInitialization>(
      `SELECT init.* FROM weacon_user_bot_group_initializations init
         JOIN weacon_user_bots bot ON bot.id = init.bot_id AND bot.owner_sso_id = init.owner_sso_id
         LEFT JOIN weacon_user_bot_connections connection ON connection.bot_id = bot.id
           AND connection.holder_id = ? AND connection.status = 'connected' AND connection.lease_expires_at > CURRENT_TIMESTAMP(3)
        WHERE init.state IN ('queued','working')
          AND (init.dispatch_origin = 'platform' OR (${groupScope} AND bot.conversation_enabled = 1 AND connection.bot_id IS NOT NULL))
          AND (init.lease_expires_at IS NULL OR init.lease_expires_at < CURRENT_TIMESTAMP(3))
        ORDER BY init.created_at, init.id LIMIT 5 FOR UPDATE SKIP LOCKED`,
      [holderId, ...configs.map((config) => config.id)],
    );
    for (const row of rows) {
      row.lease_token = randomUUID();
      row.state = 'working';
      await tx.execute(
        `UPDATE weacon_user_bot_group_initializations SET state = 'working', lease_token = ?,
           lease_expires_at = DATE_ADD(CURRENT_TIMESTAMP(3), INTERVAL 1 MINUTE) WHERE id = ?`, [row.lease_token, row.id],
      );
    }
    return rows;
  });
}

async function assertTargetAccess(config: UserBotRuntimeConfig, row: GroupInitialization) {
  if (!row.task_id) throw new Error('初始化记录缺少 Task');
  const task = await getTask(config.ownerSsoId, row.task_id);
  const binding = await queryOneWeaconRow<{ requirement_id: number; agent_id: string }>(
    `SELECT requirement_id, agent_id FROM weacon_user_bot_group_worktrees
      WHERE bot_id = ? AND feishu_chat_id = ? AND task_id = ? AND owner_sso_id = ?`,
    [config.id, row.feishu_chat_id, row.task_id, config.ownerSsoId],
  );
  if (!task || !binding || task.archived_at || task.agent_id !== binding.agent_id) throw new Error('群聊任务已归档、删除或绑定已变化');
  const actor = await groupTemplateActor(config);
  const requirement = await resolveWritableRequirementForTask(binding.requirement_id, actor);
  if (config.scope === 'team' && Number(requirement.team_id) !== Number(config.teamId)) throw new Error('群聊需求不属于机器人团队');
  const agent = await queryOneWeaconRow<{ agent_id: string }>(
    config.scope === 'team'
      ? `SELECT agent.agent_id FROM weacon_agents agent JOIN weacon_devbox_team_shares share ON share.agent_id = agent.agent_id
          WHERE agent.agent_id = ? AND share.team_id = ?`
      : 'SELECT agent_id FROM weacon_agents WHERE agent_id = ? AND owner_sso_id = ?',
    [task.agent_id, config.scope === 'team' ? config.teamId : config.ownerSsoId],
  );
  if (!agent) throw new Error('原任务的 DevBox 已不可访问，请恢复访问后重试');
  return task;
}

async function prepareRetry(config: UserBotRuntimeConfig, row: GroupInitialization): Promise<void> {
  const task = await assertTargetAccess(config, row);
  const kind = groupRetryKind(task);
  let payload: Record<string, unknown>;
  if (kind === 'create') {
    const original = row.create_payload_encrypted ? JSON.parse(decryptBotSecret(row.create_payload_encrypted)) as Record<string, unknown>
      : await getTaskCreatePayload(task.task_id);
    payload = { taskId: task.task_id, featureId: task.feature_id || undefined,
      workspaceKind: task.workspace_kind, repos: task.repos, managedConfigs: original?.managedConfigs, retry: true };
  } else {
    const list = await dispatchAction(task.agent_id, { type: 'task-automation-list', payload: { taskId: task.task_id } }, { timeoutMs: 15_000 });
    const body = list.body as { ok?: boolean; result?: { steps?: unknown }; error?: string } | null;
    if (!list.ok || body?.ok !== true) throw new Error(body?.error || '读取原任务初始化脚本失败');
    payload = { taskId: task.task_id, executionKeys: unfinishedAutomationKeys(body.result?.steps) };
  }
  const actionId = randomUUID();
  const actionType = kind === 'create' ? 'task-create' : 'task-automation-retry';
  await withWeaconTransaction(async (tx) => {
    const current = await tx.queryOne<GroupInitialization>('SELECT * FROM weacon_user_bot_group_initializations WHERE id = ? FOR UPDATE', [row.id]);
    if (!current || current.state !== 'working' || current.lease_token !== row.lease_token || current.action_id) throw new Error('初始化执行权已变化');
    const lockedTask = await tx.queryOne<typeof task>('SELECT * FROM weacon_tasks WHERE task_id = ? FOR UPDATE', [task.task_id]);
    if (!lockedTask || groupRetryKind(lockedTask) !== kind) throw new Error('任务状态已变化，请刷新后重试');
    await tx.execute(
      `UPDATE weacon_user_bot_group_initializations SET action_id = ?, action_type = ?, action_payload_encrypted = ? WHERE id = ?`,
      [actionId, actionType, encryptBotSecret(JSON.stringify(payload)), row.id],
    );
    if (kind === 'create') {
      await tx.execute(
        `UPDATE weacon_tasks SET status = 'creating', worktree_status = 'creating', setup_status = 'pending', setup_error = NULL,
           task_create_action_id = ? WHERE task_id = ?`, [actionId, task.task_id],
      );
    } else {
      await tx.execute("UPDATE weacon_tasks SET setup_status = 'running', status = 'preparing', setup_error = NULL WHERE task_id = ?", [task.task_id]);
    }
    await tx.execute('UPDATE weacon_user_bot_outbox SET target_action_id = ?, setup_stage_rank = 0 WHERE id = ?', [actionId, row.outbox_id]);
    await queueSetupCardUpdate(tx, row.outbox_id, kind === 'create' ? '正在重新创建仓库 Worktree…' : 'Worktree 已保留，正在重新执行未完成的初始化脚本…', 'processing');
  });
}

async function failInitialization(row: GroupInitialization, error: unknown): Promise<void> {
  const detail = error instanceof Error ? error.message : String(error);
  await withWeaconTransaction(async (tx) => {
    const current = await tx.queryOne<GroupInitialization>('SELECT * FROM weacon_user_bot_group_initializations WHERE id = ? FOR UPDATE', [row.id]);
    if (!current || current.state !== 'working' || current.lease_token !== row.lease_token) return;
    if (current.action_id && current.task_id) {
      const dispatched = await tx.queryOne<{ status: string }>('SELECT status FROM weacon_action_dispatches WHERE action_id = ?', [current.action_id]);
      if (dispatched && dispatched.status !== 'failed') {
        await tx.execute("UPDATE weacon_user_bot_group_initializations SET state = 'dispatched', lease_token = NULL, lease_expires_at = NULL WHERE id = ?", [current.id]);
        return;
      }
      await tx.execute(
        `UPDATE weacon_tasks SET status = IF(worktree_status = 'ready', 'setup_failed', 'failed'),
           setup_status = IF(worktree_status = 'ready', 'failed', 'skipped'),
           worktree_status = IF(worktree_status = 'ready', 'ready', 'failed'), setup_error = ? WHERE task_id = ? AND archived_at IS NULL`,
        [detail.slice(0, 4096), current.task_id],
      );
    }
    await tx.execute("UPDATE weacon_user_bot_group_initializations SET state = 'error', error = ?, lease_token = NULL, lease_expires_at = NULL WHERE id = ?", [detail.slice(0, 4096), row.id]);
    await queueSetupCardUpdate(tx, row.outbox_id, `❌ Worktree 初始化失败\n\n${detail}`, 'error');
  });
}

async function processInitialization(config: UserBotRuntimeConfig | null, claimed: GroupInitialization, holderId: string,
  resolveGroupInfo?: (botId: number, chatId: string) => Promise<GroupInfo>): Promise<void> {
  const timer = setInterval(() => void executeWeacon(
    `UPDATE weacon_user_bot_group_initializations SET lease_expires_at = DATE_ADD(CURRENT_TIMESTAMP(3), INTERVAL 1 MINUTE)
      WHERE id = ? AND lease_token = ? AND state = 'working'`, [claimed.id, claimed.lease_token],
  ).catch(() => undefined), 15_000);
  try {
    if (!claimed.task_id) {
      if (!config) throw new Error('平台重试缺少原 Task');
      if (claimed.chat_mode === 'unknown') {
        if (!resolveGroupInfo) throw new Error('暂时无法读取群信息，请稍后重试');
        const info = await resolveGroupInfo(config.id, claimed.feishu_chat_id);
        claimed.chat_mode = info.chatMode;
        claimed.chat_name = info.name?.trim() || claimed.chat_name;
        claimed.chat_description = info.description || null;
        await executeWeacon(
          `UPDATE weacon_user_bot_group_initializations SET chat_mode = ?, chat_name = ?, chat_description = ?
            WHERE id = ? AND lease_token = ?`,
          [claimed.chat_mode, claimed.chat_name.slice(0, 255), claimed.chat_description, claimed.id, claimed.lease_token],
        );
      }
      config = groupInitializationConfig(config, claimed);
      if (missingGroupEnvironment(config)) await ensureGroupEnvironmentSchema();
      if (!claimed.template_id || missingGroupEnvironment(config)) {
        await withWeaconTransaction(async (tx) => {
          const result = await tx.execute(
            `UPDATE weacon_user_bot_group_initializations SET state = 'selecting', lease_token = NULL, lease_expires_at = NULL
              WHERE id = ? AND lease_token = ? AND state = 'working'`, [claimed.id, claimed.lease_token],
          );
          if (result.affectedRows) await queueSetupCardUpdate(tx, claimed.outbox_id, '请选择本群使用的运行环境，确认后开始初始化。', 'processing');
        });
        return;
      }
      await provisionGroupWorktree({ config: { ...config, repositoryTemplateId: Number(claimed.template_id) },
        initialization: claimed, chatId: claimed.feishu_chat_id, chatName: claimed.chat_name,
        chatDescription: claimed.chat_description || undefined, chatMode: claimed.chat_mode });
    } else if (!claimed.action_id) {
      if (!config) throw new Error('平台重试缺少已保存的派发请求');
      await prepareRetry(config, claimed);
    }
    const row = await queryOneWeaconRow<GroupInitialization>(
      `SELECT init.* FROM weacon_user_bot_group_initializations init
         JOIN weacon_user_bots bot ON bot.id = init.bot_id AND bot.owner_sso_id = init.owner_sso_id
         LEFT JOIN weacon_user_bot_connections connection ON connection.bot_id = bot.id
           AND connection.holder_id = ? AND connection.status = 'connected' AND connection.lease_expires_at > CURRENT_TIMESTAMP(3)
        WHERE init.id = ? AND init.lease_token = ? AND init.state = 'working'
          AND (init.dispatch_origin = 'platform' OR (bot.config_version = ? AND bot.conversation_enabled = 1 AND connection.bot_id IS NOT NULL))`,
      [holderId, claimed.id, claimed.lease_token, config?.configVersion ?? 0],
    );
    if (!row) return; // Group events also require the inbound lease; API retries do not read Feishu context.
    if (!row.action_id || !row.action_type || !row.action_payload_encrypted || !row.task_id) throw new Error('初始化派发信息不完整');
    const task = config ? await assertTargetAccess(config, row) : await getTask(row.owner_sso_id, row.task_id);
    if (!task || task.archived_at) throw new Error('原群聊任务已归档或删除');
    // A persisted dispatching/unknown action may already be executing remotely. Never replay it.
    const previous = await queryOneWeaconRow<{ status: string; error: string | null; response_body: { ok?: boolean; error?: string } | string | null }>(
      'SELECT status, error, response_body FROM weacon_action_dispatches WHERE action_id = ?', [row.action_id],
    );
    const previousBody = typeof previous?.response_body === 'string' ? JSON.parse(previous.response_body) as { ok?: boolean } : previous?.response_body;
    let rejected = previous?.status === 'failed' || previousBody?.ok === false;
    let error = previous?.error || 'DevBox 拒绝初始化';
    if (!previous) {
      const result = await dispatchAction(task.agent_id,
        { type: row.action_type, payload: JSON.parse(decryptBotSecret(row.action_payload_encrypted)) }, { actionId: row.action_id });
      rejected = result.status !== 504 && (!result.ok || (result.body as { ok?: boolean } | null)?.ok === false);
      error = (result.body as { error?: string } | null)?.error || error;
    }
    if (rejected) {
      await applyGroupSetupLifecycle(task.task_id, row.action_id, 'failed', { error });
      await updateGroupWorktreeSetupCard(task.task_id, 'failed', { error }, { actionId: row.action_id, actionType: row.action_type });
    } else {
      await executeWeacon(
        `UPDATE weacon_user_bot_group_initializations SET state = 'dispatched', lease_token = NULL, lease_expires_at = NULL
          WHERE id = ? AND lease_token = ? AND state = 'working'`, [row.id, row.lease_token],
      );
    }
  } catch (error) {
    await failInitialization(claimed, error);
  } finally { clearInterval(timer); }
}

export async function processGroupInitializations(configs: UserBotRuntimeConfig[], holderId: string,
  resolveGroupInfo?: (botId: number, chatId: string) => Promise<GroupInfo>): Promise<void> {
  const rows = await claimInitializations(configs, holderId);
  await Promise.all(rows.map(async (row) => {
    const config = row.dispatch_origin === 'platform' ? null : configs.find((item) => item.id === row.bot_id);
    if (config !== undefined) await processInitialization(config, row, holderId, resolveGroupInfo);
  }));
}
