import 'server-only';
import { randomUUID } from 'node:crypto';
import {
  executeWeacon as execute,
  queryWeaconRows as query,
  withWeaconTransaction,
  type WeaconTransaction,
} from '../rds';
import { ensureTaskArchiveSchema } from '../rds/schema';

export interface TaskArchiveJob {
  job_id: string;
  owner_sso_id: string;
  task_ids: string[] | string;
  status: string;
}

function placeholders(values: unknown[]): string {
  return values.map(() => '?').join(', ');
}

export async function enqueueTaskArchiveJob(
  ownerSsoId: string,
  taskIds: string[],
  options: { waitForCard?: boolean } = {},
): Promise<string> {
  await ensureTaskArchiveSchema();
  return withWeaconTransaction((transaction) => enqueueTaskArchiveJobInTransaction(
    transaction,
    ownerSsoId,
    taskIds,
    options,
  ));
}

export async function enqueueTaskArchiveJobInTransaction(
  transaction: WeaconTransaction,
  ownerSsoId: string,
  taskIds: string[],
  options: { waitForCard?: boolean } = {},
): Promise<string> {
  const jobId = randomUUID();
  const rows = await transaction.query<{ task_id: string }>(
    `SELECT task_id FROM weacon_tasks
      WHERE owner_sso_id = ? AND workspace_kind <> 'local' AND archived_at IS NULL AND archive_job_id IS NULL
        AND task_id IN (${placeholders(taskIds)})
      FOR UPDATE`,
    [ownerSsoId, ...taskIds],
  );
  if (rows.length !== taskIds.length) throw new Error('包含不存在或无权访问的任务');
  await (await import('../desktop/workspace-guard')).assertDesktopWorkspacesIdle(transaction, taskIds);
  await transaction.execute(
    `UPDATE weacon_tasks SET archive_job_id = ?
      WHERE owner_sso_id = ? AND task_id IN (${placeholders(taskIds)})`,
    [jobId, ownerSsoId, ...taskIds],
  );
  await transaction.execute(
    `INSERT INTO weacon_task_archive_jobs
      (job_id, owner_sso_id, task_ids, archived, status)
     VALUES (?, ?, ?, ?, ?)`,
    [jobId, ownerSsoId, JSON.stringify(taskIds), 1,
      options.waitForCard ? 'waiting_card' : 'queued'],
  );
  return jobId;
}

export async function releaseTaskArchiveJobAfterCard(jobId: string, ownerSsoId: string): Promise<boolean> {
  const result = await execute(
    `UPDATE weacon_task_archive_jobs SET status = 'queued', error = NULL
      WHERE job_id = ? AND owner_sso_id = ? AND status = 'waiting_card'`,
    [jobId, ownerSsoId],
  );
  return result.affectedRows === 1;
}

export async function recoverTaskArchiveJobs(): Promise<void> {
  await ensureTaskArchiveSchema();
  await execute(
    `UPDATE weacon_task_archive_jobs SET status = 'queued', error = 'worker lease expired'
      WHERE status = 'running' AND updated_at < DATE_SUB(CURRENT_TIMESTAMP(3), INTERVAL 15 MINUTE)`,
  );
  await withWeaconTransaction(async (transaction) => {
    const stale = await transaction.query<{ job_id: string; owner_sso_id: string }>(
      `SELECT job_id, owner_sso_id FROM weacon_task_archive_jobs
        WHERE status = 'waiting_card'
          AND updated_at < DATE_SUB(CURRENT_TIMESTAMP(3), INTERVAL 15 MINUTE)
        FOR UPDATE`,
    );
    for (const job of stale) {
      await transaction.execute(
        'UPDATE weacon_tasks SET archive_job_id = NULL WHERE owner_sso_id = ? AND archive_job_id = ?',
        [job.owner_sso_id, job.job_id],
      );
      await transaction.execute(
        `UPDATE weacon_task_archive_jobs SET status = 'failed', error = ?
          WHERE job_id = ? AND status = 'waiting_card'`,
        ['归档状态卡片未能及时送达，任务尚未归档，请重新发起 /archive', job.job_id],
      );
    }
  });
}

