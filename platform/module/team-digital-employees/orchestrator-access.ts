import 'server-only';

import { createHash, randomUUID } from 'node:crypto';
import { devboxUsePredicate } from '../agents/access';
import { devboxStatusSql } from '../agents/status-sql';
import type { SessionIdentity } from '../auth';
import { queryWeaconRows, queryOneWeaconRow, withWeaconTransaction, type WeaconTransaction } from '../rds';
import { teamOrchestratorSchemaAvailable } from '../rds/schema';
import { canCreateTaskChat } from '../tasks/create-task-chat';
import { orchestratorQueueReady } from '../tasks/orchestrator-queue-compat.mjs';
import type { ChatProvider } from '../tasks/providers';
import type { TaskChatRow, TaskRow } from '../tasks/registry';
import { teamActorIds } from '../teams/http';
import { lockActiveTeamMember, requireActiveTeamMember } from '../teams/service';
import type { DispatchAccess, TaskOption } from './types';

export class OrchestratorAccessError extends Error {
  readonly code = 'ORCHESTRATOR_ACCESS';
  constructor(message: string, readonly status = 403) { super(message); }
}

/** Availability can recover without a new grant. Never consume a pending approval for this error. */
export class OrchestratorTargetUnavailable extends OrchestratorAccessError {
  constructor(message: string, status = 409) { super(message, status); }
}

export function requireOrchestratorQueueReady() {
  if (!orchestratorQueueReady()) {
    throw new OrchestratorAccessError('等待旧版 Platform 队列进程退出后再启用或发送 Orchestrator 派单', 503);
  }
}

interface OrchestratorSourceIdentity {
  teamId: number;
  actorSsoId: string;
  agentOwnerSsoId?: string;
  agentId: string;
}

interface OrchestratorHostedSource extends OrchestratorSourceIdentity {
  kind?: never;
  taskId: string;
  chatId: string;
  provider: ChatProvider;
}

interface OrchestratorHostSource extends OrchestratorSourceIdentity {
  kind: 'host';
  taskId?: never;
  chatId?: never;
  provider?: never;
}

type OrchestratorSourceContext = OrchestratorHostedSource | OrchestratorHostSource;
export type OrchestratorSource = OrchestratorSourceContext & { revision: string };

export interface OrchestratorTurn {
  taskId: string;
  chatId: string;
  provider: ChatProvider;
  actionId: string;
  messageId: string;
}

export interface OrchestratorChatGrant {
  source: OrchestratorSource;
  chatId: string;
  shareRevision: string;
  chatGrantId: string;
}

interface SharedDevice {
  slot: number;
  agentId: string;
  name: string;
  status: 'online' | 'offline';
  owner: string;
  ownerName: string;
  teamShared: number;
  member: string;
  memberId: number;
  revision: string | null;
  taskIds: string[] | string | null;
}

const readyTask = "workspace_kind = 'task' AND worktree_status = 'ready' AND archived_at IS NULL AND status NOT IN ('deleting','delete_failed')";
const targetChat = "chat_kind IN ('task-chat','agent-chat')";
const slots = (ids: readonly unknown[]) => ids.map(() => '?').join(',');
const readOne = (tx?: WeaconTransaction) => tx ? tx.queryOne.bind(tx) : queryOneWeaconRow;
const readRows = (tx?: WeaconTransaction) => tx ? tx.query.bind(tx) : queryWeaconRows;

async function requireSchema(tx?: WeaconTransaction) {
  if (!await teamOrchestratorSchemaAvailable(tx)) {
    throw new OrchestratorAccessError('Orchestrator 需要数据库迁移 079', 503);
  }
}

function taskIds(device: SharedDevice) {
  const stored = typeof device.taskIds === 'string' ? JSON.parse(device.taskIds) as unknown : device.taskIds;
  return Array.isArray(stored) ? stored.filter((id): id is string => typeof id === 'string') : [];
}

