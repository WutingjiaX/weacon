import 'server-only';

import { randomUUID } from 'node:crypto';
import { executeWeacon as execute, queryWeaconRows as query, queryOneWeaconRow as queryOne, withWeaconTransaction } from '../rds';
import { ensureWeaconSchema, scheduledTaskIntervalSchemaAvailable } from '../rds/schema';
import { getUserBySsoId } from '../auth/users';
import type { SessionIdentity } from '../auth';
import { requireDevboxUse } from '../agents/access';
import type { ChatProvider } from '../tasks/providers';
import { currentMinute, databaseUtc, firstScheduledRun, latestIntervalRun, nextScheduledRun, type ScheduleFrequency, type ScheduleTiming } from './time';
import { listScheduledRuns, queryScheduledRun, updateScheduledRun, updateAllScheduledRuns } from './run-storage';

export type { ScheduleFrequency } from './time';

export interface ScheduledTaskRow {
  trigger_source?: 'scheduled' | 'manual';
  schedule_id: string;
  request_id?: string | null;
  polltask_id: string | null;
  owner_sso_id: string;
  name: string;
  enabled: number | boolean;
  target_type: 'task' | 'requirement';
  team_id: number | null;
  requirement_id: number | null;
  agent_id: string | null;
  task_id: string | null;
  provider: ChatProvider | null;
  prompt: string | null;
  follower_sso_ids: string[] | string | null;
  frequency: ScheduleFrequency;
  weekday: number | null;
  time_of_day: string;
  timezone: string;
  run_once_at: string | Date | null;
  once_consumed_at: string | Date | null;
  interval_start_at?: string | Date | null;
  interval_minutes?: number | null;
  interval_end_at?: string | Date | null;
  interval_next_run_at?: string | Date | null;
  next_run_at: string | Date | null;
  created_at: string;
  updated_at: string;
  deleted_at: string | null;
}

export interface ScheduledTaskRunRow {
  trigger_request_id?: string | null;
  trigger_source?: 'scheduled' | 'manual';
  run_id: string;
  schedule_id: string;
  scheduled_for: string;
  status: 'queued' | 'preparing' | 'dispatching' | 'running' | 'succeeded' | 'failed' | 'unknown';
  chat_id: string | null;
  chat_created: number | boolean;
  misfire: number | boolean;
  task_id: string | null;
  action_id: string;
  config_json?: ScheduledTaskRow | string;
  error: string | null;
  created_at: string;
}

export interface ScheduledTaskUpdate extends ScheduleTiming {
  polltaskId?: string | null;
  name: string;
  enabled: boolean;
  targetType: 'task' | 'requirement';
  teamId: number | null;
  requirementId: number | null;
  agentId: string | null;
  taskId: string | null;
  provider: ChatProvider | null;
  prompt: string;
  followerSsoIds: string[];
  runOnceAt: Date | null;
}

export class ScheduledTaskIdempotencyConflictError extends Error {
  constructor() {
    super('request ID 已用于不同的定时任务配置');
    this.name = 'ScheduledTaskIdempotencyConflictError';
  }
}

function matchesScheduledTaskRequest(row: ScheduledTaskRow, input: ScheduledTaskUpdate): boolean {
  return row.name === input.name
    && row.polltask_id === (input.polltaskId ?? null)
    && row.agent_id === input.agentId
    && row.task_id === input.taskId
    && row.provider === input.provider
    && row.prompt === input.prompt.trim()
    && row.frequency === input.frequency
    && row.weekday === (input.frequency === 'weekly' ? input.weekday : null)
    && row.time_of_day === input.timeOfDay
    && (databaseUtc(row.run_once_at ?? '')?.getTime() ?? null) === (input.runOnceAt?.getTime() ?? null)
    && (input.frequency !== 'interval' || sameIntervalTiming(row, input));
}

function sameIntervalTiming(row: ScheduledTaskRow, input: ScheduleTiming): boolean {
  const utc = (value: string | Date | null | undefined) => databaseUtc(value ?? '')?.getTime();
  return (input.intervalStartAt === 'now' || utc(row.interval_start_at) === utc(input.intervalStartAt))
    && row.interval_minutes === input.intervalMinutes
    && utc(row.interval_end_at) === utc(input.intervalEndAt);
}

export function scheduleTiming(row: ScheduledTaskRow): ScheduleTiming {
  return {
    frequency: row.frequency, weekday: row.weekday, timeOfDay: row.time_of_day,
    runOnceAt: row.run_once_at, intervalStartAt: row.interval_start_at,
    intervalMinutes: row.interval_minutes, intervalEndAt: row.interval_end_at,
  };
}

