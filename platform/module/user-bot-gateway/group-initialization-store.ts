import 'server-only';

import { randomUUID } from 'node:crypto';
import { queryOneWeaconRow, withWeaconTransaction, type WeaconTransaction } from '../rds';
import { ensureGroupInitializationSchema, groupInitializationSchemaAvailable, ensureGroupEnvironmentSchema } from '../rds/schema';
import { publicBotTasksUrl } from '../analytics/bot-links';
import { updateTaskSetupLifecycle } from '../tasks/registry';
import type { TaskRow } from '../tasks/registry';
import { decryptBotSecret, encryptBotSecret } from '../user-bots/credentials';
import type { UserBotRuntimeConfig } from '../user-bots/registry';
import type { ChatProvider } from '../tasks/providers';
import { missingGroupEnvironment } from './group-initialization-environment';

export interface GroupInitialization {
  id: number;
  bot_id: number;
  owner_sso_id: string;
  feishu_chat_id: string;
  chat_name: string;
  chat_description: string | null;
  chat_mode: 'group' | 'topic' | 'p2p' | 'unknown';
  selected_agent_id?: string | null;
  selected_provider?: ChatProvider | null;
  template_id: number | null;
  template_label: string | null;
  task_id: string | null;
  outbox_id: number;
  state: 'selecting' | 'queued' | 'working' | 'dispatched' | 'ready' | 'error';
  card_revision: number | string;
  dispatch_origin: 'group' | 'platform';
  action_id: string | null;
  action_type: string | null;
  action_payload_encrypted: string | null;
  create_payload_encrypted: string | null;
  lease_token: string | null;
}

/** Only the delivery address changes. feishu_chat_id always identifies the source group. */
export function groupSetupCardRecipient(
  bot: Pick<UserBotRuntimeConfig, 'scope' | 'ownerOpenId'>,
  chatMode: GroupInitialization['chat_mode'],
  chatId: string,
): [type: 'open_id' | 'chat_id', id: string] {
  if (bot.scope !== 'team' || chatMode === 'topic' || chatMode === 'unknown') {
    return ['open_id', bot.ownerOpenId];
  }
  return ['chat_id', chatId];
}

/** Preserve an in-flight delivery lease and queue the newest version behind it. */
export async function queueSetupCardUpdate(tx: WeaconTransaction, id: number, content: string, state: string): Promise<void> {
  if (await groupInitializationSchemaAvailable()) {
    await tx.execute('UPDATE weacon_user_bot_group_initializations SET card_revision = card_revision + 1 WHERE outbox_id = ?', [id]);
  }
  const encrypted = encryptBotSecret(content);
  await tx.execute(
    `UPDATE weacon_user_bot_outbox SET
       pending_content_encrypted = IF(status = 'sending', ?, NULL),
       pending_card_state = IF(status = 'sending', ?, NULL),
       content_encrypted = IF(status = 'sending', content_encrypted, ?),
       card_state = IF(status = 'sending', card_state, ?),
       lease_expires_at = IF(status = 'sending', lease_expires_at, NULL),
       next_attempt_at = IF(status = 'sending', next_attempt_at, CURRENT_TIMESTAMP(3)),
       error = NULL, status = IF(status = 'sending', status, 'pending') WHERE id = ?`,
    [encrypted, state, encrypted, state, id],
  );
}