export async function claimTaskArchiveJob(): Promise<TaskArchiveJob | null> {
  await ensureTaskArchiveSchema();
  return withWeaconTransaction(async (transaction) => {
    const jobs = await transaction.query<TaskArchiveJob>(
      `SELECT job_id, owner_sso_id, task_ids, status
         FROM weacon_task_archive_jobs
        WHERE status = 'queued'
        ORDER BY created_at, job_id
        LIMIT 1 FOR UPDATE`,
    );
    const job = jobs[0];
    if (!job) return null;
    const changed = await transaction.execute(
      `UPDATE weacon_task_archive_jobs SET status = 'running', error = NULL WHERE job_id = ? AND status = 'queued'`,
      [job.job_id],
    );
    return changed.affectedRows === 1 ? job : null;
  });
}

export async function completeArchivedTask(
  job: TaskArchiveJob,
  taskId: string,
  commits: Array<{ name: string; targetPath: string; commit: string }>,
): Promise<boolean> {
  const result = await execute(
    `UPDATE weacon_tasks
        SET archived_at = CURRENT_TIMESTAMP(3), archived_worktree_commits = ?
      WHERE task_id = ? AND owner_sso_id = ? AND archive_job_id = ?`,
    [JSON.stringify(commits), taskId, job.owner_sso_id, job.job_id],
  );
  return result.affectedRows === 1;
}

export async function completeTaskArchiveJob(job: TaskArchiveJob, archivedCount: number): Promise<void> {
  const taskIds = Array.isArray(job.task_ids) ? job.task_ids : JSON.parse(job.task_ids) as string[];
  await withWeaconTransaction(async (transaction) => {
    await transaction.execute(
      'UPDATE weacon_tasks SET archive_job_id = NULL WHERE owner_sso_id = ? AND archive_job_id = ?',
      [job.owner_sso_id, job.job_id],
    );
    await transaction.execute(
      `UPDATE weacon_task_archive_jobs SET status = 'done', error = NULL WHERE job_id = ?`,
      [job.job_id],
    );
    if (archivedCount > 0) {
      const title = taskIds.length > 1 ? `${archivedCount} 个任务批量归档成功` : '任务归档成功';
      await transaction.execute(
        `INSERT INTO weacon_notifications
          (owner_sso_id, action_id, action_type, stage, title, content, ok, callback_id)
         VALUES (?, ?, 'task-archive', 'done', ?, ?, 1, NULL)`,
        [job.owner_sso_id, job.job_id, title, `已保存 commit 并释放 ${archivedCount} 个任务的 worktree`],
      );
    }
  });
}

export async function failTaskArchiveJob(job: TaskArchiveJob, error: string, archivedCount: number): Promise<void> {
  await withWeaconTransaction(async (transaction) => {
    await transaction.execute(
      'UPDATE weacon_tasks SET archive_job_id = NULL WHERE owner_sso_id = ? AND archive_job_id = ?',
      [job.owner_sso_id, job.job_id],
    );
    await transaction.execute(
      `UPDATE weacon_task_archive_jobs SET status = 'failed', error = ? WHERE job_id = ?`,
      [error.slice(0, 16_000), job.job_id],
    );
    await transaction.execute(
      `INSERT INTO weacon_notifications
        (owner_sso_id, action_id, action_type, stage, title, content, ok, callback_id)
       SELECT ?, ?, 'task-archive', 'failed', '任务归档操作失败', ?, 0, NULL
        WHERE NOT EXISTS (SELECT 1 FROM weacon_notifications WHERE action_id = ? AND stage = 'failed')`,
      [
        job.owner_sso_id,
        job.job_id,
        `${archivedCount > 0 ? `已完成 ${archivedCount} 个任务；` : ''}${error}`.slice(0, 16_000),
        job.job_id,
      ],
    );
  });
}

export async function listQueuedTaskArchiveJobs(): Promise<TaskArchiveJob[]> {
  await ensureTaskArchiveSchema();
  return query<TaskArchiveJob>(
    `SELECT job_id, owner_sso_id, task_ids, status
       FROM weacon_task_archive_jobs WHERE status = 'queued' ORDER BY created_at, job_id LIMIT 100`,
  );
}