function scheduleCursor(row: ScheduledTaskRow) {
  return row.frequency === 'interval' ? row.interval_next_run_at ?? null : row.next_run_at;
}

function withNextRun(row: ScheduledTaskRow | null): ScheduledTaskRow | null {
  return row?.frequency === 'interval' ? { ...row, next_run_at: row.enabled ? scheduleCursor(row) : null } : row;
}

async function ensureIntervalSupport(frequency: ScheduleFrequency) {
  if (frequency === 'interval' && !await scheduledTaskIntervalSchemaAvailable()) {
    throw new Error('间隔定时任务需要 Weacon schema migration 080');
  }
}

function normalizedFollowers(value: ScheduledTaskRow['follower_sso_ids']): string[] {
  if (Array.isArray(value)) return value;
  if (typeof value !== 'string') return [];
  try { const parsed = JSON.parse(value) as unknown; return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === 'string') : []; }
  catch { return []; }
}

async function validateTarget(identity: SessionIdentity, input: ScheduledTaskUpdate): Promise<void> {
  const ownerSsoId = identity.ssoId;
  const owner = await getUserBySsoId(ownerSsoId);
  const actorIds = [...new Set([ownerSsoId, owner?.email].filter((item): item is string => Boolean(item)))];
  if (input.targetType === 'requirement') {
    if (!input.teamId || !input.requirementId) throw new Error('请选择需求');
    const allowed = await queryOne<{ valid: number }>(
      `SELECT 1 AS valid FROM weacon_requirements r
         JOIN weacon_team_members tm ON tm.team_id = r.team_id
        WHERE r.id = ? AND r.team_id = ? AND r.deleted_at IS NULL AND tm.user_id IN (${actorIds.map(() => '?').join(',')})`,
      [input.requirementId, input.teamId, ...actorIds],
    );
    if (!allowed) throw new Error('所选需求不存在或不属于当前团队');
  }
  if (input.followerSsoIds.length) {
    if (!input.teamId) throw new Error('关注人必须来自当前团队');
    if (input.followerSsoIds.some((id) => actorIds.includes(id))) throw new Error('发起人无需重复添加为关注人');
    const placeholders = input.followerSsoIds.map(() => '?').join(',');
    const rows = await query<{ user_id: string }>(
      `SELECT user_id FROM weacon_team_members WHERE team_id = ? AND user_id IN (${placeholders})`,
      [input.teamId, ...input.followerSsoIds],
    );
    if (rows.length !== new Set(input.followerSsoIds).size) throw new Error('关注人必须来自当前团队');
  }
}

export async function listScheduledTasks(ownerSsoId: string): Promise<ScheduledTaskRow[]> {
  await ensureWeaconSchema();
  const rows = await query<ScheduledTaskRow>(
    `SELECT * FROM weacon_scheduled_tasks WHERE owner_sso_id = ? AND deleted_at IS NULL ORDER BY created_at DESC, id DESC`,
    [ownerSsoId],
  );
  return rows.map((row) => withNextRun(row)!);
}

export async function getScheduledTask(ownerSsoId: string, scheduleId: string): Promise<ScheduledTaskRow | null> {
  await ensureWeaconSchema();
  return withNextRun(await queryOne<ScheduledTaskRow>(
    'SELECT * FROM weacon_scheduled_tasks WHERE schedule_id = ? AND owner_sso_id = ? AND deleted_at IS NULL',
    [scheduleId, ownerSsoId],
  ));
}

export async function getScheduledTaskByRequestId(ownerSsoId: string, requestId: string): Promise<ScheduledTaskRow | null> {
  await ensureWeaconSchema();
  return queryOne<ScheduledTaskRow>(
    'SELECT * FROM weacon_scheduled_tasks WHERE request_id = ? AND owner_sso_id = ?',
    [requestId, ownerSsoId],
  );
}

export async function createScheduledTask(ownerSsoId: string, name: string): Promise<ScheduledTaskRow> {
  const scheduleId = randomUUID();
  await execute(
    `INSERT INTO weacon_scheduled_tasks (schedule_id, owner_sso_id, name) VALUES (?, ?, ?)`,
    [scheduleId, ownerSsoId, name],
  );
  return (await getScheduledTask(ownerSsoId, scheduleId))!;
}