async function hostSourceRevision(source: OrchestratorHostSource, tx?: WeaconTransaction) {
  if (source.agentOwnerSsoId !== source.actorSsoId) throw new OrchestratorAccessError('本机终端派单需要开发机绑定账号');
  const row = await readOne(tx)<{ epoch: string; memberId: number }>(
    `SELECT c.orchestrator_revision AS epoch, member.id AS memberId
       FROM weacon_team_digital_employee_configs c
       JOIN weacon_teams team ON team.id = c.team_id AND team.archived_at IS NULL
       JOIN weacon_agents a ON a.id = c.devbox_id AND a.owner_sso_id = c.devbox_owner_sso_id
       JOIN weacon_users u ON u.sso_id = a.owner_sso_id
       JOIN weacon_team_members member ON member.id = (
         SELECT candidate.id FROM weacon_team_members candidate
          WHERE candidate.team_id = c.team_id AND candidate.user_id IN (u.email, u.sso_id)
          ORDER BY FIELD(candidate.user_id, u.email, u.sso_id) LIMIT 1
       ) AND member.role = 'admin'
      WHERE c.team_id = ? AND c.slot = 0 AND c.orchestrator_revision IS NOT NULL
        AND a.agent_id = ? AND u.sso_id = ?`, [source.teamId, source.agentId, source.actorSsoId],
  );
  if (!row) throw new OrchestratorAccessError('当前开发机没有此团队的 Orchestrator 权限');
  return createHash('sha256').update(JSON.stringify(['host', row.epoch, row.memberId])).digest('hex');
}

async function sourceRevision(source: OrchestratorSourceContext, tx?: WeaconTransaction) {
  await requireSchema(tx);
  if (source.kind === 'host') return hostSourceRevision(source, tx);
  const query = readOne(tx);
  const agentOwnerSsoId = source.agentOwnerSsoId ?? source.actorSsoId;
  const row = await query<{
    epoch: string; provider: string; teamAgentId: number; worktree: string; memberId: number; actorMemberId: number; actorEmail: string | null;
  }>(
    `SELECT c.orchestrator_revision AS epoch, c.ai_agent_provider AS provider, c.team_agent_id AS teamAgentId,
            t.worktree_status AS worktree, member.id AS memberId, actor_member.id AS actorMemberId, actor.email AS actorEmail
       FROM weacon_team_digital_employee_configs c
       JOIN weacon_teams team ON team.id = c.team_id AND team.archived_at IS NULL
       JOIN weacon_agents a ON a.id = c.devbox_id AND a.owner_sso_id = c.devbox_owner_sso_id
       JOIN weacon_tasks t ON t.agent_id = a.agent_id
       JOIN weacon_task_chats ch ON ch.task_id = t.task_id
       JOIN weacon_users u ON u.sso_id = a.owner_sso_id
       JOIN weacon_users actor ON actor.sso_id = ch.owner_sso_id
       JOIN weacon_team_members member ON member.id = (
         SELECT candidate.id FROM weacon_team_members candidate
          WHERE candidate.team_id = c.team_id AND candidate.user_id IN (u.email, u.sso_id)
          ORDER BY FIELD(candidate.user_id, u.email, u.sso_id) LIMIT 1
       ) AND member.role = 'admin'
       JOIN weacon_team_members actor_member ON actor_member.id = (
         SELECT candidate.id FROM weacon_team_members candidate
          WHERE candidate.team_id = c.team_id AND candidate.user_id IN (actor.email, actor.sso_id)
          ORDER BY FIELD(candidate.user_id, actor.email, actor.sso_id) LIMIT 1
       )
      WHERE c.team_id = ? AND c.slot = 0 AND c.orchestrator_revision IS NOT NULL
        AND a.agent_id = ? AND u.sso_id = ? AND actor.sso_id = ? AND t.task_id = ? AND ch.chat_id = ?
        AND ch.provider = ?
        AND t.workspace_kind IN ('task','feature') AND t.archived_at IS NULL
        AND t.status NOT IN ('deleting','delete_failed')
        AND ch.chat_kind IN ('task-chat','agent-chat','temporary-chat','feature-chat')`,
    [source.teamId, source.agentId, agentOwnerSsoId, source.actorSsoId, source.taskId, source.chatId, source.provider],
  );
  if (!row) throw new OrchestratorAccessError('当前开发机或对话没有此团队的 Orchestrator 权限');
  if (row.worktree !== 'ready') throw new OrchestratorTargetUnavailable('来源工作区暂未就绪，请稍后重试', 403);
  const actorIds = teamActorIds({ ssoId: source.actorSsoId, email: row.actorEmail ?? '', username: '' });
  if (!actorIds.includes(agentOwnerSsoId)) {
    const access = devboxUsePredicate(actorIds);
    const allowed = await query<{ present: number }>(
      `SELECT 1 AS present FROM weacon_agents a WHERE a.agent_id = ? AND a.owner_sso_id = ? AND ${access.sql}`,
      [source.agentId, agentOwnerSsoId, ...access.params],
    );
    if (!allowed) throw new OrchestratorAccessError('当前 Chat 的所有者已无权使用来源 DevBox');
  }
  return createHash('sha256').update(JSON.stringify([
    row.epoch, row.provider, row.teamAgentId, row.memberId, row.actorMemberId,
  ])).digest('hex');
}

