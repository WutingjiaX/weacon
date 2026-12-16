import 'server-only';
import { dispatchAction } from '../agents/registry';
import { getTask, getTaskForViewer } from './registry';
import { randomUUID } from 'node:crypto';
import { registerGroupSetupAction } from '../user-bot-gateway/group-initialization-store';
import { updateGroupWorktreeSetupCard } from '../user-bot-gateway/worktree-setup-card';

async function dispatch(ownerSsoId: string, taskId: string, type: string, payload: Record<string, unknown> = {}) {
  const task = await (type === 'task-automation-list' ? getTaskForViewer : getTask)(ownerSsoId, taskId);
  if (!task) throw new Error('任务不存在');
  const actionId = randomUUID();
  if (type === 'task-automation-retry' && await registerGroupSetupAction(taskId, actionId, type, { taskId, ...payload })) {
    return { task, actionId, result: { taskId, started: true, queued: true } };
  }
  const result = await dispatchAction(task.agent_id, { type, payload: { taskId, ...payload } }, { timeoutMs: 2 * 60 * 60 * 1000, actionId });
  const body = (result.body ?? {}) as { ok?: boolean; result?: unknown; error?: string };
  if (type === 'task-automation-retry' && result.status !== 504 && (!result.ok || body.ok !== true)) {
    await updateGroupWorktreeSetupCard(taskId, 'failed', { error: body.error || '初始化脚本重试被拒绝' }, { actionId, actionType: type });
  }
  if (!result.ok || body.ok !== true) throw new Error(body.error ?? `${type} failed`);
  return { task, actionId: result.actionId, result: body.result as Record<string, unknown> };
}

export async function rescanTaskAutomations(ownerSsoId: string, taskId: string): Promise<void> {
  await dispatch(ownerSsoId, taskId, 'task-automation-scan');
}

export async function retryTaskAutomation(ownerSsoId: string, taskId: string, keys: string | string[]): Promise<void> {
  const executionKeys = Array.isArray(keys) ? keys : [keys];
  const executionKey = executionKeys[0];
  if (!executionKey) throw new Error('缺少 Automation executionKey');
  await dispatch(ownerSsoId, taskId, 'task-automation-retry', { executionKey, executionKeys });
}

export async function listTaskAutomations(ownerSsoId: string, taskId: string): Promise<Record<string, unknown>> {
  const dispatched = await dispatch(ownerSsoId, taskId, 'task-automation-list');
  return dispatched.result;
}

export async function cancelTaskAutomation(ownerSsoId: string, taskId: string): Promise<boolean> {
  const dispatched = await dispatch(ownerSsoId, taskId, 'task-automation-cancel');
  return dispatched.result.cancelled === true;
}