export async function createConfiguredScheduledTask(
  ownerSsoId: string,
  requestId: string,
  input: ScheduledTaskUpdate,
): Promise<ScheduledTaskRow> {
  if (!input.agentId || !input.taskId || !input.provider || !input.prompt.trim()) {
    throw new Error('创建定时任务需要完整的 DevBox、任务、Agent 和 Prompt');
  }
  await ensureIntervalSupport(input.frequency);
  const scheduleId = randomUUID();
  return withWeaconTransaction(async (transaction) => {
    const existing = await transaction.queryOne<ScheduledTaskRow>(
      'SELECT * FROM weacon_scheduled_tasks WHERE request_id = ? AND owner_sso_id = ?',
      [requestId, ownerSsoId],
    );
    if (existing) {
      if (!matchesScheduledTaskRequest(existing, input)) throw new ScheduledTaskIdempotencyConflictError();
      return withNextRun(existing)!;
    }
    if (input.frequency === 'once' && (!input.runOnceAt || input.runOnceAt <= new Date())) {
      throw new Error('请选择未来的一次性执行时间');
    }
    const agent = await transaction.queryOne<{ valid: number }>(
      'SELECT 1 AS valid FROM weacon_agents WHERE owner_sso_id = ? AND agent_id = ?',
      [ownerSsoId, input.agentId],
    );
    if (!agent) throw new Error('当前 DevBox 不属于任务所有者');
    const task = await transaction.queryOne<{ agent_id: string; workspace_kind?: string }>(
      'SELECT agent_id, workspace_kind FROM weacon_tasks WHERE owner_sso_id = ? AND task_id = ?',
      [ownerSsoId, input.taskId],
    );
    if (!task || task.agent_id !== input.agentId) throw new Error('当前任务不属于该用户或 DevBox');
    if (task.workspace_kind === 'local') throw new Error('本地任务由终端管理，不能作为定时执行目标');
    const isInterval = input.frequency === 'interval';
    const now = new Date();
    const intervalStartAt = input.intervalStartAt === 'now' ? currentMinute(now) : input.intervalStartAt;
    const nextRunAt = isInterval ? firstScheduledRun({ ...input, intervalStartAt }, now) : nextScheduledRun(input);
    if (isInterval && !nextRunAt) throw new Error('间隔规则已无可执行的时间，请调整开始或终止时间');
    // An independent cursor keeps pre-080 schedulers from claiming these rules during rollout or rollback.
    await transaction.execute(
      `INSERT INTO weacon_scheduled_tasks
         (schedule_id, request_id, polltask_id, owner_sso_id, name, enabled, agent_id, task_id, provider, prompt,
          frequency, weekday, time_of_day, timezone, run_once_at, next_run_at${isInterval ? ', interval_start_at, interval_minutes, interval_end_at, interval_next_run_at' : ''})
       VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, 'Asia/Shanghai', ?, ?${isInterval ? ', ?, ?, ?, ?' : ''})
       ON DUPLICATE KEY UPDATE schedule_id = schedule_id`,
      [scheduleId, requestId, input.polltaskId ?? null, ownerSsoId, input.name, input.agentId, input.taskId, input.provider, input.prompt.trim(),
        input.frequency, input.frequency === 'weekly' ? input.weekday : null, input.timeOfDay,
        input.frequency === 'once' ? input.runOnceAt : null, isInterval ? null : nextRunAt,
        ...(isInterval ? [intervalStartAt, input.intervalMinutes, input.intervalEndAt, nextRunAt] : [])],
    );
    // A concurrent request may have inserted the row after this transaction's first read.
    const schedule = await transaction.queryOne<ScheduledTaskRow>(
      'SELECT * FROM weacon_scheduled_tasks WHERE request_id = ? AND owner_sso_id = ? FOR UPDATE',
      [requestId, ownerSsoId],
    );
    if (!schedule) throw new Error('创建定时任务后无法读取结果');
    if (!matchesScheduledTaskRequest(schedule, input)) throw new ScheduledTaskIdempotencyConflictError();
    return withNextRun(schedule)!;
  });
}

