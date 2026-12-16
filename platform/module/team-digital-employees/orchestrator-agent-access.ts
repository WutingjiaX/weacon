import 'server-only';

import { createHash, randomUUID } from 'node:crypto';
import type { SessionIdentity } from '../auth';
import { readConfiguredDevboxGrants } from '../agent-configs/devbox-grants';
import { ensureUnifiedAgentStorage } from '../agent-configs/storage';
import type { AgentBoundWorkspace } from '../agent-configs/types';
import { devboxStatusSql } from '../agents/status-sql';
import { executeWeacon, queryWeaconRows, queryOneWeaconRow, withWeaconTransaction, type WeaconTransaction } from '../rds';
import { agentBoundWorkspaceSchemaAvailable, chatCreationLinksSchemaAvailable, orchestratorAgentSchemaAvailable, personalApprovalsSchemaAvailable } from '../rds/schema';
import type { AgentChatTarget } from '../tasks/agent-chats';
import { isChatTreeDeletionActive } from '../tasks/chat-creation-links';
import { chatOperationRequestKey } from '../tasks/chat-operation-requests';
import { canCreateTaskChat } from '../tasks/create-task-chat';
import type { TaskRow } from '../tasks/registry';
import { blockingSetupFailure } from '../tasks/setup-readiness';
import { teamActorIds } from '../teams/http';
import { lockActiveTeamMember } from '../teams/service';
import type { TeamRole } from '../teams/types';
import { listOrchestratorDevices, OrchestratorAccessError, OrchestratorTargetUnavailable, requireCurrentOrchestrator, type OrchestratorSource } from './orchestrator-access';
import type { DigitalEmployeeAgentOption, SharedDigitalEmployeeAgent } from './types';

export interface AgentDispatchSelection {
  device?: { devboxId: string; targetVersion: string };
  parentChatId?: string;
  requirementId?: number;
  taskId?: string;
  fromRequestId?: string;
}

export interface OrchestratorAgentGrant extends Omit<AgentDispatchSelection, 'taskId'> {
  // ownerSsoId/ownerMemberId below identify the Agent configuration principal.
  // Only historical grants lack the separately approved execution device.
  approvalDevice?: {
    devboxId: string; registrationId: number; ownerSsoId: string; memberId: number; ownerName: string;
    boundTaskId?: string;
    agentOnly?: true;
  };
  workspace?: AgentBoundWorkspace;
  source: OrchestratorSource;
  configId: number;
  configRevision: number;
  shareRevision: string;
  ownerMemberId: number;
  ownerSsoId: string;
}

const ownerColumn = "CASE WHEN c.type = 'team' THEN c.created_by ELSE c.owner_sso_id END";
const validScope = "(c.type = 'personal' OR (c.type = 'team' AND c.team_id = share.team_id))";
const selectableScope = "(c.type = 'personal' AND c.owner_sso_id = ? OR c.type = 'team' AND c.team_id = ? AND ? = 'admin')";
const sharedFrom = `FROM weacon_team_digital_employee_agents share
  JOIN weacon_agent_configs c ON c.id = share.agent_config_id AND ${validScope}
  JOIN weacon_agent_config_legacy_ids legacy ON legacy.agent_config_id = c.id AND legacy.legacy_type = c.type
  JOIN weacon_users owner ON owner.sso_id = ${ownerColumn}
  JOIN weacon_team_members member ON member.id = (
    SELECT candidate.id FROM weacon_team_members candidate
      WHERE candidate.team_id = share.team_id AND candidate.user_id IN (owner.email, owner.sso_id)
      ORDER BY FIELD(candidate.user_id, owner.email, owner.sso_id) LIMIT 1
  ) AND member.role IN ('admin', 'member') AND member.id = share.owner_member_id`;

interface SharedAgentRow extends DigitalEmployeeAgentOption {
  legacyId: number;
  ownerSsoId: string;
  ownerName: string;
  ownerEmail: string | null;
  ownerMemberId: number;
  configRevision: number;
  shareRevision: string;
}

const sharedColumns = `c.id, c.type AS scope, c.name, c.description, legacy.legacy_id AS legacyId,
  c.revision AS configRevision, share.revision AS shareRevision, member.id AS ownerMemberId,
  owner.sso_id AS ownerSsoId, owner.email AS ownerEmail, COALESCE(NULLIF(owner.name, ''), NULLIF(owner.username, ''), owner.sso_id) AS ownerName`;

function option(row: DigitalEmployeeAgentOption): DigitalEmployeeAgentOption {
  return { id: Number(row.id), scope: row.scope, name: row.name, description: row.description };
}

