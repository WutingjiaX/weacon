import { authorizedDigitalEmployee } from './digital-employees';
import type { DigitalEmployeeGrant } from '../auth/digital-employees';
import 'server-only';

import { enqueueTaskArchiveJobInTransaction, releaseTaskArchiveJobAfterCard } from '../task-archive/registry';
import { startTaskArchiveRuntime } from '../task-archive/runtime';
import { executeWeacon, queryWeaconRows, queryOneWeaconRow, withWeaconTransaction } from '../rds';
import { ensureTaskArchiveSchema } from '../rds/schema';
import { decryptBotSecret, encryptBotSecret } from '../user-bots/credentials';
import type { GroupArchiveCardContent } from './cards';

interface ArchiveOutboxRow {
  id: number;
  bot_id: number;
  source_message_id: number | null;
  feishu_chat_id: string;
  sent_message_id: string | null;
  content_encrypted: string;
  status: string;
}

interface ArchiveTaskRow {
  task_id: string;
  owner_sso_id: string;
  name: string;
  devbox: string | null;
  archived_at: string | Date | null;
  archive_job_id: string | null;
}

function parseContent(encrypted: string): GroupArchiveCardContent {
  return JSON.parse(decryptBotSecret(encrypted)) as GroupArchiveCardContent;
}

async function scheduleCardUpdate(
  outboxId: number,
  content: GroupArchiveCardContent,
  state: 'processing' | 'conclusion' | 'error',
): Promise<void> {
  const encrypted = encryptBotSecret(JSON.stringify(content));
  await executeWeacon(
    `UPDATE weacon_user_bot_outbox
        SET pending_content_encrypted = IF(sent_message_id IS NULL AND status = 'sending', ?, NULL),
            pending_card_state = IF(sent_message_id IS NULL AND status = 'sending', ?, NULL),
            content_encrypted = IF(sent_message_id IS NULL AND status = 'sending', content_encrypted, ?),
            card_state = IF(sent_message_id IS NULL AND status = 'sending', card_state, ?),
            status = IF(sent_message_id IS NULL AND status = 'sending', status, 'pending'),
            next_attempt_at = IF(sent_message_id IS NULL AND status = 'sending', next_attempt_at, CURRENT_TIMESTAMP(3)),
            lease_expires_at = IF(sent_message_id IS NULL AND status = 'sending', lease_expires_at, NULL),
            error = NULL
      WHERE id = ? AND card_kind = 'group_archive'`,
    [encrypted, state, encrypted, state, outboxId],
  );
}

async function listRequirementTasks(requirementId: number): Promise<ArchiveTaskRow[]> {
  return queryWeaconRows<ArchiveTaskRow>(
    `SELECT task.task_id, task.owner_sso_id, task.name,
            COALESCE(agent.name, agent.hostname, task.agent_id) AS devbox,
            task.archived_at, task.archive_job_id
       FROM weacon_tasks task
       LEFT JOIN weacon_agents agent ON agent.agent_id = task.agent_id
      WHERE task.requirement_id = ?
        AND (agent.device_type = 'devbox' OR agent.agent_id IS NULL)
      ORDER BY task.created_at, task.task_id`,
    [requirementId],
  );
}