export async function updateScheduledTask(identity: SessionIdentity, scheduleId: string, input: ScheduledTaskUpdate): Promise<ScheduledTaskRow | null> {
  const ownerSsoId = identity.ssoId;
  await ensureIntervalSupport(input.frequency);
  await validateTarget(identity, input);
  if (input.targetType === 'task' && input.agentId) {
    await requireDevboxUse(input.agentId, identity);
  }
  if (input.targetType === 'task' && input.taskId) {
    const task = await queryOne<{ agent_id: string; workspace_kind?: string }>('SELECT agent_id, workspace_kind FROM weacon_tasks WHERE owner_sso_id = ? AND task_id = ?', [ownerSsoId, input.taskId]);
    if (!task || (input.agentId && task.agent_id !== input.agentId)) throw new Error('所选任务不属于当前用户或 DevBox');
    if (task.workspace_kind === 'local') throw new Error('本地任务由终端管理，不能作为定时执行目标');
  }
  if (input.enabled && !input.prompt.trim()) throw new Error('启用前请输入 Prompt');
  if (input.enabled && input.targetType === 'task' && (!input.agentId || !input.taskId || !input.provider)) {
    throw new Error('启用前请完整配置 DevBox、任务和 Agent');
  }
  return withWeaconTransaction(async (transaction) => {
    const current = await transaction.queryOne<ScheduledTaskRow>(
      'SELECT * FROM weacon_scheduled_tasks WHERE schedule_id = ? AND owner_sso_id = ? AND deleted_at IS NULL FOR UPDATE',
      [scheduleId, ownerSsoId],
    );
    if (!current) return null;
    const now = new Date();
    const isInterval = input.frequency === 'interval';
    const writeInterval = isInterval || current.frequency === 'interval';
    const intervalStartAt = input.intervalStartAt === 'now' ? currentMinute(now) : input.intervalStartAt;
    const intervalNext = isInterval ? firstScheduledRun({ ...input, intervalStartAt }, now) : null;
    const scheduleChanged = current.frequency !== input.frequency
      || current.weekday !== (input.frequency === 'weekly' ? input.weekday : null)
      || current.time_of_day !== input.timeOfDay
      || databaseUtc(current.run_once_at ?? '')?.getTime() !== input.runOnceAt?.getTime()
      || (isInterval && !sameIntervalTiming(current, { ...input, intervalStartAt }));
    if (input.enabled && current.frequency === 'once' && current.once_consumed_at && !scheduleChanged) {
      throw new Error('该一次性任务已经执行，请先重新安排执行时间');
    }
    if (input.enabled && input.frequency === 'once' && (!input.runOnceAt || input.runOnceAt <= new Date())) {
      throw new Error('请选择未来的执行时间');
    }
    const currentCursor = scheduleCursor(current);
    const nextRunAt = !input.enabled
      ? null
      : Boolean(current.enabled) && !scheduleChanged && currentCursor ? currentCursor
        : isInterval ? intervalNext : nextScheduledRun(input);
    if (input.enabled && isInterval && !nextRunAt) throw new Error('间隔规则已无可执行的时间，请调整开始或终止时间');
    await transaction.execute(
      `UPDATE weacon_scheduled_tasks
          SET name = ?, enabled = ?, target_type = ?, team_id = ?, requirement_id = ?, agent_id = ?, task_id = ?, provider = ?, prompt = ?, follower_sso_ids = ?, frequency = ?,
              weekday = ?, time_of_day = ?, run_once_at = ?, once_consumed_at = ?, next_run_at = ?
              ${writeInterval ? ', interval_start_at = ?, interval_minutes = ?, interval_end_at = ?, interval_next_run_at = ?' : ''}
        WHERE schedule_id = ? AND owner_sso_id = ?`,
      [input.name, input.enabled ? 1 : 0, input.targetType,
        input.targetType === 'requirement' || input.followerSsoIds.length ? input.teamId : null,
        input.targetType === 'requirement' ? input.requirementId : null,
        input.targetType === 'task' ? input.agentId : null, input.targetType === 'task' ? input.taskId : null,
        input.targetType === 'task' ? input.provider : null, input.prompt.trim(), JSON.stringify([...new Set(input.followerSsoIds)]),
        input.frequency, input.frequency === 'weekly' ? input.weekday : null, input.timeOfDay,
        input.frequency === 'once' ? input.runOnceAt : null,
        input.frequency === 'once' && !scheduleChanged ? current.once_consumed_at : null,
        isInterval ? null : nextRunAt,
        ...(writeInterval ? [isInterval ? intervalStartAt : null, isInterval ? input.intervalMinutes : null,
          isInterval ? input.intervalEndAt : null, isInterval ? nextRunAt : null] : []), scheduleId, ownerSsoId],
    );
    return withNextRun(await transaction.queryOne<ScheduledTaskRow>(
      'SELECT * FROM weacon_scheduled_tasks WHERE schedule_id = ? AND owner_sso_id = ? AND deleted_at IS NULL',
      [scheduleId, ownerSsoId],
    ));
  });
}