export async function getDigitalEmployeeAgentShares(teamId: number, actor: SessionIdentity, role: TeamRole) {
  if (!await orchestratorAgentSchemaAvailable()) return undefined;
  await ensureUnifiedAgentStorage();
  const [shares, options] = await Promise.all([
    queryWeaconRows<SharedAgentRow>(`SELECT ${sharedColumns} ${sharedFrom} WHERE share.team_id = ? ORDER BY c.name, c.id`, [teamId]),
    role === 'observer' ? [] : queryWeaconRows<DigitalEmployeeAgentOption>(
      `SELECT c.id, c.type AS scope, c.name, c.description FROM weacon_agent_configs c
        JOIN weacon_agent_config_legacy_ids legacy ON legacy.agent_config_id = c.id AND legacy.legacy_type = c.type
        JOIN weacon_users u ON u.sso_id = ${ownerColumn}
        JOIN weacon_team_members member ON member.id = (
          SELECT candidate.id FROM weacon_team_members candidate
            WHERE candidate.team_id = ? AND candidate.user_id IN (u.email, u.sso_id)
            ORDER BY FIELD(candidate.user_id, u.email, u.sso_id) LIMIT 1
        ) AND member.role IN ('admin', 'member')
        WHERE ${selectableScope} AND NOT EXISTS (
          SELECT 1 FROM weacon_team_digital_employee_agents share WHERE share.team_id = ? AND share.agent_config_id = c.id AND share.owner_member_id = member.id
        ) ORDER BY c.name, c.id`, [teamId, actor.ssoId, teamId, role, teamId]),
  ]);
  return {
    shared: shares.map((row): SharedDigitalEmployeeAgent => ({
      ...option(row), ownerName: row.ownerName,
      canRemove: row.scope === 'team' ? role === 'admin' : role !== 'observer' && row.ownerSsoId === actor.ssoId,
    })),
    options: options.map(option),
  };
}

export async function setDigitalEmployeeAgentShare(teamId: number, actor: SessionIdentity, id: number, enabled: boolean) {
  if (!await orchestratorAgentSchemaAvailable()) throw new OrchestratorAccessError('Agent 分享需要数据库迁移 083', 503);
  const role = await withWeaconTransaction(async (tx) => {
    const { role } = await lockActiveTeamMember(tx, teamId, teamActorIds(actor));
    if (role === 'observer') throw new OrchestratorAccessError('观察者只能查看 Agent 分享');
    await ensureUnifiedAgentStorage(tx);
    const config = await tx.queryOne<{ ownerSsoId: string }>(`SELECT ${ownerColumn} AS ownerSsoId FROM weacon_agent_configs c
      JOIN weacon_agent_config_legacy_ids legacy ON legacy.agent_config_id = c.id AND legacy.legacy_type = c.type
      WHERE c.id = ? AND ${selectableScope} FOR UPDATE`, [id, actor.ssoId, teamId, role]);
    if (!config) throw new OrchestratorAccessError('仅可分享自己的个人 Agent，团队 Agent 由本团队管理员管理');
    if (enabled) {
      const owner = await tx.queryOne<{ memberId: number }>(`SELECT member.id AS memberId FROM weacon_users u
        JOIN weacon_team_members member ON member.id = (
          SELECT candidate.id FROM weacon_team_members candidate
            WHERE candidate.team_id = ? AND candidate.user_id IN (u.email, u.sso_id)
            ORDER BY FIELD(candidate.user_id, u.email, u.sso_id) LIMIT 1
        ) AND member.role IN ('admin', 'member') WHERE u.sso_id = ?`, [teamId, config.ownerSsoId]);
      if (!owner) throw new OrchestratorAccessError('Agent 所有者需要是团队管理员或成员', 409);
      await tx.execute(`INSERT INTO weacon_team_digital_employee_agents (team_id, agent_config_id, owner_member_id, revision)
        VALUES (?, ?, ?, ?) ON DUPLICATE KEY UPDATE
          revision = IF(owner_member_id = VALUES(owner_member_id), revision, VALUES(revision)),
          owner_member_id = VALUES(owner_member_id)`, [teamId, id, owner.memberId, randomUUID()]);
    } else {
      await tx.execute('DELETE FROM weacon_team_digital_employee_agents WHERE team_id = ? AND agent_config_id = ?', [teamId, id]);
    }
    return role;
  });
  if (!enabled && await personalApprovalsSchemaAvailable()) {
    // Run after releasing the team lock: decisions lock the approval before the team.
    // A concurrent re-share has a new revision and must not close its own requests.
    await executeWeacon(
      `UPDATE weacon_orchestrator_dispatch_approvals p
          SET status = 'failed', failure_code = 'authorization_changed', recorded_at = CURRENT_TIMESTAMP(3),
              input_json = NULL, lease_id = NULL
        WHERE team_id = ? AND agent_config_id = ? AND status IN ('notifying', 'pending') AND decision IS NULL
          AND expires_at > CURRENT_TIMESTAMP(3) AND NOT EXISTS (
            SELECT 1 FROM weacon_team_digital_employee_agents s
            WHERE s.team_id = p.team_id AND s.agent_config_id = p.agent_config_id
              AND s.revision = JSON_UNQUOTE(JSON_EXTRACT(p.input_json, '$.grant.shareRevision'))
          )`, [teamId, id]);
  }
  return getDigitalEmployeeAgentShares(teamId, actor, role);
}