export async function prepareGroupArchiveCard(input: {
  messageId: number;
  botId: number;
  ownerSsoId: string;
  feishuChatId: string;
}): Promise<boolean> {
  const outbox = await queryOneWeaconRow<{ id: number; sent_message_id: string | null }>(
    `SELECT id, sent_message_id FROM weacon_user_bot_outbox
      WHERE bot_id = ? AND source_message_id = ? AND card_kind = 'group_archive'`,
    [input.botId, input.messageId],
  );
  if (!outbox) throw new Error('归档卡片不存在');
  // The searching acknowledgement is a product-visible state, not just an
  // implementation detail. Do not race past it before Feishu has accepted the
  // first version of the card.
  if (!outbox.sent_message_id) return false;
  try {
    const requirement = await queryOneWeaconRow<{ id: number; name: string }>(
      `SELECT requirement.id, requirement.name
         FROM weacon_requirements requirement
         JOIN weacon_user_bot_group_worktrees binding
           ON binding.requirement_id = requirement.id AND binding.bot_id = ?
        WHERE requirement.feishu_chat_id = ? AND binding.owner_sso_id = ?`,
      [input.botId, input.feishuChatId, input.ownerSsoId],
    );
    if (!requirement) throw new Error('没有找到当前群聊对应的平台需求');
    const tasks = await listRequirementTasks(requirement.id);
    await scheduleCardUpdate(outbox.id, {
      stage: 'ready',
      requirement,
      tasks: tasks.filter((task) => !task.archived_at).map((task) => ({
        taskId: task.task_id,
        name: task.name,
        devbox: task.devbox || '未知 DevBox',
        status: 'pending',
      })),
    }, 'conclusion');
  } catch (error) {
    await scheduleCardUpdate(outbox.id, {
      stage: 'error', tasks: [], error: error instanceof Error ? error.message : String(error),
    }, 'error');
  } finally {
    await executeWeacon(
      `UPDATE weacon_user_bot_messages SET status = 'succeeded', lease_expires_at = NULL
        WHERE id = ? AND status = 'processing'`,
      [input.messageId],
    );
  }
  return true;
}

export async function confirmGroupArchive(input: {
  botId: number;
  messageId: string;
  chatId: string;
  operatorOpenId: string;
  digitalEmployee?: DigitalEmployeeGrant | null;
}): Promise<'accepted' | 'ignored' | 'forbidden'> {
  await ensureTaskArchiveSchema();
  try {
    const result = await withWeaconTransaction(async (transaction) => {
      const row = await transaction.queryOne<ArchiveOutboxRow & { owner_open_id: string; owner_sso_id: string; team_id: number | null }>(
        `SELECT outbox.*, bot.owner_open_id, bot.owner_sso_id, bot.team_id
           FROM weacon_user_bot_outbox outbox
           JOIN weacon_user_bots bot ON bot.id = outbox.bot_id
          WHERE outbox.bot_id = ? AND outbox.sent_message_id = ? AND outbox.feishu_chat_id = ?
            AND outbox.card_kind = 'group_archive' FOR UPDATE`,
        [input.botId, input.messageId, input.chatId],
      );
      if (!row) return 'ignored' as const;
      const employee = input.digitalEmployee ? await authorizedDigitalEmployee(
        { ownerSsoId: row.owner_sso_id, teamId: row.team_id }, { sender_kind: 'user', digital_employee_json: input.digitalEmployee },
      ) : null;
      if (row.owner_open_id !== input.operatorOpenId && employee?.ownerSsoId !== row.owner_sso_id) return 'forbidden' as const;
      const content = parseContent(row.content_encrypted);
      if (content.stage !== 'ready' || content.tasks.length === 0) return 'ignored' as const;
      if (!content.requirement) throw new Error('归档卡片缺少需求信息');
      const taskIds = content.tasks.map((task) => task.taskId);
      const placeholders = taskIds.map(() => '?').join(',');
      const targets = await transaction.query<{ task_id: string; owner_sso_id: string }>(
        `SELECT task_id, owner_sso_id FROM weacon_tasks
          WHERE requirement_id = ? AND archived_at IS NULL AND task_id IN (${placeholders})
          FOR UPDATE`,
        [content.requirement.id, ...taskIds],
      );
      if (targets.length !== taskIds.length) throw new Error('需求关联的 Task 已发生变化，请重新发起 /archive');
      const tasksByOwner = new Map<string, string[]>();
      for (const target of targets) {
        const ownerTasks = tasksByOwner.get(target.owner_sso_id);
        if (ownerTasks) ownerTasks.push(target.task_id);
        else tasksByOwner.set(target.owner_sso_id, [target.task_id]);
      }
      const jobIds: string[] = [];
      for (const [ownerSsoId, ownerTaskIds] of [...tasksByOwner].sort(([left], [right]) => left.localeCompare(right))) {
        jobIds.push(await enqueueTaskArchiveJobInTransaction(
          transaction,
          ownerSsoId,
          ownerTaskIds,
          { waitForCard: true },
        ));
      }
      const next: GroupArchiveCardContent = {
        ...content,
        stage: 'archiving',
        jobIds,
        tasks: content.tasks.map((task) => ({ ...task, status: 'archiving' })),
      };
      await transaction.execute(
        `UPDATE weacon_user_bot_outbox
            SET content_encrypted = ?, card_state = 'processing', status = 'pending',
                next_attempt_at = CURRENT_TIMESTAMP(3), lease_expires_at = NULL, error = NULL
          WHERE id = ? AND card_kind = 'group_archive'`,
        [encryptBotSecret(JSON.stringify(next)), row.id],
      );
      return 'accepted' as const;
    });
    if (result === 'accepted') startTaskArchiveRuntime();
    return result;
  } catch (error) {
    const row = await queryOneWeaconRow<ArchiveOutboxRow>(
      `SELECT * FROM weacon_user_bot_outbox
        WHERE bot_id = ? AND sent_message_id = ? AND feishu_chat_id = ?
          AND card_kind = 'group_archive'`,
      [input.botId, input.messageId, input.chatId],
    );
    if (row) {
      const content = parseContent(row.content_encrypted);
      if (content.stage === 'ready') {
        await scheduleCardUpdate(row.id, {
          ...content,
          stage: 'error',
          error: error instanceof Error ? error.message : String(error),
          tasks: content.tasks.map((task) => ({ ...task, status: 'failed' })),
        }, 'error');
      }
    }
    return 'accepted';
  }
}

