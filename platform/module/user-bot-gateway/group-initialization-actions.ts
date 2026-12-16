import 'server-only';

import { withWeaconTransaction } from '../rds';
import { ensureGroupInitializationSchema, ensureGroupEnvironmentSchema, groupEnvironmentSchemaAvailable } from '../rds/schema';
import { isChatProvider, type ChatProvider } from '../tasks/providers';
import { assertGroupDevboxAccess, groupInitializationConfig } from './group-initialization-environment';
import type { UserBotRuntimeConfig } from '../user-bots/registry';
import { resolveGroupTemplate } from './group-template-options';
import { groupRetryKind } from './group-initialization-policy';
import { queueSetupCardUpdate, type GroupInitialization } from './group-initialization-store';

type Input = { config: UserBotRuntimeConfig; messageId: string; chatId: string; operatorOpenId: string };

export async function handleGroupInitializationAction(input: Input & {
  action: 'confirm_group_template' | 'refresh_group_templates' | 'retry_group_worktree' | 'reselect_group_template';
  templateId?: number | null;
  agentId?: string | null;
  provider?: ChatProvider | null;
  revision?: string | null;
}): Promise<'accepted' | 'ignored' | 'forbidden'> {
  await ensureGroupInitializationSchema();
  return withWeaconTransaction(async (tx) => {
    const bot = await tx.queryOne<{ owner_open_id: string; owner_sso_id: string; config_version: number }>(
      'SELECT owner_open_id, owner_sso_id, config_version FROM weacon_user_bots WHERE id = ? AND conversation_enabled = 1 FOR UPDATE',
      [input.config.id],
    );
    if (!bot || bot.owner_sso_id !== input.config.ownerSsoId || Number(bot.config_version) !== input.config.configVersion) return 'ignored';
    if (bot.owner_open_id !== input.operatorOpenId) return 'forbidden';
    const outbox = await tx.queryOne<{ id: number; feishu_chat_id: string; target_task_id: string | null; card_state: string }>(
      `SELECT id, feishu_chat_id, target_task_id, card_state FROM weacon_user_bot_outbox
        WHERE bot_id = ? AND sent_message_id = ? AND card_kind = 'worktree_setup'
          AND COALESCE(delivered_chat_id, feishu_chat_id) = ?`,
      [input.config.id, input.messageId, input.chatId],
    );
    if (!outbox) return 'ignored';
    let row = await tx.queryOne<GroupInitialization>(
      'SELECT * FROM weacon_user_bot_group_initializations WHERE outbox_id = ? FOR UPDATE', [outbox.id],
    );
    const legacyCard = !row;
    // Adopt an existing task-bound card only when it still belongs to this group.
    if (!row && input.action === 'retry_group_worktree' && outbox.target_task_id && outbox.card_state === 'error') {
      const binding = await tx.queryOne<{ task_id: string; feishu_chat_name: string }>(
        `SELECT task_id, feishu_chat_name FROM weacon_user_bot_group_worktrees
          WHERE bot_id = ? AND feishu_chat_id = ? AND task_id = ? AND owner_sso_id = ?`,
        [input.config.id, outbox.feishu_chat_id, outbox.target_task_id, bot.owner_sso_id],
      );
      if (!binding) return 'ignored';
      await tx.execute(
        `INSERT INTO weacon_user_bot_group_initializations
           (bot_id, owner_sso_id, feishu_chat_id, chat_name, chat_mode, task_id, outbox_id, state)
         VALUES (?, ?, ?, ?, 'group', ?, ?, 'error')`,
        [input.config.id, bot.owner_sso_id, outbox.feishu_chat_id, binding.feishu_chat_name, binding.task_id, outbox.id],
      );
      row = await tx.queryOne<GroupInitialization>('SELECT * FROM weacon_user_bot_group_initializations WHERE outbox_id = ? FOR UPDATE', [outbox.id]);
    }
    if (!row || row.owner_sso_id !== bot.owner_sso_id) return 'ignored';
    if (!legacyCard && input.revision !== String(row.card_revision)) return 'ignored';
    if (input.action === 'retry_group_worktree') {
      if (row.state !== 'error') return 'ignored';
      if (row.task_id) {
        const task = await tx.queryOne<{ archived_at: unknown; worktree_status: string; setup_status: string }>(
          `SELECT task.archived_at, task.worktree_status, task.setup_status FROM weacon_tasks task
             JOIN weacon_user_bot_group_worktrees binding ON binding.task_id = task.task_id
            WHERE task.task_id = ? AND binding.bot_id = ? AND binding.feishu_chat_id = ?
              AND task.owner_sso_id = ?`, [row.task_id, row.bot_id, row.feishu_chat_id, bot.owner_sso_id],
        );
        if (!task) return 'ignored';
        groupRetryKind(task);
      }
      await tx.execute(
        `UPDATE weacon_user_bot_group_initializations SET state = 'queued', dispatch_origin = 'group', action_id = NULL,
           action_type = NULL, action_payload_encrypted = NULL, lease_token = NULL, lease_expires_at = NULL, error = NULL WHERE id = ?`,
        [row.id],
      );
      await tx.execute('UPDATE weacon_user_bot_outbox SET target_action_id = NULL, setup_stage_rank = 0 WHERE id = ?', [row.outbox_id]);
      await queueSetupCardUpdate(tx, row.outbox_id, '正在重新初始化工作环境…', 'processing');
      return 'accepted';
    }
    if (input.action === 'reselect_group_template') {
      if (row.task_id || row.state !== 'error') return 'ignored';
      if (await groupEnvironmentSchemaAvailable()) await tx.execute(
        'UPDATE weacon_user_bot_group_initializations SET selected_agent_id = NULL, selected_provider = NULL WHERE id = ?', [row.id],
      );
      await tx.execute("UPDATE weacon_user_bot_group_initializations SET state = 'selecting', template_id = NULL, template_label = NULL, error = NULL WHERE id = ?", [row.id]);
      await queueSetupCardUpdate(tx, row.outbox_id, '请选择本群使用的运行环境。', 'processing');
      return 'accepted';
    }
    if (row.state !== 'selecting' || row.task_id) return 'ignored';
    if (input.action === 'refresh_group_templates') {
      await queueSetupCardUpdate(tx, row.outbox_id, '请选择本群使用的运行环境，确认后开始初始化。', 'processing');
      return 'accepted';
    }
    let template: Awaited<ReturnType<typeof resolveGroupTemplate>>;
    const templateId = input.templateId ?? row.template_id;
    const effective = groupInitializationConfig(input.config, row);
    const agentId = effective.worktreeAgentId ?? input.agentId;
    const provider = effective.worktreeProvider ?? input.provider;
    const environmentChoice = (input.config.scope === 'user' && !effective.worktreeAgentId) || !effective.worktreeProvider;
    try {
      if (environmentChoice) await ensureGroupEnvironmentSchema();
      if (input.config.scope === 'user' && !agentId) throw new Error('请先选择 DevBox');
      if (!isChatProvider(provider)) throw new Error('请先选择 AI Agent');
      await assertGroupDevboxAccess({ ...effective, worktreeAgentId: agentId ?? null });
      if (!templateId) throw new Error('请先选择仓库模板');
      template = await resolveGroupTemplate(input.config, templateId);
    } catch (error) {
      await queueSetupCardUpdate(tx, row.outbox_id, `暂未开始初始化：${error instanceof Error ? error.message : String(error)}\n\n请重新选择或刷新配置列表。`, 'processing');
      return 'accepted';
    }
    if (environmentChoice) await tx.execute(
      'UPDATE weacon_user_bot_group_initializations SET selected_agent_id = ?, selected_provider = ? WHERE id = ?',
      [row.selected_agent_id ?? (input.config.scope === 'user' && !effective.worktreeAgentId ? agentId : null),
        row.selected_provider ?? (!effective.worktreeProvider ? provider : null), row.id],
    );
    await tx.execute(
      "UPDATE weacon_user_bot_group_initializations SET state = 'queued', template_id = ?, template_label = ?, error = NULL WHERE id = ? AND state = 'selecting'",
      [templateId, template.label.slice(0, 512), row.id],
    );
    await queueSetupCardUpdate(tx, row.outbox_id, '已确认运行环境，正在准备初始化…', 'processing');
    return 'accepted';
  });
}

export async function retryGroupWorktreeSetup(input: Input & { revision?: string | null }): Promise<'accepted' | 'ignored' | 'forbidden'> {
  return handleGroupInitializationAction({ ...input, action: 'retry_group_worktree' });
}
