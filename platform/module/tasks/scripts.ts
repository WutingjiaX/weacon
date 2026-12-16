import 'server-only';
import { dispatchAction, recordActionOutcome } from '../agents/registry';
import { getTask, getTaskForViewer } from './registry';

export type TaskScriptOperation = 'list' | 'start' | 'stop' | 'restart' | 'logs';

function actionType(operation: TaskScriptOperation): string {
  return `task-script-${operation}`;
}

export async function dispatchTaskScript(
  ownerSsoId: string,
  taskId: string,
  operation: TaskScriptOperation,
  payload: Record<string, unknown> = {},
): Promise<unknown> {
  const task = await (operation === 'list' || operation === 'logs' ? getTaskForViewer : getTask)(ownerSsoId, taskId);
  if (!task) throw new Error('任务不存在');
  if (task.workspace_kind === 'local') throw new (await import('../local-chats/access')).LocalChatReadOnlyError();
  const dispatch = await dispatchAction(task.agent_id, {
    type: actionType(operation),
    payload: { ...payload, taskId: task.task_id },
  }, { timeoutMs: operation === 'stop' || operation === 'restart' ? 75_000 : 15_000 });
  const body = (dispatch.body ?? {}) as { ok?: boolean; result?: unknown; error?: string };
  const ok = dispatch.ok && body.ok === true;
  if (operation === 'start' || operation === 'stop' || operation === 'restart') {
    await recordActionOutcome({
      agentId: task.agent_id,
      actionId: dispatch.actionId,
      actionType: actionType(operation),
      ok,
      payload: {
        taskId: task.task_id,
        repoName: payload.repoName,
        scriptId: payload.scriptId,
        ...body.result as object,
      },
      error: body.error ?? (dispatch.ok ? undefined : `dispatch failed (status ${dispatch.status})`),
    });
  }
  if (!ok) {
    throw new Error(body.error ?? `${actionType(operation)} failed (status ${dispatch.status})`);
  }
  return body.result;
}