export async function enqueueGroupInitialization(input: {
  config: UserBotRuntimeConfig; chatId: string; chatName: string; chatDescription?: string;
  chatMode: 'group' | 'topic' | 'p2p' | 'unknown'; initialError?: string;
}): Promise<void> {
  await ensureGroupInitializationSchema();
  if (missingGroupEnvironment(input.config)) await ensureGroupEnvironmentSchema();
  await withWeaconTransaction(async (tx) => {
    // Serialize against duplicate botAdded events and ownership/config changes.
    const bot = await tx.queryOne<{ id: number }>(
      `SELECT id FROM weacon_user_bots WHERE id = ? AND owner_sso_id = ?
        AND config_version = ? AND conversation_enabled = 1 FOR UPDATE`,
      [input.config.id, input.config.ownerSsoId, input.config.configVersion],
    );
    if (!bot) throw new Error('机器人配置已变化，请稍后重试');
    const binding = await tx.queryOne<{ task_id: string }>(
      'SELECT task_id FROM weacon_user_bot_group_worktrees WHERE bot_id = ? AND feishu_chat_id = ?',
      [input.config.id, input.chatId],
    );
    if (binding) return;
    const existing = await tx.queryOne<GroupInitialization>(
      'SELECT * FROM weacon_user_bot_group_initializations WHERE bot_id = ? AND feishu_chat_id = ? FOR UPDATE',
      [input.config.id, input.chatId],
    );
    if (existing && !existing.task_id) return;
    // Removing a Task/requirement releases its group binding. A later invitation
    // may initialize the group again; its old card stays associated with the old Task.
    if (existing) await tx.execute('DELETE FROM weacon_user_bot_group_initializations WHERE id = ?', [existing.id]);
    const selecting = input.config.repositoryTemplateId == null || missingGroupEnvironment(input.config);
    const card = await tx.execute(
      `INSERT INTO weacon_user_bot_outbox
         (bot_id, idempotency_key, feishu_chat_id, content_encrypted, card_state, card_kind,
          worktree_welcome_text, worktree_welcome_actions_json, platform_url, receive_id_type, receive_id, source_chat_name)
       SELECT ?, ?, ?, ?, ?, 'worktree_setup', worktree_welcome_text,
              worktree_welcome_actions_json, ?, ?, ?, ? FROM weacon_user_bots WHERE id = ?`,
      [input.config.id, `group-setup:${input.config.id}:${randomUUID()}`, input.chatId,
        encryptBotSecret(input.initialError ? `❌ 暂时无法初始化工作环境\n\n${input.initialError}`
          : selecting ? '请选择本群使用的运行环境，确认后开始初始化。' : '正在准备仓库 Worktree 初始化…'),
        input.initialError ? 'error' : 'processing', publicBotTasksUrl(),
        ...groupSetupCardRecipient(input.config, input.chatMode, input.chatId), input.chatName.slice(0, 255), input.config.id],
    );
    await tx.execute(
      `INSERT INTO weacon_user_bot_group_initializations
         (bot_id, owner_sso_id, feishu_chat_id, chat_name, chat_description, chat_mode, template_id, outbox_id, state, error)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [input.config.id, input.config.ownerSsoId, input.chatId, input.chatName.slice(0, 255),
        input.chatDescription || null, input.chatMode, input.config.repositoryTemplateId, card.insertId,
        input.initialError ? 'error' : selecting ? 'selecting' : 'queued', input.initialError?.slice(0, 4096) || null],
    );
  });
}

/** Serialize lifecycle writes with retry claims; stale callbacks cannot change the Task either. */
export async function applyGroupSetupLifecycle(taskId: string, actionId: string | undefined, stage: string, payload: Record<string, unknown>): Promise<boolean> {
  if (!['worktree-done', 'setup-started', 'setup-blocking-done', 'setup-blocking-failed', 'cancelled', 'done', 'failed'].includes(stage)) return true;
  if (!await groupInitializationSchemaAvailable()) {
    await updateTaskSetupLifecycle(taskId, stage, payload);
    return true;
  }
  return withWeaconTransaction(async (tx) => {
    const row = await tx.queryOne<{ action_id: string | null }>(
      'SELECT action_id FROM weacon_user_bot_group_initializations WHERE task_id = ? FOR UPDATE', [taskId],
    );
    if (row && (!actionId || row.action_id !== actionId)) return false;
    await updateTaskSetupLifecycle(taskId, stage, payload, tx.execute.bind(tx));
    return true;
  });
}

/** True means the request and Task reservation were atomically queued; callers must not dispatch again. */
export async function registerGroupSetupAction(taskId: string, actionId: string,
  actionType: 'task-create' | 'task-automation-retry', payload: Record<string, unknown>): Promise<boolean> {
  if (!await groupInitializationSchemaAvailable()) return false;
  return withWeaconTransaction(async (tx) => {
    const row = await tx.queryOne<GroupInitialization>(
      'SELECT * FROM weacon_user_bot_group_initializations WHERE task_id = ? FOR UPDATE', [taskId],
    );
    if (!row) return false;
    if (row.state === 'working' || row.state === 'dispatched' || row.state === 'queued') throw new Error('群聊工作环境正在初始化，请等待当前执行结束');
    const task = await tx.queryOne<TaskRow>('SELECT * FROM weacon_tasks WHERE task_id = ? FOR UPDATE', [taskId]);
    if (!task || task.archived_at || task.owner_sso_id !== row.owner_sso_id) throw new Error('原群聊任务已不可操作');
    let request: Record<string, unknown>;
    if (actionType === 'task-create') {
      if (task.status !== 'failed' || task.worktree_status !== 'failed') throw new Error('仅 worktree 创建失败的任务可以重试');
      request = { taskId, featureId: task.feature_id || undefined, workspaceKind: task.workspace_kind,
        repos: task.repos, managedConfigs: payload.managedConfigs, retry: true };
      await tx.execute(
        `UPDATE weacon_tasks SET status = 'creating', worktree_status = 'creating', setup_status = 'pending', setup_error = NULL,
           task_create_action_id = ? WHERE task_id = ?`, [actionId, taskId],
      );
    } else {
      if (task.worktree_status !== 'ready') throw new Error('Worktree 尚未就绪，不能重试初始化脚本');
      request = { ...payload, taskId };
      // Preserve the platform retry's existing readiness until its callbacks
      // settle. The workflow reservation already prevents duplicate dispatch.
    }
    await tx.execute(
      `UPDATE weacon_user_bot_group_initializations SET state = 'queued', dispatch_origin = 'platform', action_id = ?, action_type = ?,
         action_payload_encrypted = ?, error = NULL, lease_token = NULL, lease_expires_at = NULL WHERE id = ?`,
      [actionId, actionType, encryptBotSecret(JSON.stringify(request)), row.id],
    );
    await tx.execute('UPDATE weacon_user_bot_outbox SET target_action_id = ?, setup_stage_rank = 0 WHERE id = ?', [actionId, row.outbox_id]);
    await queueSetupCardUpdate(tx, row.outbox_id, '正在重新初始化工作环境…', 'processing');
    return true;
  });
}

export async function storedGroupCreatePayload(taskId: string): Promise<Record<string, unknown> | null> {
  if (!await groupInitializationSchemaAvailable()) return null;
  const row = await queryOneWeaconRow<{ create_payload_encrypted: string | null }>(
    'SELECT create_payload_encrypted FROM weacon_user_bot_group_initializations WHERE task_id = ?', [taskId],
  );
  if (!row?.create_payload_encrypted) return null;
  return JSON.parse(decryptBotSecret(row.create_payload_encrypted)) as Record<string, unknown>;
}