export async function setScheduledTaskEnabled(identity: SessionIdentity, scheduleId: string, enabled: boolean): Promise<ScheduledTaskRow | null> {
  const ownerSsoId = identity.ssoId;
  return withWeaconTransaction(async (transaction) => {
    const current = await transaction.queryOne<ScheduledTaskRow>(
      'SELECT * FROM weacon_scheduled_tasks WHERE schedule_id = ? AND owner_sso_id = ? AND deleted_at IS NULL FOR UPDATE',
      [scheduleId, ownerSsoId],
    );
    if (!current) return null;
    const currentRunOnceAt = databaseUtc(current.run_once_at ?? '');
    if (enabled && current.frequency === 'once' && current.once_consumed_at) {
      throw new Error('该一次性任务已经执行，请先重新安排执行时间');
    }
    if (enabled && current.frequency === 'once' && (!currentRunOnceAt || currentRunOnceAt <= new Date())) {
      throw new Error('请选择未来的执行时间');
    }
    if (enabled) {
      await validateTarget(identity, {
        name: current.name, enabled: true, targetType: current.target_type,
        teamId: current.team_id, requirementId: current.requirement_id,
        agentId: current.agent_id, taskId: current.task_id, provider: current.provider,
        prompt: current.prompt ?? '', followerSsoIds: normalizedFollowers(current.follower_sso_ids),
        frequency: current.frequency, weekday: current.weekday, timeOfDay: current.time_of_day,
        runOnceAt: currentRunOnceAt,
      });
    }
    if (enabled && !current.prompt?.trim()) throw new Error('启用前请输入 Prompt');
    if (enabled && current.target_type === 'task' && (!current.agent_id || !current.task_id || !current.provider || !current.prompt?.trim())) {
      throw new Error('启用前请完整配置 DevBox、任务、Agent 和 Prompt');
    }
    if (enabled && current.target_type === 'task' && current.agent_id) {
      await requireDevboxUse(current.agent_id, identity);
    }
    const isInterval = current.frequency === 'interval';
    const nextRunAt = enabled ? (Boolean(current.enabled) && scheduleCursor(current)) || firstScheduledRun(scheduleTiming(current)) : null;
    if (enabled && isInterval && !nextRunAt) throw new Error('间隔规则已无可执行的时间，请调整开始或终止时间');
    await transaction.execute(
      `UPDATE weacon_scheduled_tasks SET enabled = ?, ${isInterval ? 'interval_next_run_at' : 'next_run_at'} = ? WHERE schedule_id = ? AND owner_sso_id = ?`,
      [enabled ? 1 : 0, nextRunAt, scheduleId, ownerSsoId],
    );
    return withNextRun(await transaction.queryOne<ScheduledTaskRow>(
      'SELECT * FROM weacon_scheduled_tasks WHERE schedule_id = ? AND owner_sso_id = ? AND deleted_at IS NULL',
      [scheduleId, ownerSsoId],
    ));
  });
}

export async function getScheduledRunFollowers(actionId: string): Promise<string[] | null> {
  const row = await queryScheduledRun<{ config_json: ScheduledTaskRow | string }>(
    'SELECT config_json FROM weacon_scheduled_task_runs WHERE action_id = ?', [actionId],
  );
  if (!row) return null;
  const config = typeof row.config_json === 'string' ? JSON.parse(row.config_json) as ScheduledTaskRow : row.config_json;
  return normalizedFollowers(config.follower_sso_ids);
}

export async function deleteScheduledTask(ownerSsoId: string, scheduleId: string): Promise<boolean> {
  const clearInterval = await scheduledTaskIntervalSchemaAvailable() ? ', interval_next_run_at = NULL' : '';
  const result = await execute(
    `UPDATE weacon_scheduled_tasks SET enabled = 0, next_run_at = NULL${clearInterval}, deleted_at = UTC_TIMESTAMP(3)
      WHERE schedule_id = ? AND owner_sso_id = ? AND deleted_at IS NULL`,
    [scheduleId, ownerSsoId],
  );
  return result.affectedRows > 0;
}

export async function listScheduledTaskRuns(ownerSsoId: string, scheduleId: string): Promise<ScheduledTaskRunRow[]> {
  return listScheduledRuns<ScheduledTaskRunRow>(
    `SELECT run_id, schedule_id,
            CONCAT(DATE_FORMAT(scheduled_for, '%Y-%m-%dT%H:%i:%s.'), LEFT(DATE_FORMAT(scheduled_for, '%f'), 3), 'Z') AS scheduled_for,
            misfire, status, chat_id, chat_created, task_id, action_id, error, created_at
       FROM weacon_scheduled_task_runs WHERE owner_sso_id = ? AND schedule_id = ?`,
    'ORDER BY scheduled_for DESC, run_id DESC LIMIT 100',
    [ownerSsoId, scheduleId],
  );
}