export async function refreshGroupArchiveCards(): Promise<number> {
  const rows = await queryWeaconRows<ArchiveOutboxRow & { owner_sso_id: string }>(
    `SELECT outbox.*, bot.owner_sso_id
       FROM weacon_user_bot_outbox outbox
       JOIN weacon_user_bots bot ON bot.id = outbox.bot_id
      WHERE outbox.card_kind = 'group_archive' AND outbox.card_state = 'processing'
        AND outbox.sent_message_id IS NOT NULL`,
  );
  let changed = 0;
  for (const row of rows) {
    const content = parseContent(row.content_encrypted);
    if (content.stage !== 'archiving' || !content.jobIds?.length || !content.requirement) continue;
    const jobPlaceholders = content.jobIds.map(() => '?').join(',');
    const [jobs, currentTasks] = await Promise.all([
      queryWeaconRows<{ job_id: string; owner_sso_id: string; status: string; error: string | null }>(
        `SELECT job_id, owner_sso_id, status, error FROM weacon_task_archive_jobs
          WHERE job_id IN (${jobPlaceholders})`,
        content.jobIds,
      ),
      listRequirementTasks(content.requirement.id),
    ]);
    if (jobs.length !== content.jobIds.length) continue;
    if (jobs.some((job) => job.status === 'waiting_card')) {
      if (row.status !== 'waiting_result') continue;
      await Promise.all(jobs.map((job) => (
        job.status === 'waiting_card'
          ? releaseTaskArchiveJobAfterCard(job.job_id, job.owner_sso_id)
          : Promise.resolve(false)
      )));
      continue;
    }
    const failedJobs = jobs.filter((job) => job.status === 'failed');
    const allDone = jobs.every((job) => job.status === 'done');
    const allTerminal = jobs.every((job) => job.status === 'done' || job.status === 'failed');
    const jobsByOwner = new Map(jobs.map((job) => [job.owner_sso_id, job]));
    const current = new Map(currentTasks.map((task) => [task.task_id, task]));
    const tasks = content.tasks.map((task) => {
      const currentTask = current.get(task.taskId);
      return {
        ...task,
        status: currentTask?.archived_at ? 'archived' as const
          : currentTask && jobsByOwner.get(currentTask.owner_sso_id)?.status === 'failed'
            ? 'failed' as const : 'archiving' as const,
      };
    });
    const next = allDone
      ? { ...content, stage: 'complete' as const, tasks }
      : allTerminal && failedJobs.length > 0
        ? { ...content, stage: 'error' as const, tasks,
            error: failedJobs.map((job) => job.error || '任务归档失败').join('\n') }
        : { ...content, tasks };
    if (JSON.stringify(next) === JSON.stringify(content)) continue;
    await scheduleCardUpdate(row.id, next, allDone ? 'conclusion' : allTerminal && failedJobs.length > 0 ? 'error' : 'processing');
    changed += 1;
  }
  return changed;
}