type Device = Awaited<ReturnType<typeof listOrchestratorDevices>>[number];
type DevboxGrants = Awaited<ReturnType<typeof readConfiguredDevboxGrants>>;

function hasDeviceGrant(grants: DevboxGrants, configId: number, registrationId: number, memberId: number, owner: string) {
  return grants.some(g => Number(g.configId) === configId && Number(g.registrationId) === registrationId
    && Number(g.memberId) === memberId && g.ownerSsoId === owner);
}

// Only already discoverable devices may be explicitly targeted. Private
// grants alone allow automatic selection, never general DevBox discovery.
function deviceSelection(source: OrchestratorSource, row: SharedAgentRow, device: Device, grants: DevboxGrants) {
  if (row.scope === 'personal' && ![row.ownerSsoId, row.ownerEmail].includes(device.owner)) return null;
  const agentOnly = row.scope === 'team' && !Number(device.teamShared);
  if (agentOnly && !hasDeviceGrant(grants, Number(row.id), Number(device.slot), Number(device.memberId), device.owner)) return null;
  const targetVersion = createHash('sha256').update(JSON.stringify([
    source.teamId, source.agentId, source.actorSsoId, source.revision, Number(row.id), Number(row.configRevision),
    row.shareRevision, Number(row.ownerMemberId), row.ownerName, device.agentId, device.slot, device.memberId,
    device.owner, device.name, device.ownerName, ...(agentOnly ? ['agent-only'] : []),
  ])).digest('hex');
  return { devboxId: device.agentId, targetVersion };
}

export async function listOrchestratorAgents(source: OrchestratorSource, after: number) {
  if (!await orchestratorAgentSchemaAvailable()) throw new OrchestratorAccessError('Agent 分享需要数据库迁移 083', 503);
  await ensureUnifiedAgentStorage();
  const pageSize = 50;
  if (!await agentBoundWorkspaceSchemaAvailable()) throw new OrchestratorAccessError('工作区发现需要数据库迁移 081', 503);
  const rows = await queryWeaconRows<SharedAgentRow & { boundDevbox: string | null; templateId: number | null }>(
    `SELECT ${sharedColumns}, JSON_UNQUOTE(JSON_EXTRACT(c.bound_workspace, '$.devboxId')) AS boundDevbox,
       c.repository_template_id AS templateId
       ${sharedFrom} WHERE share.team_id = ? AND c.id > ? ORDER BY c.id LIMIT ${pageSize + 1}`, [source.teamId, after]);
  const page = rows.slice(0, pageSize);
  const boxes = page.length ? await queryWeaconRows<{ configId: number; devboxId: string }>(
    `SELECT agent_config_id AS configId, agent_id AS devboxId FROM weacon_agent_config_devboxes
       WHERE agent_config_id IN (${page.map(() => '?').join(',')}) ORDER BY agent_config_id, position`,
    page.map(row => row.id)) : [];
  const devices = new Map((await listOrchestratorDevices(source.teamId)).map(device => [device.agentId, device]));
  const grants = await readConfiguredDevboxGrants(source.teamId, page.map(row => Number(row.id)));
  await requireCurrentOrchestrator(source);
  const agents = page.map(row => {
    const ids = row.boundDevbox ? [row.boundDevbox] : row.templateId
      ? boxes.filter(box => Number(box.configId) === Number(row.id)).map(box => box.devboxId) : [];
    const devboxes = ids.flatMap(id => {
      const device = devices.get(id);
      return device ? deviceSelection(source, row, device, grants) ?? [] : [];
    });
    return { ...option(row), ownerName: row.ownerName, ownerMemberId: Number(row.ownerMemberId),
      workspaceMode: row.boundDevbox ? 'bound' : 'new', devboxes };
  });
  return { ok: true, teamId: source.teamId, sourceDevboxId: source.agentId, agents,
    nextCursor: rows.length > pageSize ? Number(rows[pageSize - 1].id) : null };
}