export async function listDueScheduledTasks(limit = 20): Promise<ScheduledTaskRow[]> {
  const cap = Math.max(1, Math.min(100, Math.trunc(limit)));
  const legacy = `SELECT * FROM weacon_scheduled_tasks
    WHERE enabled = 1 AND deleted_at IS NULL AND frequency <> 'interval' AND next_run_at <= UTC_TIMESTAMP(3)
    ORDER BY next_run_at LIMIT ${cap}`;
  if (!await scheduledTaskIntervalSchemaAvailable()) return query<ScheduledTaskRow>(legacy);
  return query<ScheduledTaskRow>(
    `SELECT * FROM (
       SELECT * FROM (${legacy}) AS legacy_due
       UNION ALL
       SELECT * FROM (SELECT * FROM weacon_scheduled_tasks
         WHERE enabled = 1 AND deleted_at IS NULL AND frequency = 'interval' AND interval_next_run_at <= UTC_TIMESTAMP(3)
         ORDER BY interval_next_run_at LIMIT ${cap}) AS interval_due
     ) AS due
     ORDER BY COALESCE(next_run_at, interval_next_run_at) LIMIT ${cap}`,
  );
}

export interface ClaimedScheduledRun {
  runId: string;
  chatId: string;
  actionId: string;
  scheduledFor: Date | string;
}

export async function claimScheduledRun(schedule: ScheduledTaskRow): Promise<(ClaimedScheduledRun & { schedule: ScheduledTaskRow }) | null> {
  const expectedRunAt = databaseUtc(scheduleCursor(schedule) ?? '');
  if (!expectedRunAt) return null;
  const runId = randomUUID();
  const chatId = randomUUID();
  const actionId = randomUUID();
  return withWeaconTransaction(async (transaction) => {
    const current = await transaction.queryOne<ScheduledTaskRow>(
      'SELECT * FROM weacon_scheduled_tasks WHERE schedule_id = ? AND deleted_at IS NULL FOR UPDATE',
      [schedule.schedule_id],
    );
    const cursor = current ? databaseUtc(scheduleCursor(current) ?? '') : null;
    const now = new Date();
    if (!current || !Boolean(current.enabled) || current.frequency !== schedule.frequency || !cursor
      || cursor.getTime() !== expectedRunAt.getTime() || cursor > now) return null;
    const timing = scheduleTiming(current);
    let scheduledFor = cursor;
    if (current.frequency === 'interval') {
      const due = latestIntervalRun(timing, now);
      const next = nextScheduledRun(timing, now);
      await transaction.execute(
        'UPDATE weacon_scheduled_tasks SET enabled = ?, interval_next_run_at = ? WHERE schedule_id = ?',
        [next ? 1 : 0, next, current.schedule_id],
      );
      if (!due || due < cursor) return null;
      // Re-enabling or editing within a minute can produce a slot that has already run.
      const previous = await transaction.queryOne<{ run_id: string }>(
        'SELECT run_id FROM weacon_scheduled_task_runs WHERE schedule_id = ? AND scheduled_for = ?',
        [current.schedule_id, due],
      );
      if (previous) return null;
      scheduledFor = due;
    }
    const misfire = now.getTime() - cursor.getTime() > 60_000;
    await transaction.execute(
      `INSERT INTO weacon_scheduled_task_runs
         (run_id, schedule_id, owner_sso_id, scheduled_for, misfire, status, chat_id, task_id, action_id, config_json)
       VALUES (?, ?, ?, ?, ?, 'queued', ?, ?, ?, ?)`,
      [runId, current.schedule_id, current.owner_sso_id, scheduledFor, misfire ? 1 : 0, chatId, current.task_id, actionId, JSON.stringify(current)],
    );
    if (current.frequency === 'once') {
      await transaction.execute(
        'UPDATE weacon_scheduled_tasks SET enabled = 0, next_run_at = NULL, once_consumed_at = UTC_TIMESTAMP(3) WHERE schedule_id = ?',
        [current.schedule_id],
      );
    } else if (current.frequency !== 'interval') {
      await transaction.execute(
        'UPDATE weacon_scheduled_tasks SET next_run_at = ? WHERE schedule_id = ?',
        [nextScheduledRun(timing, now), current.schedule_id],
      );
    }
    return { runId, chatId, actionId, scheduledFor, schedule: current };
  });
}

