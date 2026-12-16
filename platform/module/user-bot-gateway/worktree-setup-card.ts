import 'server-only';
import { ensureUserBotTopicSchema, groupInitializationSchemaAvailable } from '../rds/schema';

import { withWeaconTransaction, type WeaconTransaction } from '../rds';
import { publicBotTasksUrl } from '../analytics/bot-links';
import { encryptBotSecret } from '../user-bots/credentials';
import { groupSetupCardRecipient, queueSetupCardUpdate, type GroupInitialization } from './group-initialization-store';

type SetupCardState = 'processing' | 'conclusion' | 'error';

export { retryGroupWorktreeSetup } from './group-initialization-actions';

export async function insertGroupWorktreeSetupCard(
  transaction: WeaconTransaction,
  input: { botId: number; scope: 'user' | 'team'; chatId: string; taskId: string; ownerOpenId: string;
    chatMode: GroupInitialization['chat_mode']; chatName: string },
): Promise<void> {
  await ensureUserBotTopicSchema();
  const initialization = await groupInitializationSchemaAvailable() ? await transaction.queryOne<{ outbox_id: number; action_id: string }>(
    'SELECT outbox_id, action_id FROM weacon_user_bot_group_initializations WHERE task_id = ?', [input.taskId],
  ) : null;
  if (initialization) {
    await transaction.execute(
      'UPDATE weacon_user_bot_outbox SET target_task_id = ?, target_action_id = ?, setup_stage_rank = 0 WHERE id = ?',
      [input.taskId, initialization.action_id, initialization.outbox_id],
    );
    await queueSetupCardUpdate(transaction, initialization.outbox_id, '正在准备仓库 Worktree 初始化…', 'processing');
    return;
  }
  await transaction.execute(
    `INSERT INTO weacon_user_bot_outbox
       (bot_id, idempotency_key, feishu_chat_id, content_encrypted, card_state, card_kind,
        worktree_welcome_text, worktree_welcome_actions_json, platform_url, target_task_id, receive_id_type, receive_id, source_chat_name)
     SELECT ?, ?, ?, ?, 'processing', 'worktree_setup', worktree_welcome_text,
            worktree_welcome_actions_json, ?, ?, ?, ?, ?
       FROM weacon_user_bots WHERE id = ?
     ON DUPLICATE KEY UPDATE idempotency_key = idempotency_key`,
    [input.botId, `worktree:${input.botId}:${input.taskId}`, input.chatId,
      encryptBotSecret('正在准备仓库 Worktree 初始化…'), publicBotTasksUrl(), input.taskId,
      ...groupSetupCardRecipient(input, input.chatMode, input.chatId), input.chatName.slice(0, 255), input.botId],
  );
}

function worktreeSetupCardUpdate(
  stage: string,
  payload: Record<string, unknown>,
): { state: SetupCardState; content: string } | null {
  const step = payload.step && typeof payload.step === 'object' ? payload.step as Record<string, unknown> : {};
  const stepName = String(step.name ?? step.stepName ?? step.stepId ?? step.id ?? '初始化脚本');
  const index = Number(payload.index);
  const total = Number(payload.total ?? payload.setupSteps);
  const progress = Number.isFinite(index) && Number.isFinite(total) && total > 0
    ? `（${Math.min(index + 1, total)}/${total}）`
    : '';
  if (stage === 'started') return { state: 'processing', content: '正在准备仓库 Worktree 初始化…' };
  if (stage === 'progress') {
    const done = Number(payload.done);
    const repoTotal = Number(payload.total);
    const repoProgress = Number.isFinite(done) && Number.isFinite(repoTotal) && repoTotal > 0 ? `（${done}/${repoTotal}）` : '';
    return { state: 'processing', content: `正在创建 Repo Worktree${repoProgress}…` };
  }
  if (stage === 'worktree-done') {
    const steps = Number(payload.setupSteps);
    return {
      state: 'processing',
      content: steps > 0
        ? `✅ Repo Worktree 已创建\n\n⏳ 准备执行 ${steps} 个 Script Automation 步骤…`
        : '✅ Repo Worktree 已创建\n\n⏳ 正在完成初始化…',
    };
  }
  if (stage === 'setup-started') {
    const steps = Array.isArray(payload.steps) ? payload.steps.length : 0;
    return { state: 'processing', content: `✅ Repo Worktree 已创建\n\n⏳ 正在执行 Script Automation${steps ? `（共 ${steps} 步）` : ''}…` };
  }
  if (stage === 'setup-step-started') {
    return { state: 'processing', content: `✅ Repo Worktree 已创建\n\n⏳ 正在执行 Script Automation ${progress}\n\n当前步骤：${stepName}` };
  }
  if (stage === 'setup-step-finished') {
    const ok = step.ok === true;
    const blocking = step.blocking === true;
    return {
      state: 'processing',
      content: ok
        ? `✅ Repo Worktree 已创建\n\n✅ Script Automation ${progress}：${stepName}\n\n⏳ 正在继续初始化…`
        : blocking
          ? `✅ Repo Worktree 已创建\n\n❌ Script Automation 失败：${stepName}\n\n${String(step.error ?? '初始化脚本执行失败')}`
          : `✅ Repo Worktree 已创建\n\n⚠️ 非阻塞 Script Automation 告警：${stepName}\n\n⏳ 正在继续初始化…`,
    };
  }
  if (stage === 'setup-blocking-done') return null;
  if (stage === 'done') {
    const warning = String(payload.setupStatus ?? '') === 'warning';
    return {
      state: 'conclusion',
      content: warning
        ? '✅ Repo Worktree 已创建\n\n⚠️ Script Automation 已完成，但存在非阻塞告警。\n\n**Worktree Ready**'
        : '✅ Repo Worktree 已创建\n\n✅ Script Automation 已完成\n\n**Worktree Ready**',
    };
  }
  if (stage === 'failed' || stage === 'setup-blocking-failed' || stage === 'cancelled') {
    return { state: 'error', content: `❌ Worktree 初始化失败\n\n${String(payload.error ?? '初始化未完成')}` };
  }
  return null;
}