// The caller is already authorized for this Orchestrator and this receipt. Only the
// original team requirement grants discovery here, independently of DevBox access.
export async function canReadAgentReceiptChat(grant: OrchestratorAgentGrant, taskId: string, chatId: string) {
  if (!grant.requirementId || !grant.shareRevision) return false;
  const chat = await queryOneWeaconRow<{ settings_json: unknown }>(
    `SELECT ch.settings_json ${sharedFrom}
       JOIN weacon_requirements r ON r.team_id = share.team_id AND r.deleted_at IS NULL
       JOIN weacon_tasks t ON t.requirement_id = r.id AND t.workspace_kind = 'task'
         AND t.archived_at IS NULL AND t.status NOT IN ('deleting','delete_failed')
       JOIN weacon_task_chats ch ON ch.task_id = t.task_id AND ch.owner_sso_id = owner.sso_id AND ch.chat_kind = 'agent-chat'
      WHERE share.team_id = ? AND share.agent_config_id = ? AND share.revision = ?
        AND owner.sso_id = ? AND member.id = ? AND r.id = ? AND t.task_id = ? AND ch.chat_id = ?`,
    [grant.source.teamId, grant.configId, grant.shareRevision, grant.ownerSsoId, grant.ownerMemberId,
      grant.requirementId, taskId, chatId]);
  return Boolean(chat && !isChatTreeDeletionActive(chat.settings_json));
}

// A caller can reuse a previous workspace without being given the other owner's Task or Chat ID.
async function previousWorkspace(source: OrchestratorSource, agent: SharedAgentRow, selection: AgentDispatchSelection,
  tx?: WeaconTransaction) {
  const one = tx ? tx.queryOne.bind(tx) : queryOneWeaconRow;
  const prior = await one<{ taskId: string; devboxId: string; approver: string; grant_data: OrchestratorAgentGrant | string }>(
    `SELECT COALESCE(d.bound_task_id, d.task_id) AS taskId, d.devbox_id AS devboxId,
            p.target_owner_sso_id AS approver, d.orchestrator_agent_grant AS grant_data
       FROM weacon_orchestrator_dispatch_approvals p
       JOIN weacon_agent_task_dispatches d ON d.request_id = p.id
         AND d.input_hash = p.input_hash AND d.agent_config_id = p.agent_config_id
       JOIN weacon_chat_message_queue q ON q.chat_id = d.chat_id AND q.message_id = d.first_message_id
      WHERE p.request_key = ? AND p.actor_sso_id = ? AND p.team_id = ? AND p.source_agent_id = ? AND p.chat_id = ?
        AND p.agent_config_id = ? AND d.actor_sso_id = ? AND p.decision = 'approve'
        AND p.status IN ('approved','sent') AND d.orchestrator_agent_grant IS NOT NULL AND q.status = 'succeeded'`,
    [chatOperationRequestKey(source.actorSsoId, selection.fromRequestId!), source.actorSsoId, source.teamId,
      source.agentId, source.chatId ?? '', agent.id, agent.ownerSsoId]);
  if (!prior?.taskId || !prior.devboxId) throw new OrchestratorAccessError('原派单未成功或不属于当前来源和 Agent', 409);
  const grant = typeof prior.grant_data === 'string' ? JSON.parse(prior.grant_data) as OrchestratorAgentGrant : prior.grant_data;
  if ((grant.approvalDevice?.ownerSsoId ?? grant.ownerSsoId) !== prior.approver
    || (grant.approvalDevice && grant.approvalDevice.devboxId !== prior.devboxId)
    || grant.ownerSsoId !== agent.ownerSsoId || grant.parentChatId !== selection.parentChatId || grant.requirementId !== selection.requirementId
    || grant.source.teamId !== source.teamId || grant.configId !== Number(agent.id)
    || grant.shareRevision !== agent.shareRevision || grant.ownerMemberId !== Number(agent.ownerMemberId)
    || (selection.taskId && selection.taskId !== prior.taskId)) {
    throw new OrchestratorAccessError('原派单的需求、总 Chat、授权或 Task 不匹配', 409);
  }
  return prior;
}