/** The bound Agent supplies an admitted turn; the persisted attribution identifies the Chat owner who sent it. */
export async function authorizeOrchestratorSource(teamId: number, agentId: string, agentOwnerSsoId: string, turn: OrchestratorTurn) {
  const proof = await queryOneWeaconRow<{ actorSsoId: string }>(
    `SELECT attribution.actor_sso_id AS actorSsoId FROM weacon_chat_message_attributions attribution
       JOIN weacon_task_chats chat ON chat.chat_id = attribution.chat_id AND chat.provider = ?
         AND chat.owner_sso_id = attribution.actor_sso_id AND chat.task_id = ?
      WHERE attribution.chat_id = ? AND attribution.message_id = ? AND attribution.action_id = ?
        AND attribution.created_at >= CURRENT_TIMESTAMP - INTERVAL 4 HOUR`,
    [turn.provider, turn.taskId, turn.chatId, turn.messageId, turn.actionId],
  );
  if (!proof) throw new OrchestratorAccessError('无法确认当前 Orchestrator 轮次');
  const source = { teamId, agentId, agentOwnerSsoId, actorSsoId: proof.actorSsoId,
    chatId: turn.chatId, taskId: turn.taskId, provider: turn.provider };
  const revision = await sourceRevision(source);
  return { ...source, revision };
}

export async function authorizeOrchestratorHost(teamId: number, agentId: string, ownerSsoId: string): Promise<OrchestratorSource> {
  const source = { kind: 'host' as const, teamId, agentId, agentOwnerSsoId: ownerSsoId, actorSsoId: ownerSsoId };
  return { ...source, revision: await sourceRevision(source) };
}

export async function requireCurrentOrchestrator(source: OrchestratorSource, tx?: WeaconTransaction) {
  if (await sourceRevision(source, tx) !== source.revision) throw new OrchestratorAccessError('Orchestrator 配置已变更');
}

/** The platform rechecks the actual Chat, owner and team when a turn calls Orchestrator. */
export async function orchestratorTurnAllowed(agentId: string): Promise<boolean> {
  if (!await teamOrchestratorSchemaAvailable()) return false;
  return Boolean(await queryOneWeaconRow(
    `SELECT 1 AS present FROM weacon_team_digital_employee_configs c
       JOIN weacon_teams team ON team.id = c.team_id AND team.archived_at IS NULL
       JOIN weacon_agents a ON a.id = c.devbox_id AND a.owner_sso_id = c.devbox_owner_sso_id
      WHERE c.slot = 0 AND c.orchestrator_revision IS NOT NULL AND a.agent_id = ?
      LIMIT 1`, [agentId],
  ));
}

export function listOrchestratorDevices(teamId: number, devboxId?: string, tx?: WeaconTransaction) {
  return readRows(tx)<SharedDevice>(
    `SELECT c.slot, a.agent_id AS agentId, COALESCE(a.name, a.hostname, a.agent_id) AS name,
            ${devboxStatusSql} AS status, c.devbox_owner_sso_id AS owner, member.user_id AS member, member.id AS memberId,
            COALESCE(NULLIF(TRIM(u.name), ''), NULLIF(TRIM(u.username), ''), CONCAT('成员 #', member.id)) AS ownerName,
            EXISTS (SELECT 1 FROM weacon_devbox_team_shares s WHERE s.team_id = c.team_id AND s.agent_id = a.agent_id) AS teamShared,
            c.orchestrator_revision AS revision, c.orchestrator_task_ids AS taskIds
       FROM weacon_team_digital_employee_configs c
       JOIN weacon_team_members member ON member.id = c.shared_by_member_id AND member.team_id = c.team_id
       JOIN weacon_agents a ON a.id = c.devbox_id AND a.owner_sso_id = c.devbox_owner_sso_id
       LEFT JOIN weacon_users u ON u.sso_id = a.owner_sso_id
      WHERE c.team_id = ? AND c.slot > 0 ${devboxId ? 'AND a.agent_id = ?' : ''}
      ORDER BY name, a.agent_id`,
    devboxId ? [teamId, devboxId] : [teamId],
  );
}

async function getSharedDevice(teamId: number, devboxId: string, tx?: WeaconTransaction) {
  const [device] = await listOrchestratorDevices(teamId, devboxId, tx);
  if (!device) throw new OrchestratorAccessError('DevBox 不在当前团队的分享范围内', 404);
  return device;
}

const deviceOwners = (device: SharedDevice) => [device.owner, device.member];

