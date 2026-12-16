import 'server-only';

import { randomUUID } from 'node:crypto';
import { dispatchAction, getTaskCreatePayload } from '../agents/registry';
import { isTaskCreateRetrySchemaReady } from '../rds/schema';
import { claimTaskCreateRetry, rejectTaskCreateRetry, type TaskRow } from './registry';
import { registerGroupSetupAction, storedGroupCreatePayload } from '../user-bot-gateway/group-initialization-store';
import { updateGroupWorktreeSetupCard } from '../user-bot-gateway/worktree-setup-card';

export type TaskCreateRetryResult =
  | { accepted: true; actionId: string; outcomeUnknown: boolean }
  | { accepted: false; actionId?: string; status: number; error: string };

export async function retryFailedTaskCreate(taskId: string): Promise<TaskCreateRetryResult> {
  try {
    if (!(await isTaskCreateRetrySchemaReady())) {
      return { accepted: false, status: 503, error: '任务创建重试将在数据库迁移完成后开放' };
    }
  } catch {
    return { accepted: false, status: 503, error: '暂时无法确认任务创建重试能力，请稍后再试' };
  }
  const actionId = randomUUID();
  let task: TaskRow | null = null;
  try {
    const originalPayload = await storedGroupCreatePayload(taskId) ?? await getTaskCreatePayload(taskId);
    if (await registerGroupSetupAction(taskId, actionId, 'task-create', { managedConfigs: originalPayload?.managedConfigs })) {
      return { accepted: true, actionId, outcomeUnknown: false };
    }
    task = await claimTaskCreateRetry(taskId, actionId);
    if (!task) return { accepted: false, status: 409, error: '仅未归档且 worktree 创建失败的任务可以重试' };
    const dispatch = await dispatchAction(task.agent_id, {
      type: 'task-create',
      payload: {
        taskId: task.task_id,
        featureId: task.feature_id || undefined,
        workspaceKind: task.workspace_kind,
        repos: task.repos,
        managedConfigs: originalPayload?.managedConfigs,
        retry: true,
      },
    }, { actionId });
    if (dispatch.status !== 504 && (!dispatch.ok || (dispatch.body as { ok?: boolean } | null)?.ok === false)) {
      const error = (dispatch.body as { error?: string } | null)?.error || '重试派发失败';
      await rejectTaskCreateRetry(task.task_id, actionId, error);
      await updateGroupWorktreeSetupCard(task.task_id, 'failed', { error }, { actionId, actionType: 'task-create' });
      return { accepted: false, actionId, status: dispatch.status || 502, error };
    }
    return { accepted: true, actionId, outcomeUnknown: dispatch.status === 504 };
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    if (task) {
      await rejectTaskCreateRetry(task.task_id, actionId, detail).catch(() => undefined);
      await updateGroupWorktreeSetupCard(task.task_id, 'failed', { error: detail }, { actionId, actionType: 'task-create' }).catch(() => undefined);
    }
    return { accepted: false, actionId, status: 500, error: detail };
  }
}