async function resolveExistingWorkspace(source: OrchestratorSource, agent: SharedAgentRow, selection: AgentDispatchSelection,
  grants: DevboxGrants, tx?: WeaconTransaction) {
  const previous = selection.fromRequestId ? await previousWorkspace(source, agent, selection, tx) : undefined;
  const taskId = previous?.taskId ?? selection.taskId;
  if (!taskId || !selection.requirementId) throw new OrchestratorAccessError('复用 Task 需要明确的需求和工作区', 400);
  const one = tx ? tx.queryOne.bind(tx) : queryOneWeaconRow;
  // A private pool grant only covers workspaces created by this Agent.
  // Keep the existing ownership and requirement checks for all ad hoc bindings.
  const privateTask = grants.length ? `OR (a.id IN (${grants.map(() => '?').join(',')})
    AND (c.bound_workspace IS NOT NULL OR EXISTS (
      SELECT 1 FROM weacon_agent_task_dispatches origin
       WHERE origin.task_id = t.task_id AND origin.devbox_id = t.agent_id AND origin.agent_config_id = c.id)))` : '';
  const task = await one<TaskRow & { online: string }>(
    `SELECT t.*, ${devboxStatusSql} AS online FROM weacon_tasks t
       JOIN weacon_agents a ON a.agent_id = t.agent_id
       JOIN weacon_agent_configs c ON c.id = ?
      WHERE t.task_id = ? AND t.requirement_id = ?
        AND ((c.type = 'personal' AND a.owner_sso_id IN (?, ?))
          OR (c.type = 'team' AND c.team_id = ? AND (EXISTS (SELECT 1 FROM weacon_devbox_team_shares s
            WHERE s.team_id = c.team_id AND s.agent_id = a.agent_id) ${privateTask})))
        AND ((c.bound_workspace IS NOT NULL
          AND JSON_UNQUOTE(JSON_EXTRACT(c.bound_workspace, '$.taskId')) = t.task_id
          AND JSON_UNQUOTE(JSON_EXTRACT(c.bound_workspace, '$.devboxId')) = t.agent_id)
          OR (c.bound_workspace IS NULL AND t.owner_sso_id IN (?, ?)
            AND EXISTS (SELECT 1 FROM weacon_agent_config_devboxes box
              WHERE box.agent_config_id = c.id AND box.agent_id = t.agent_id)))
        ${tx ? 'FOR UPDATE' : ''}`,
    [agent.id, taskId, selection.requirementId, agent.ownerSsoId, agent.ownerEmail, source.teamId,
      ...grants.map(g => g.registrationId), agent.ownerSsoId, agent.ownerEmail]);
  if (!task || task.task_id !== taskId || task.workspace_kind !== 'task' || task.archived_at
    || task.status === 'deleting' || task.status === 'delete_failed'
    || (previous && previous.devboxId !== task.agent_id) || (selection.device && selection.device.devboxId !== task.agent_id)) {
    throw new OrchestratorAccessError('原 Task 不可用、未就绪或与需求、Agent 工作区不匹配，不会另建 Task', 409);
  }
  if (task.online !== 'online') throw new OrchestratorTargetUnavailable('目标开发机已离线，请在重新连接后重试');
  if (!canCreateTaskChat(task) || blockingSetupFailure(task) || task.setup_status === 'failed') {
    throw new OrchestratorTargetUnavailable('原工作区暂未就绪，请在初始化完成后重试');
  }
  return { taskId: task.task_id, devboxId: task.agent_id };
}

async function requireDispatchParent(source: OrchestratorSource, chatId: string, tx?: WeaconTransaction) {
  if (!await chatCreationLinksSchemaAvailable(tx)) throw new OrchestratorAccessError('调用链暂不可用', 503);
  const one = tx ? tx.queryOne.bind(tx) : queryOneWeaconRow;
  // Lineage is independent of the authenticated source. Only accept an empty Chat created
  // by the same caller through chat create, on this Orchestrator DevBox.
  const parent = await one<{ settings_json: unknown; sourceChatId: string | null; worktree: string }>(
    `SELECT ch.settings_json, link.source_chat_id AS sourceChatId, t.worktree_status AS worktree FROM weacon_task_chats ch
       JOIN weacon_tasks t ON t.task_id = ch.task_id
       JOIN weacon_chat_operation_requests r ON r.chat_id = ch.chat_id AND r.actor_sso_id = ch.owner_sso_id
         AND r.agent_id = t.agent_id AND r.operation = 'create' AND r.status = 'accepted' AND r.orchestrator_team_id IS NULL
       LEFT JOIN weacon_chat_creation_links link ON link.target_chat_id = ch.chat_id
      WHERE ch.chat_id = ? AND ch.owner_sso_id = ? AND ch.chat_kind = 'task-chat' AND ch.session_id IS NULL
        AND t.agent_id = ? AND t.workspace_kind = 'task'
        AND t.archived_at IS NULL AND t.status NOT IN ('deleting','delete_failed')${tx ? ' FOR UPDATE' : ''}`,
    [chatId, source.actorSsoId, source.agentId]);
  if (!parent || parent.sourceChatId !== (source.chatId ?? null) || isChatTreeDeletionActive(parent.settings_json)) {
    throw new OrchestratorAccessError('总 Chat 与创建来源不匹配、已启动或已不可用', 409);
  }
  if (parent.worktree !== 'ready') throw new OrchestratorTargetUnavailable('总 Chat 的工作区暂未就绪，请稍后重试');
}