export async function beginScheduledRun(runId: string): Promise<boolean> {
  const result = await updateScheduledRun(
    `UPDATE weacon_scheduled_task_runs
        SET status = 'preparing', attempt = attempt + 1, lease_expires_at = DATE_ADD(UTC_TIMESTAMP(3), INTERVAL 3 MINUTE)
      WHERE run_id = ? AND status = 'queued'`,
    [runId],
  );
  return result.affectedRows > 0;
}

export async function markScheduledRunDispatching(runId: string): Promise<boolean> {
  const result = await updateScheduledRun(
    `UPDATE weacon_scheduled_task_runs
        SET status = 'dispatching', lease_expires_at = DATE_ADD(UTC_TIMESTAMP(3), INTERVAL 3 MINUTE)
      WHERE run_id = ? AND status = 'preparing'`,
    [runId],
  );
  return result.affectedRows > 0;
}

export async function markScheduledRunChatCreated(runId: string, taskId?: string): Promise<void> {
  await updateScheduledRun(
    `UPDATE weacon_scheduled_task_runs SET chat_created = 1, task_id = COALESCE(?, task_id) WHERE run_id = ? AND status = 'preparing'`,
    [taskId ?? null, runId],
  );
}

export async function finishScheduledRun(runId: string, input: { status: 'running' | 'failed' | 'unknown'; error?: string; clearChat?: boolean }): Promise<void> {
  await updateScheduledRun(
    `UPDATE weacon_scheduled_task_runs
        SET status = ?, error = ?, lease_expires_at = NULL,
            chat_id = CASE WHEN ? THEN NULL ELSE chat_id END,
            chat_created = CASE WHEN ? THEN 0 ELSE chat_created END
      WHERE run_id = ? AND status IN ('preparing', 'dispatching', 'unknown')`,
    [input.status, input.error?.slice(0, 1024) ?? null, input.clearChat ? 1 : 0, input.clearChat ? 1 : 0, runId],
  );
}

export async function recoverScheduledRuns(): Promise<void> {
  await updateAllScheduledRuns(
    `UPDATE weacon_scheduled_task_runs SET status = 'queued', lease_expires_at = NULL
      WHERE status = 'preparing' AND lease_expires_at <= UTC_TIMESTAMP(3)`,
  );
  await updateAllScheduledRuns(
    `UPDATE weacon_scheduled_task_runs SET status = 'unknown', error = 'Platform 在确认派发结果前重启', lease_expires_at = NULL
      WHERE status = 'dispatching' AND lease_expires_at <= UTC_TIMESTAMP(3)`,
  );
}

export async function listQueuedScheduledRuns(limit = 20): Promise<Array<{ run: ScheduledTaskRunRow; schedule: ScheduledTaskRow }>> {
  const rows = await listScheduledRuns<ScheduledTaskRunRow>(
    `SELECT run_id, schedule_id, scheduled_for, misfire, status, chat_id, chat_created, task_id, action_id, config_json, error, created_at
       FROM weacon_scheduled_task_runs WHERE status = 'queued'`,
    `ORDER BY created_at, run_id LIMIT ${Math.max(1, Math.min(100, Math.trunc(limit)))}`,
  );
  const valid: Array<{ run: ScheduledTaskRunRow; schedule: ScheduledTaskRow }> = [];
  for (const run of rows) {
    try {
      const schedule = typeof run.config_json === 'string' ? JSON.parse(run.config_json) as ScheduledTaskRow : run.config_json;
      if (!schedule) throw new Error('empty config snapshot');
      valid.push({ run, schedule });
    } catch {
      await updateScheduledRun(
        `UPDATE weacon_scheduled_task_runs SET status = 'failed', error = '运行配置快照损坏', chat_id = NULL, chat_created = 0
          WHERE run_id = ? AND status = 'queued'`,
        [run.run_id],
      );
    }
  }
  return valid;
}

export async function settleScheduledRunByActionId(actionId: string, status: 'succeeded' | 'failed', error?: string): Promise<void> {
  await updateScheduledRun(
    `UPDATE weacon_scheduled_task_runs SET status = ?, error = ?, lease_expires_at = NULL
      WHERE action_id = ? AND status IN ('dispatching', 'running', 'unknown')`,
    [status, error?.slice(0, 1024) ?? null, actionId],
  );
}