export async function listDispatchTasks(teamId: number, devboxId: string) {
  const device = await getSharedDevice(teamId, devboxId);
  const ids = taskIds(device);
  if (!device.revision || !ids.length) return [];
  const tasks = await queryWeaconRows<TaskOption>(
    `SELECT task_id AS id, name FROM weacon_tasks WHERE agent_id = ? AND owner_sso_id IN (?, ?)
       AND task_id IN (${slots(ids)}) AND ${readyTask} ORDER BY name, task_id`,
    [devboxId, ...deviceOwners(device), ...ids],
  );
  const current = await getSharedDevice(teamId, devboxId);
  if (current.revision !== device.revision || current.memberId !== device.memberId) {
    throw new OrchestratorAccessError('DevBox 派单范围已变更', 409);
  }
  return tasks;
}

export async function requireDispatchTask(teamId: number, task: TaskRow, tx?: WeaconTransaction) {
  const device = await getSharedDevice(teamId, task.agent_id, tx);
  if (!device.revision || !taskIds(device).includes(task.task_id)
    || !deviceOwners(device).includes(task.owner_sso_id) || task.workspace_kind !== 'task'
    || task.archived_at || task.status === 'deleting' || task.status === 'delete_failed') {
    throw new OrchestratorAccessError('Task 未开放派单或已不可用', 404);
  }
  if (!canCreateTaskChat(task)) throw new OrchestratorTargetUnavailable('目标工作区暂未就绪，请稍后重试', 404);
  return device;
}

export async function resolveOrchestratorChat(source: OrchestratorSource, chatId: string, tx?: WeaconTransaction) {
  const query = readOne(tx);
  const chat = await query<TaskChatRow>(
    `SELECT * FROM weacon_task_chats WHERE chat_id = ? AND ${targetChat}`, [chatId],
  );
  if (!chat) throw new OrchestratorAccessError('目标 Chat 未授权或已不可用', 404);
  const task = await query<TaskRow>('SELECT * FROM weacon_tasks WHERE task_id = ?', [chat.task_id]);
  if (!task) throw new OrchestratorAccessError('目标 Task 已不可用', 404);
  const device = await requireDispatchTask(source.teamId, task, tx);
  const link = await query<{ grant_id: string }>(
    `SELECT g.grant_id FROM weacon_team_orchestrator_chats g
       JOIN weacon_team_members member ON member.id = g.owner_member_id AND member.team_id = g.team_id
      WHERE g.team_id = ? AND g.chat_id = ? AND g.task_id = ? AND g.owner_sso_id = ?`,
    [source.teamId, chatId, task.task_id, chat.owner_sso_id],
  );
  if (!link) throw new OrchestratorAccessError('目标 Chat 未授权或已不可用', 404);
  return { chat, task, device, grant: { source, chatId, shareRevision: device.revision!, chatGrantId: link.grant_id } };
}

export async function validateOrchestratorChatGrant(grant: OrchestratorChatGrant, chatId: string, tx?: WeaconTransaction) {
  if (chatId !== grant.chatId) throw new OrchestratorAccessError('Orchestrator 目标身份不匹配');
  await requireCurrentOrchestrator(grant.source, tx);
  const current = await resolveOrchestratorChat(grant.source, chatId, tx);
  if (current.grant.shareRevision !== grant.shareRevision || current.grant.chatGrantId !== grant.chatGrantId) {
    throw new OrchestratorAccessError('派单授权已变更，请重新提交');
  }
  return current;
}

export async function grantCreatedChat(tx: WeaconTransaction, teamId: number, taskId: string, chatId: string, owner: string, memberId: number) {
  await tx.execute(
    `INSERT INTO weacon_team_orchestrator_chats (team_id, chat_id, task_id, owner_sso_id, owner_member_id, grant_id)
     VALUES (?, ?, ?, ?, ?, ?)`, [teamId, chatId, taskId, owner, memberId, randomUUID()],
  );
}