async function resolveSharedOrchestratorAgent(source: OrchestratorSource, configId: number, tx?: WeaconTransaction,
  selection: AgentDispatchSelection = {}) {
  if (!await orchestratorAgentSchemaAvailable(tx)) throw new OrchestratorAccessError('Agent 分享需要数据库迁移 083', 503);
  await ensureUnifiedAgentStorage(tx);
  if (tx) await tx.queryOne('SELECT id FROM weacon_teams WHERE id = ? FOR UPDATE', [source.teamId]);
  await requireCurrentOrchestrator(source, tx);
  const one = tx ? tx.queryOne.bind(tx) : queryOneWeaconRow;
  if (source.kind !== 'host') {
    const chat = await one<{ settings_json: unknown }>(
      `SELECT settings_json FROM weacon_task_chats WHERE chat_id = ?${tx ? ' FOR UPDATE' : ''}`, [source.chatId]);
    if (!chat || isChatTreeDeletionActive(chat.settings_json)) throw new OrchestratorAccessError('来源 Orchestrator Chat 已不可用');
  }
  const row = await one<SharedAgentRow>(`SELECT ${sharedColumns} ${sharedFrom}
    WHERE share.team_id = ? AND share.agent_config_id = ?${tx ? ' FOR UPDATE' : ''}`, [source.teamId, configId]);
  if (!row) throw new OrchestratorAccessError('该 Agent 已移除分享或其所有者已不可用', 404);
  const target: AgentChatTarget = { scope: row.scope, agentId: Number(row.legacyId),
    ...(row.scope === 'team' ? { teamId: source.teamId } : {}) };
  const grant: OrchestratorAgentGrant = { source, configId, configRevision: Number(row.configRevision),
    shareRevision: row.shareRevision, ownerSsoId: row.ownerSsoId, ownerMemberId: Number(row.ownerMemberId) };
  let requirementName: string | undefined;
  if (selection.requirementId !== undefined) {
    // Both the requester and the Agent owner must still be writers. sharedFrom
    // above verifies the owner. Never change the visibility of a bound Task.
    const requirement = await one<{ name: string; boundId: string | null; linkedId: number | null }>(
      `SELECT r.name, JSON_UNQUOTE(JSON_EXTRACT(c.bound_workspace, '$.taskId')) AS boundId, t.requirement_id AS linkedId
       FROM weacon_requirements r
       JOIN weacon_users u ON u.sso_id = ?
       JOIN weacon_team_members m ON m.id = (
         SELECT candidate.id FROM weacon_team_members candidate
         WHERE candidate.team_id = r.team_id AND candidate.user_id IN (u.email, u.sso_id)
         ORDER BY FIELD(candidate.user_id, u.email, u.sso_id) LIMIT 1
       ) AND m.role IN ('admin', 'member')
       JOIN weacon_agent_configs c ON c.id = ?
       LEFT JOIN weacon_tasks t ON t.task_id = JSON_UNQUOTE(JSON_EXTRACT(c.bound_workspace, '$.taskId'))
       WHERE r.team_id = ? AND r.id = ? AND r.deleted_at IS NULL${tx ? ' FOR UPDATE' : ''}`,
      [source.actorSsoId, configId, source.teamId, selection.requirementId]);
    if (!requirement) throw new OrchestratorAccessError('需求不可用或无权关联此团队需求');
    if (requirement.boundId && Number(requirement.linkedId) !== selection.requirementId) {
      throw new OrchestratorAccessError('Agent 的固定 Task 未关联指定需求，不能自动换绑', 409);
    }
    grant.requirementId = selection.requirementId;
    requirementName = requirement.name;
  }
  if (selection.parentChatId) {
    await requireDispatchParent(source, selection.parentChatId, tx);
    grant.parentChatId = selection.parentChatId;
  }
  const grants = row.scope === 'team' ? await readConfiguredDevboxGrants(source.teamId, [configId], tx) : [];
  if (selection.taskId || selection.fromRequestId) {
    grant.workspace = await resolveExistingWorkspace(source, row, selection, grants, tx);
    if (selection.fromRequestId) grant.fromRequestId = selection.fromRequestId;
  }
  if (selection.device) {
    const [device] = await listOrchestratorDevices(source.teamId, selection.device.devboxId, tx);
    if (!device || device.agentId !== selection.device.devboxId
      || deviceSelection(source, row, device, grants)?.targetVersion !== selection.device.targetVersion) {
      throw new OrchestratorAccessError('Agent 或所选 DevBox 已变更，请重新确认派单计划', 409);
    }
    grant.device = selection.device;
  }
  return { target, grant, grants, name: row.name, requirementName, owner: { ssoId: row.ownerSsoId, email: row.ownerEmail ?? '', username: row.ownerName } };
}