export async function disableInvalidScheduledTask(scheduleId: string, agentId: string | null, taskId: string | null): Promise<void> {
  const clearInterval = await scheduledTaskIntervalSchemaAvailable() ? ', interval_next_run_at = NULL' : '';
  await execute(
    `UPDATE weacon_scheduled_tasks SET enabled = 0, next_run_at = NULL${clearInterval}
      WHERE schedule_id = ? AND deleted_at IS NULL AND agent_id <=> ? AND task_id <=> ?`,
    [scheduleId, agentId, taskId],
  );
}

export interface ScheduledRunNotificationContext {
  ownerSsoId: string;
  agentId: string;
  actionId: string;
  taskId: string;
  taskName: string;
  chatId: string;
  scheduleName: string;
  provider: ChatProvider;
}

export async function claimScheduledRunTriggerNotification(actionId: string): Promise<ScheduledRunNotificationContext | null> {
  const claimed = await updateScheduledRun(
    `UPDATE weacon_scheduled_task_runs SET trigger_notified_at = UTC_TIMESTAMP(3)
      WHERE action_id = ? AND trigger_notified_at IS NULL AND chat_created = 1`,
    [actionId],
  );
  if (!claimed.affectedRows) return null;
  const row = await queryScheduledRun<ScheduledTaskRunRow & { owner_sso_id: string; task_name: string | null }>(
    `SELECT r.*, t.name AS task_name FROM weacon_scheduled_task_runs r
       LEFT JOIN weacon_tasks t ON t.task_id = r.task_id
      WHERE r.action_id = ?`,
    [actionId],
  );
  if (!row?.chat_id || !row.task_id) {
    await releaseScheduledRunTriggerNotification(actionId);
    return null;
  }
  const schedule = typeof row.config_json === 'string' ? JSON.parse(row.config_json) as ScheduledTaskRow : row.config_json;
  if (!schedule?.agent_id || !schedule.provider) {
    await releaseScheduledRunTriggerNotification(actionId);
    return null;
  }
  return {
    ownerSsoId: row.owner_sso_id, agentId: schedule.agent_id, actionId, taskId: row.task_id,
    taskName: row.task_name || row.task_id, chatId: row.chat_id, scheduleName: schedule.name, provider: schedule.provider,
  };
}

export async function releaseScheduledRunTriggerNotification(actionId: string): Promise<void> {
  await updateScheduledRun(
    'UPDATE weacon_scheduled_task_runs SET trigger_notified_at = NULL WHERE action_id = ?',
    [actionId],
  );
}

export interface SchedulerHealthRow {
  release_id: string | null;
  last_tick_at: string;
  last_success_at: string | null;
  last_error: string | null;
  due_count: number;
  oldest_due_at: string | null;
}

export async function recordSchedulerHeartbeat(releaseId: string | null, error?: string): Promise<void> {
  const legacy = `SELECT next_run_at AS due_at FROM weacon_scheduled_tasks
    WHERE enabled = 1 AND deleted_at IS NULL AND frequency <> 'interval' AND next_run_at <= UTC_TIMESTAMP(3)`;
  const due = await scheduledTaskIntervalSchemaAvailable()
    ? `${legacy} UNION ALL SELECT interval_next_run_at AS due_at FROM weacon_scheduled_tasks
      WHERE enabled = 1 AND deleted_at IS NULL AND frequency = 'interval' AND interval_next_run_at <= UTC_TIMESTAMP(3)`
    : legacy;
  const backlog = await queryOne<{ due_count: number; oldest_due_at: string | null }>(
    `SELECT COUNT(*) AS due_count, MIN(due_at) AS oldest_due_at FROM (${due}) AS backlog`,
  );
  await execute(
    `INSERT INTO weacon_scheduler_state
       (scheduler_key, release_id, last_tick_at, last_success_at, last_error, due_count, oldest_due_at)
     VALUES ('live', ?, UTC_TIMESTAMP(3), ?, ?, ?, ?)
     ON DUPLICATE KEY UPDATE release_id = VALUES(release_id), last_tick_at = VALUES(last_tick_at),
       last_success_at = COALESCE(VALUES(last_success_at), last_success_at), last_error = VALUES(last_error),
       due_count = VALUES(due_count), oldest_due_at = VALUES(oldest_due_at)`,
    [releaseId, error ? null : new Date(), error?.slice(0, 1024) ?? null,
      Number(backlog?.due_count ?? 0), backlog?.oldest_due_at ?? null],
  );
}

export async function getSchedulerHealth(): Promise<SchedulerHealthRow | null> {
  return queryOne<SchedulerHealthRow>('SELECT release_id, last_tick_at, last_success_at, last_error, due_count, oldest_due_at FROM weacon_scheduler_state WHERE scheduler_key = ?', ['live']);
}