export async function getDispatchAccess(teamId: number, actor: SessionIdentity, devboxId: string): Promise<DispatchAccess> {
  const ids = teamActorIds(actor);
  await requireActiveTeamMember(teamId, ids);
  await requireSchema();
  const device = await getSharedDevice(teamId, devboxId);
  const ownDevice = ids.includes(device.owner);
  const allowedTaskIds = taskIds(device);
  const tasks = ownDevice ? await queryWeaconRows<TaskOption>(
    `SELECT task_id AS id, name FROM weacon_tasks WHERE agent_id = ? AND owner_sso_id IN (?, ?) AND ${readyTask}
      ORDER BY name, task_id`, [devboxId, ...deviceOwners(device)],
  ) : [];
  const chats = allowedTaskIds.length ? await queryWeaconRows<Omit<DispatchAccess['chats'][number], 'allowed'> & { allowed: number }>(
    `SELECT c.chat_id AS id, c.task_id AS taskId, COALESCE(c.title, c.chat_id) AS name,
            member.id IS NOT NULL AS allowed
       FROM weacon_task_chats c
       JOIN weacon_tasks t ON t.task_id = c.task_id AND t.agent_id = ?
       LEFT JOIN weacon_team_orchestrator_chats grant_row
         ON grant_row.team_id = ? AND grant_row.chat_id = c.chat_id
         AND grant_row.task_id = c.task_id AND grant_row.owner_sso_id = c.owner_sso_id
       LEFT JOIN weacon_team_members member ON member.id = grant_row.owner_member_id AND member.team_id = grant_row.team_id
      WHERE c.task_id IN (${slots(allowedTaskIds)}) AND c.owner_sso_id IN (${slots(ids)})
        AND c.chat_kind IN ('task-chat','agent-chat') AND t.archived_at IS NULL
      ORDER BY c.created_at DESC, c.id DESC`,
    [devboxId, teamId, ...allowedTaskIds, ...ids],
  ) : [];
  return { tasks, allowedTaskIds: ownDevice ? allowedTaskIds : [], chats: chats.map(chat => ({ ...chat, allowed: Boolean(chat.allowed) })) };
}

export async function setDispatchTasks(teamId: number, actor: SessionIdentity, devboxId: string, allowed: string[]) {
  const ids = teamActorIds(actor);
  await requireSchema();
  await withWeaconTransaction(async (tx) => {
    await lockActiveTeamMember(tx, teamId, ids);
    const device = await getSharedDevice(teamId, devboxId, tx);
    if (!ids.includes(device.owner)) throw new OrchestratorAccessError('仅可配置本人分享的 DevBox');
    if (allowed.length) {
      const tasks = await tx.query<TaskOption>(
        `SELECT task_id AS id, name FROM weacon_tasks WHERE agent_id = ? AND owner_sso_id IN (?, ?)
           AND task_id IN (${slots(allowed)}) AND ${readyTask}`,
        [devboxId, ...deviceOwners(device), ...allowed],
      );
      if (tasks.length !== allowed.length) throw new OrchestratorAccessError('请选择本机已就绪的个人 Task', 400);
    }
    const previous = taskIds(device);
    if (previous.length === allowed.length && allowed.every(id => previous.includes(id))) return;
    await tx.execute(
      `UPDATE weacon_team_digital_employee_configs SET orchestrator_task_ids = ?, orchestrator_revision = ?
        WHERE team_id = ? AND slot = ?`,
      [JSON.stringify(allowed), allowed.length ? randomUUID() : null, teamId, device.slot],
    );
  });
  return getDispatchAccess(teamId, actor, devboxId);
}

export async function setDispatchChat(teamId: number, actor: SessionIdentity, chatId: string, enabled: boolean) {
  const ids = teamActorIds(actor);
  await requireSchema();
  return withWeaconTransaction(async (tx) => {
    const member = await lockActiveTeamMember(tx, teamId, ids);
    const chat = await tx.queryOne<TaskChatRow>(
      `SELECT * FROM weacon_task_chats WHERE chat_id = ? AND owner_sso_id IN (${slots(ids)}) AND ${targetChat} FOR UPDATE`,
      [chatId, ...ids],
    );
    if (!chat) throw new OrchestratorAccessError('仅可配置本人拥有的托管 Chat', 404);
    if (enabled) {
      const task = await tx.queryOne<TaskRow>('SELECT * FROM weacon_tasks WHERE task_id = ?', [chat.task_id]);
      if (!task) throw new OrchestratorAccessError('目标 Task 已不可用', 404);
      await requireDispatchTask(teamId, task, tx);
      const current = await tx.queryOne<{ grant_id: string }>(
        'SELECT grant_id FROM weacon_team_orchestrator_chats WHERE team_id = ? AND chat_id = ? AND task_id = ? AND owner_sso_id = ? AND owner_member_id = ?',
        [teamId, chatId, task.task_id, chat.owner_sso_id, member.id],
      );
      if (current) return { chatId, enabled };
      await tx.execute('DELETE FROM weacon_team_orchestrator_chats WHERE team_id = ? AND chat_id = ?', [teamId, chatId]);
      await grantCreatedChat(tx, teamId, task.task_id, chatId, chat.owner_sso_id, member.id);
    } else {
      await tx.execute('DELETE FROM weacon_team_orchestrator_chats WHERE team_id = ? AND chat_id = ?', [teamId, chatId]);
    }
    return { chatId, enabled };
  });
}