// Resolve the machine owner from the registration, not from the Agent share,
// the Task owner, or the optional directory of digitally shared machines.
async function approvalDevice(grant: OrchestratorAgentGrant, grants: DevboxGrants, devboxId: string, boundTaskId?: string, tx?: WeaconTransaction) {
  const one = tx ? tx.queryOne.bind(tx) : queryOneWeaconRow;
  const box = await one<{ registrationId: number; ownerSsoId: string; memberId: number; ownerName: string;
    deviceName: string; online: string; standardAccess: number }>(
    `SELECT a.id AS registrationId, u.sso_id AS ownerSsoId, m.id AS memberId, ${devboxStatusSql} AS online,
       COALESCE(NULLIF(TRIM(u.name), ''), NULLIF(TRIM(u.username), ''), CONCAT('成员 #', m.id)) AS ownerName,
       COALESCE(NULLIF(a.name, ''), NULLIF(a.hostname, ''), a.agent_id) AS deviceName,
       (c.type = 'personal' OR EXISTS (SELECT 1 FROM weacon_devbox_team_shares s
          WHERE s.team_id = c.team_id AND s.agent_id = a.agent_id)) AS standardAccess
       FROM weacon_agents a
       JOIN weacon_users u ON u.sso_id = a.owner_sso_id
       JOIN weacon_team_members m ON m.id = (
         SELECT candidate.id FROM weacon_team_members candidate
          WHERE candidate.team_id = ? AND candidate.user_id IN (u.email, u.sso_id)
          ORDER BY FIELD(candidate.user_id, u.email, u.sso_id) LIMIT 1
       ) AND m.role IN ('admin','member')
       JOIN weacon_agent_configs c ON c.id = ? AND c.revision = ?
       JOIN weacon_team_digital_employee_agents share ON share.agent_config_id = c.id
         AND share.team_id = ? AND share.revision = ? AND share.owner_member_id = ?
       WHERE a.agent_id = ? AND ((c.type = 'personal' AND c.owner_sso_id = u.sso_id)
         OR (c.type = 'team' AND c.team_id = share.team_id))
         AND ${boundTaskId ? `JSON_UNQUOTE(JSON_EXTRACT(c.bound_workspace, '$.devboxId')) = a.agent_id
           AND JSON_UNQUOTE(JSON_EXTRACT(c.bound_workspace, '$.taskId')) = ?
           AND EXISTS (SELECT 1 FROM weacon_tasks t WHERE t.task_id = ? AND t.agent_id = a.agent_id)`
          : `c.bound_workspace IS NULL AND EXISTS (SELECT 1 FROM weacon_agent_config_devboxes d
            WHERE d.agent_config_id = c.id AND d.agent_id = a.agent_id)`}
         ${tx ? 'FOR UPDATE' : ''}`,
    [grant.source.teamId, grant.configId, grant.configRevision, grant.source.teamId,
      grant.shareRevision, grant.ownerMemberId, devboxId, ...(boundTaskId ? [boundTaskId, boundTaskId] : [])]);
  if (!box || (grant.device && devboxId !== grant.device.devboxId) || (grant.workspace && devboxId !== grant.workspace.devboxId)) {
    throw new OrchestratorAccessError('目标 DevBox、机主或工作区授权已失效，请重新规划', 409);
  }
  const approved = grant.approvalDevice;
  // Older approvals require personal ownership or a team share. Never switch authorization
  // sources on a pending approval, even if the machine and owner still match.
  const agentOnly = approved ? approved.agentOnly === true : !Number(box.standardAccess);
  if (agentOnly ? !hasDeviceGrant(grants, grant.configId, Number(box.registrationId), Number(box.memberId), box.ownerSsoId)
    : !Number(box.standardAccess)) {
    throw new OrchestratorAccessError('目标 DevBox 授权已失效，请重新规划', 409);
  }
  const device = { devboxId, registrationId: Number(box.registrationId), ownerSsoId: box.ownerSsoId,
    memberId: Number(box.memberId), ownerName: box.ownerName, boundTaskId, ...(agentOnly ? { agentOnly: true as const } : {}) };
  if (approved && (device.registrationId !== approved.registrationId || device.ownerSsoId !== approved.ownerSsoId
    || device.memberId !== approved.memberId)) {
    throw new OrchestratorAccessError('目标 DevBox 或机主已变更，请重新申请审批', 409);
  }
  if (box.online !== 'online') throw new OrchestratorTargetUnavailable('目标开发机已离线，请在重新连接后重试');
  return { device, deviceName: box.deviceName };
}

