import 'server-only';

import { randomUUID } from 'node:crypto';
import type { SessionIdentity } from '../auth';
import { DevboxAccessError, requireDevboxUse } from '../agents/access';
import { getAgent } from '../agents/registry';
import { getDefaultDevboxAgentId } from '../auth/user-settings';
import { getUserBySsoId } from '../auth/users';
import { queryOneWeaconRow, withWeaconTransaction } from '../rds';
import { ensureScheduledTaskTriggerSchema } from '../rds/schema';
import { getTask } from '../tasks/registry';
import { isChatProvider } from '../tasks/providers';
import { blockingSetupFailure } from '../tasks/setup-readiness';
import { resolveWritableRequirementForTask } from '../teams';
import { getScheduledTask, type ScheduledTaskRow, type ScheduledTaskRunRow } from './registry';

export class ScheduledTaskTriggerError extends Error {
  constructor(readonly status: number, message: string, readonly runId?: string) {
    super(message);
    this.name = 'ScheduledTaskTriggerError';
  }
}

export function validateTriggerRequestId(value: unknown): string {
  if (typeof value !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)) {
    throw new ScheduledTaskTriggerError(400, 'requestId 必须是 UUID');
  }
  return value.toLowerCase();
}

async function validateExecutionTarget(identity: SessionIdentity, schedule: ScheduledTaskRow): Promise<void> {
  if (!schedule.prompt?.trim()) throw new ScheduledTaskTriggerError(400, '请先保存完整的 Prompt 和执行目标');
  let agentId = schedule.agent_id;
  let provider = schedule.provider;
  if (schedule.target_type === 'requirement') {
    if (!schedule.team_id || !schedule.requirement_id) throw new ScheduledTaskTriggerError(400, '请先保存目标需求');
    const owner = await getUserBySsoId(identity.ssoId);
    const actorIds = [...new Set([identity.ssoId, owner?.email].filter((id): id is string => Boolean(id)))];
    const requirement = await resolveWritableRequirementForTask(schedule.requirement_id, actorIds)
      .catch(() => { throw new ScheduledTaskTriggerError(400, '目标需求已不存在或不可访问'); });
    if (requirement.team_id !== schedule.team_id) throw new ScheduledTaskTriggerError(400, '目标需求已不属于配置的团队');
    agentId = await getDefaultDevboxAgentId(identity.ssoId);
    const agent = agentId ? await getAgent(agentId) : null;
    provider = isChatProvider(agent?.default_ai_agent_provider) ? agent.default_ai_agent_provider : null;
    if (!agent || agent.owner_sso_id !== identity.ssoId) throw new ScheduledTaskTriggerError(400, '请先配置可用的默认 DevBox');
  } else {
    if (!agentId || !schedule.task_id || !provider) throw new ScheduledTaskTriggerError(400, '请先保存完整的 DevBox、任务和 Agent');
    const task = await getTask(identity.ssoId, schedule.task_id);
    if (!task || task.agent_id !== agentId || task.archived_at || task.status === 'deleting' || task.status === 'delete_failed') {
      throw new ScheduledTaskTriggerError(400, '目标任务不存在、已归档或正在删除');
    }
    if (task.worktree_status !== 'ready') throw new ScheduledTaskTriggerError(400, '目标任务工作区尚未就绪');
    const failure = blockingSetupFailure(task);
    if (failure) throw new ScheduledTaskTriggerError(400, failure.error);
  }
  if (!agentId || !provider) throw new ScheduledTaskTriggerError(400, '请先配置可用的 DevBox 和默认 AI Agent');
  await requireDevboxUse(agentId, identity).catch((error: unknown) => {
    if (error instanceof DevboxAccessError) throw new ScheduledTaskTriggerError(403, error.message);
    throw error;
  });
  // Runtime repeats target checks; dispatch reports unavailable providers or transports.
}

export interface TriggeredScheduledRun {
  runId: string;
  status: ScheduledTaskRunRow['status'];
  scheduleId: string;
  requestId: string;
}

function executionSignature(schedule: ScheduledTaskRow): string {
  return JSON.stringify([
    schedule.name, schedule.prompt, schedule.target_type, schedule.team_id, schedule.requirement_id,
    schedule.agent_id, schedule.task_id, schedule.provider, schedule.follower_sso_ids, schedule.polltask_id,
  ]);
}

export async function triggerScheduledTask(identity: SessionIdentity, scheduleId: string, rawRequestId: unknown): Promise<TriggeredScheduledRun> {
  const requestId = validateTriggerRequestId(rawRequestId);
  await ensureScheduledTaskTriggerSchema();
  const prepared = await getScheduledTask(identity.ssoId, scheduleId);
  if (!prepared) throw new ScheduledTaskTriggerError(404, '定时任务不存在');
  const previous = await queryOneWeaconRow<ScheduledTaskRunRow>(
    'SELECT run_id, status FROM weacon_scheduled_task_manual_runs WHERE schedule_id = ? AND trigger_request_id = ?',
    [scheduleId, requestId],
  );
  if (previous) return { runId: previous.run_id, status: previous.status, scheduleId, requestId };
  // All pool-backed validation finishes before taking a transaction connection.
  await validateExecutionTarget(identity, prepared);
  return withWeaconTransaction(async (transaction) => {
    const schedule = await transaction.queryOne<ScheduledTaskRow>(
      'SELECT * FROM weacon_scheduled_tasks WHERE schedule_id = ? AND owner_sso_id = ? AND deleted_at IS NULL FOR UPDATE',
      [scheduleId, identity.ssoId],
    );
    if (!schedule) throw new ScheduledTaskTriggerError(404, '定时任务不存在');
    // Check retries before mutable configuration or availability checks.
    const existing = await transaction.queryOne<ScheduledTaskRunRow>(
      'SELECT run_id, status FROM weacon_scheduled_task_manual_runs WHERE schedule_id = ? AND trigger_request_id = ?',
      [scheduleId, requestId],
    );
    if (existing) return { runId: existing.run_id, status: existing.status, scheduleId, requestId };
    const active = await transaction.queryOne<ScheduledTaskRunRow>(
      `SELECT run_id, status FROM weacon_scheduled_task_manual_runs
        WHERE schedule_id = ?
          AND status IN ('queued', 'preparing', 'dispatching', 'running', 'unknown') LIMIT 1`,
      [scheduleId],
    );
    if (active) throw new ScheduledTaskTriggerError(409, '已有未结束的手动运行，请查看执行历史', active.run_id);
    if (executionSignature(schedule) !== executionSignature(prepared)) {
      throw new ScheduledTaskTriggerError(409, '配置在校验期间已更改，请刷新后重试');
    }
    const runId = randomUUID();
    const snapshot = { ...schedule, trigger_source: 'manual' as const };
    await transaction.execute(
      `INSERT INTO weacon_scheduled_task_manual_runs
         (run_id, schedule_id, owner_sso_id, scheduled_for, trigger_request_id,
          misfire, status, chat_id, task_id, action_id, config_json)
       VALUES (?, ?, ?, UTC_TIMESTAMP(3), ?, 0, 'queued', ?, ?, ?, ?)`,
      [runId, scheduleId, identity.ssoId, requestId, randomUUID(), schedule.task_id, randomUUID(), JSON.stringify(snapshot)],
    );
    return { runId, status: 'queued', scheduleId, requestId };
  });
}
