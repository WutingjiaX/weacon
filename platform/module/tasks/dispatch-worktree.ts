import 'server-only';

import { dispatchAction } from '../agents/registry';
import { analyticsEventId, recordAnalyticsBestEffort } from '../analytics/events';
import type { materializeTeamRepositoryConfigs } from '../team-repositories';
import { updateTaskStatus, type TaskRepoSpec } from './registry';

/** The Task has been persisted. Only a definitive rejection may supersede the callback. */
export async function dispatchWorktreeCreation(input: {
  taskId: string; agentId: string; actionId: string; featureId?: string; repos: TaskRepoSpec[];
  managedConfigs: Awaited<ReturnType<typeof materializeTeamRepositoryConfigs>>;
  analyticsId: string; actorSsoId: string; teamId?: number; requirementId?: number;
}) {
  const { taskId, agentId, actionId, featureId, repos, managedConfigs, analyticsId, actorSsoId, teamId, requirementId } = input;
  const analyticsBase = { actorSsoId, correlationId: analyticsId };
  const dispatch = await dispatchAction(agentId, {
    type: 'task-create',
    payload: { taskId, featureId, repos, managedConfigs },
  }, { actionId });

  // A transport timeout does not cancel an action already received by the
  // agent. Keep that indeterminate task in `creating` so its eventual
  // callback can settle it, instead of briefly/incorrectly marking it failed.
  // Other failures are definitive rejections for which no callback follows.
  if (!dispatch.ok && dispatch.status !== 504) {
    await updateTaskStatus(taskId, 'failed').catch(() => {});
    await recordAnalyticsBestEffort({
      eventId: analyticsEventId('task_create_failed', analyticsId), eventName: 'task_create_failed', eventSource: 'server',
      ...analyticsBase, teamId: teamId ?? null, entityType: 'task', entityId: taskId, result: 'failure', errorCode: `dispatch_${dispatch.status}`,
      properties: { failure_stage: 'dispatch' },
    });
  } else if (dispatch.ok) {
    await recordAnalyticsBestEffort({
      eventId: analyticsEventId('task_created', analyticsId), eventName: 'task_created', eventSource: 'server',
      ...analyticsBase, teamId: teamId ?? null, entityType: 'task', entityId: taskId, result: 'success',
      properties: { task_id: taskId, repo_count: repos.length, has_requirement: Boolean(requirementId) },
    });
  }
  return dispatch;
}