export async function planAgentApproval(source: OrchestratorSource, configId: number, selection: AgentDispatchSelection) {
  const { grant, grants, owner, target } = await resolveSharedOrchestratorAgent(source, configId, undefined, selection);
  const { resolveDispatchConfig, newWorkspaceConfig, chooseNewDispatchWorkspace } = await import('../tasks/agent-task-dispatch');
  const config = await resolveDispatchConfig(owner, target);
  const workspace = grant.workspace ?? config.boundWorkspace;
  if (config.globalId !== configId || (selection.device && (workspace
    ? workspace.devboxId !== selection.device.devboxId : !config.devboxIds?.includes(selection.device.devboxId)))) {
    throw new OrchestratorAccessError('所选 DevBox 不在该 Agent 的工作区配置内', 409);
  }
  // Probe outside the transaction. The locked check on insert verifies the
  // same registration, membership, configuration and workspace again.
  const devboxId = workspace?.devboxId ??
    (await chooseNewDispatchWorkspace(owner, target, newWorkspaceConfig(config), grant)).devboxId;
  const { device } = await approvalDevice(grant, grants, devboxId, config.boundWorkspace?.taskId);
  grant.approvalDevice = device;
  // Machine names are only visible through the existing shared directory.
  const [shared] = await listOrchestratorDevices(source.teamId, devboxId);
  const devboxName = shared?.owner === device.ownerSsoId ? shared.name : undefined;
  await requireCurrentOrchestrator(source);
  // The empty parent Chat may be created after planning. It is independently
  // authorized on dispatch and must already match when reusing a prior request.
  const approvalVersion = createHash('sha256').update(JSON.stringify([
    source.teamId, source.agentId, source.actorSsoId, source.revision, source.chatId, configId,
    grant.configRevision, grant.shareRevision, grant.ownerMemberId, grant.ownerSsoId, grant.requirementId,
    grant.workspace?.taskId, grant.fromRequestId, grant.device?.targetVersion, device, devboxName,
  ])).digest('hex');
  return { grant, preview: { ok: true, teamId: source.teamId, sourceDevboxId: source.agentId,
    agentConfigId: configId, devboxName, approverName: device.ownerName, approverMemberId: device.memberId, approvalVersion } };
}

export async function validateOrchestratorAgentGrant(grant: OrchestratorAgentGrant, tx?: WeaconTransaction) {
  const device = grant.approvalDevice;
  if (!device) throw new OrchestratorAccessError('旧工单未锁定 DevBox 和机主，请重新申请审批', 409);
  // Protocol 15 approvals never captured a share. A subsequent share cannot authorize them.
  if (!grant.shareRevision) throw new OrchestratorAccessError('原派单缺少 Agent 分享授权，请重新申请审批', 409);
  const current = await resolveSharedOrchestratorAgent(grant.source, grant.configId, tx, { ...grant, taskId: grant.workspace?.taskId });
  if (current.grant.shareRevision !== grant.shareRevision || current.grant.configRevision !== grant.configRevision
    || current.grant.ownerSsoId !== grant.ownerSsoId || current.grant.ownerMemberId !== grant.ownerMemberId
    || current.grant.workspace?.devboxId !== grant.workspace?.devboxId || current.grant.workspace?.taskId !== grant.workspace?.taskId) {
    throw new OrchestratorAccessError('Agent 授权、配置或所有者已变更，请重新提交', 409);
  }
  const checked = await approvalDevice(grant, current.grants, device.devboxId, device.boundTaskId, tx);
  current.grant.approvalDevice = device;
  return { ...current, deviceName: checked.deviceName, approver: device };
}