function worktreeSetupStageRank(stage: string, payload: Record<string, unknown>, currentRank: number): number {
  if (stage === 'started') return 10;
  if (stage === 'progress') {
    const done = Number(payload.done);
    return 20 + (Number.isFinite(done) ? Math.max(0, Math.min(100, done)) : 0);
  }
  if (stage === 'worktree-done') return 200;
  if (stage === 'setup-started') return 300;
  const index = Number(payload.index);
  if (stage === 'setup-step-started' && Number.isFinite(index)) return 1_000 + Math.max(0, index) * 2;
  if (stage === 'setup-step-finished' && Number.isFinite(index)) return 1_001 + Math.max(0, index) * 2;
  if (stage === 'setup-blocking-failed') return 9_000;
  if (stage === 'done' || stage === 'failed' || stage === 'cancelled') return 10_000;
  return currentRank;
}

export async function updateGroupWorktreeSetupCard(
  taskId: string,
  stage: string,
  payload: Record<string, unknown>,
  options: { actionId?: string; actionType?: string } = {},
): Promise<void> {
  const update = worktreeSetupCardUpdate(stage, payload);
  if (!update) return;
  const hasInitializations = await groupInitializationSchemaAvailable();
  await withWeaconTransaction(async (transaction) => {
    const initialization = hasInitializations ? await transaction.queryOne<{ id: number; action_id: string | null }>(
      'SELECT id, action_id FROM weacon_user_bot_group_initializations WHERE task_id = ? FOR UPDATE', [taskId],
    ) : null;
    if (initialization && (!options.actionId || initialization.action_id !== options.actionId)) return;
    const row = await transaction.queryOne<{
      id: number;
      card_state: SetupCardState;
      target_action_id: string | null;
      setup_stage_rank: number;
    }>(
      `SELECT id, card_state, target_action_id, setup_stage_rank
         FROM weacon_user_bot_outbox
        WHERE card_kind = 'worktree_setup' AND target_task_id = ? FOR UPDATE`,
      [taskId],
    );
    if (!row) return;
    const nextActionId = options.actionId?.trim() || null;
    const restarting = (options.actionType === 'task-automation-retry'
      || (options.actionType === 'task-create' && row.card_state === 'error'))
      && nextActionId != null
      && nextActionId !== row.target_action_id;
    if (row.target_action_id && nextActionId && row.target_action_id !== nextActionId && !restarting) return;
    const currentRank = restarting ? 0 : Number(row.setup_stage_rank);
    const nextRank = worktreeSetupStageRank(stage, payload, currentRank);
    if (!restarting && nextRank < currentRank) return;
    if (!restarting && (row.card_state === 'conclusion' || row.card_state === 'error') && update.state === 'processing') return;
    await transaction.execute(
      `UPDATE weacon_user_bot_outbox SET target_action_id = COALESCE(?, target_action_id), setup_stage_rank = ? WHERE id = ?`,
      [nextActionId, nextRank, row.id],
    );
    if (initialization && ['done', 'failed', 'cancelled'].includes(stage)) {
      await transaction.execute(
        `UPDATE weacon_user_bot_group_initializations SET state = ?, error = ?, lease_token = NULL, lease_expires_at = NULL WHERE id = ?`,
        [update.state === 'conclusion' ? 'ready' : 'error', update.state === 'error' ? String(payload.error || '初始化未完成').slice(0, 4096) : null, initialization.id],
      );
    }
    await queueSetupCardUpdate(transaction, row.id, update.content, update.state);
  });
}
