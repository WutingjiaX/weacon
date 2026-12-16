import 'server-only';

import { randomUUID } from 'node:crypto';
import { listConfigSummaries, readConfigReference } from '../agent-configs/store';
import { devboxStatusSql } from '../agents/status-sql';
import type { SessionIdentity } from '../auth';
import { queryWeaconRows, queryOneWeaconRow, withWeaconTransaction, type WeaconTransaction } from '../rds';
import { teamDigitalEmployeeConfigSchemaAvailable, teamOrchestratorSchemaAvailable } from '../rds/schema';
import { TeamError, teamErrors } from '../teams/errors';
import { teamActorIds } from '../teams/http';
import { lockActiveTeamMember, requireActiveTeamMember } from '../teams/service';
import { getDigitalEmployeeAgentShares } from './orchestrator-agent-access';
import { requireOrchestratorQueueReady } from './orchestrator-access';
import { isChatProvider } from '../tasks/providers';
import type {
  DevboxOption, OrchestratorConfig, OrchestratorInput, SharedDevbox, TaskOption, TeamAgentOption, TeamDigitalEmployeeConfig,
} from './types';

export class TeamDigitalEmployeeSchemaUnavailable extends Error {
  constructor() {
    super('数字员工配置需要数据库迁移 079');
  }
}

async function ensureConfigSchema() {
  if (!await teamDigitalEmployeeConfigSchemaAvailable()) throw new TeamDigitalEmployeeSchemaUnavailable();
}

const devboxNameSql = "COALESCE(NULLIF(a.name, ''), NULLIF(a.hostname, ''), LEFT(a.agent_id, 8))";
const activeTaskSql = "t.workspace_kind = 'task' AND t.archived_at IS NULL";

function ownerFilter(ids: string[]): string {
  return `a.owner_sso_id IN (${ids.map(() => '?').join(',')})`;
}

async function listOwnDevboxes(ids: string[]): Promise<DevboxOption[]> {
  return queryWeaconRows<DevboxOption>(
    `SELECT a.agent_id AS id, ${devboxNameSql} AS name, ${devboxStatusSql} AS status
       FROM weacon_agents a WHERE ${ownerFilter(ids)}
       ORDER BY a.last_report_at DESC, a.id DESC`,
    ids,
  );
}

async function listSharedDevboxes(teamId: number, ids: string[], tx?: WeaconTransaction): Promise<SharedDevbox[]> {
  const query = tx ? tx.query.bind(tx) : queryWeaconRows;
  const rows = await query<Omit<SharedDevbox, 'isMine'> & { isMine: number }>(
    `SELECT a.agent_id AS id, ${devboxNameSql} AS name, ${devboxStatusSql} AS status,
            COALESCE(NULLIF(TRIM(u.name), ''), NULLIF(TRIM(u.username), ''), m.user_id) AS ownerName,
            ${ownerFilter(ids)} AS isMine
       FROM weacon_team_digital_employee_configs c
       JOIN weacon_team_members m ON m.id = c.shared_by_member_id AND m.team_id = c.team_id
       JOIN weacon_agents a ON a.id = c.devbox_id AND a.owner_sso_id = c.devbox_owner_sso_id
       LEFT JOIN weacon_users u ON u.sso_id = a.owner_sso_id
      WHERE c.team_id = ? AND c.slot > 0
      ORDER BY name, a.id`,
    [...ids, teamId],
  );
  return rows.map((row) => ({ ...row, isMine: Boolean(Number(row.isMine)) }));
}

async function readOrchestrator(teamId: number, orchestratorAvailable: boolean): Promise<OrchestratorConfig | null> {
  const row = await queryOneWeaconRow<{
    devboxId: string | null; devboxName: string;
    taskId: string | null; taskName: string;
    provider: string; teamAgentId: number; teamAgentName: string | null; enabled?: number;
  }>(
    `SELECT a.agent_id AS devboxId, ${devboxNameSql} AS devboxName,
            t.task_id AS taskId, t.name AS taskName, c.ai_agent_provider AS provider,
            c.team_agent_id AS teamAgentId, config.name AS teamAgentName
            ${orchestratorAvailable ? ', c.orchestrator_revision IS NOT NULL AS enabled' : ''}
       FROM weacon_team_digital_employee_configs c
       LEFT JOIN weacon_agents a ON a.id = c.devbox_id AND a.owner_sso_id = c.devbox_owner_sso_id
       LEFT JOIN weacon_tasks t ON t.task_id = c.task_id AND t.agent_id = a.agent_id AND ${activeTaskSql}
       LEFT JOIN weacon_agent_config_legacy_ids legacy
         ON legacy.legacy_type = 'team' AND legacy.legacy_id = c.team_agent_id
       LEFT JOIN weacon_agent_configs config
         ON config.id = legacy.agent_config_id AND config.type = 'team' AND config.team_id = c.team_id
      WHERE c.team_id = ? AND c.slot = 0`,
    [teamId],
  );
  return row && {
    devbox: row.devboxId ? { id: row.devboxId, name: row.devboxName } : null,
    task: row.taskId ? { id: row.taskId, name: row.taskName } : null,
    provider: isChatProvider(row.provider) ? row.provider : null,
    teamAgent: row.teamAgentName === null ? null : { id: Number(row.teamAgentId), name: row.teamAgentName },
    ...(orchestratorAvailable ? { enabled: Boolean(row.enabled) } : {}),
  };
}

export async function getTeamDigitalEmployeeConfig(
  teamId: number, actor: SessionIdentity,
): Promise<TeamDigitalEmployeeConfig> {
  const ids = teamActorIds(actor);
  const role = await requireActiveTeamMember(teamId, ids);
  const canEditOrchestrator = role === 'admin';
  await ensureConfigSchema();
  const orchestratorAvailable = await teamOrchestratorSchemaAvailable();
  const [orchestrator, ownDevboxes, sharedDevboxes, teamAgents, agentShares] = await Promise.all([
    readOrchestrator(teamId, orchestratorAvailable),
    listOwnDevboxes(ids),
    listSharedDevboxes(teamId, ids),
    canEditOrchestrator ? listConfigSummaries(actor, { type: 'team', teamId }) : [],
    getDigitalEmployeeAgentShares(teamId, actor, role),
  ]);
  return {
    canEditOrchestrator, orchestrator, ownDevboxes, sharedDevboxes, orchestratorAvailable,
    agentShares,
    teamAgents: teamAgents.map(({ id, name }) => ({ id, name })),
  };
}

export async function listOrchestratorTasks(teamId: number, actor: SessionIdentity, devboxId: string): Promise<TaskOption[]> {
  const ids = teamActorIds(actor);
  if (await requireActiveTeamMember(teamId, ids) !== 'admin') throw teamErrors.notAdmin();
  await ensureConfigSchema();
  return queryWeaconRows<TaskOption>(
    `SELECT t.task_id AS id, t.name FROM weacon_agents a
       JOIN weacon_tasks t ON t.agent_id = a.agent_id
      WHERE a.agent_id = ? AND ${ownerFilter(ids)} AND ${activeTaskSql}
      ORDER BY (t.pinned_at IS NOT NULL) DESC, t.pinned_at DESC, t.created_at DESC, t.id DESC`,
    [devboxId, ...ids],
  );
}

async function lockOwnedDevbox(tx: WeaconTransaction, devboxId: string, ids: string[]) {
  const devbox = await tx.queryOne<{ rowId: number; id: string; name: string; ownerId: string }>(
    `SELECT a.id AS rowId, a.agent_id AS id, ${devboxNameSql} AS name, a.owner_sso_id AS ownerId
       FROM weacon_agents a WHERE a.agent_id = ? AND ${ownerFilter(ids)} FOR UPDATE`,
    [devboxId, ...ids],
  );
  if (!devbox) throw new TeamError('请选择自己名下的开发机', 404, 'DEVBOX_NOT_OWNED');
  return devbox;
}

export async function saveOrchestrator(
  teamId: number, actor: SessionIdentity, input: OrchestratorInput,
): Promise<OrchestratorConfig> {
  const ids = teamActorIds(actor);
  await ensureConfigSchema();
  const orchestratorAvailable = await teamOrchestratorSchemaAvailable();
  // Older clients can still explicitly save a disabled configuration.
  const enabled = input.enabled ?? orchestratorAvailable;
  if (enabled && !orchestratorAvailable) throw new TeamError('启用 Orchestrator 需要数据库迁移 079', 409, 'ORCHESTRATOR_SCHEMA_REQUIRED');
  return withWeaconTransaction(async (tx) => {
    if ((await lockActiveTeamMember(tx, teamId, ids)).role !== 'admin') throw teamErrors.notAdmin();
    const devbox = await lockOwnedDevbox(tx, input.devboxId, ids);
    if (enabled) requireOrchestratorQueueReady();
    let task: TaskOption | null = null;
    let teamAgent: TeamAgentOption | null = null;
    if (input.taskId !== undefined) {
      task = await tx.queryOne<TaskOption>(
        `SELECT t.task_id AS id, t.name FROM weacon_tasks t
          WHERE t.task_id = ? AND t.agent_id = ? AND ${activeTaskSql} FOR UPDATE`,
        [input.taskId, devbox.id],
      );
      if (!task) throw new TeamError('请选择该开发机上的未归档 Task', 400, 'INVALID_ORCHESTRATOR_TASK');
      const agent = await readConfigReference(actor, { type: 'team', teamId }, input.teamAgentId, tx);
      teamAgent = { id: agent.id, name: agent.name };
    }
    const previous = enabled ? await tx.queryOne<{ orchestrator_revision: string | null }>(
      `SELECT orchestrator_revision FROM weacon_team_digital_employee_configs
        WHERE team_id = ? AND slot = 0 AND devbox_id = ? AND devbox_owner_sso_id = ?
          AND ai_agent_provider = ? AND team_agent_id = ?`,
      [teamId, devbox.rowId, devbox.ownerId, input.provider ?? '', teamAgent?.id ?? 0],
    ) : null;
    await tx.execute(
      `INSERT INTO weacon_team_digital_employee_configs
         (team_id, slot, devbox_id, devbox_owner_sso_id, task_id, ai_agent_provider, team_agent_id)
       VALUES (?, 0, ?, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE devbox_id = VALUES(devbox_id), devbox_owner_sso_id = VALUES(devbox_owner_sso_id),
         task_id = VALUES(task_id), ai_agent_provider = VALUES(ai_agent_provider), team_agent_id = VALUES(team_agent_id)`,
      // Keep migration 079's non-null shortcut columns compatible with existing releases.
      [teamId, devbox.rowId, devbox.ownerId, task?.id ?? '', input.provider ?? '', teamAgent?.id ?? 0],
    );
    if (orchestratorAvailable) {
      if (enabled) requireOrchestratorQueueReady();
      await tx.execute(
        'UPDATE weacon_team_digital_employee_configs SET orchestrator_revision = ? WHERE team_id = ? AND slot = 0',
        [enabled ? previous?.orchestrator_revision ?? randomUUID() : null, teamId],
      );
    }
    return {
      devbox: { id: devbox.id, name: devbox.name },
      task,
      provider: input.provider ?? null,
      teamAgent,
      ...(orchestratorAvailable ? { enabled } : {}),
    };
  });
}

export async function removeOrchestrator(teamId: number, actor: SessionIdentity): Promise<void> {
  await ensureConfigSchema();
  await withWeaconTransaction(async (tx) => {
    if ((await lockActiveTeamMember(tx, teamId, teamActorIds(actor))).role !== 'admin') throw teamErrors.notAdmin();
    await tx.execute('DELETE FROM weacon_team_digital_employee_configs WHERE team_id = ? AND slot = 0', [teamId]);
  });
}

export async function setDevboxSharedWithDigitalEmployees(
  teamId: number, actor: SessionIdentity, devboxId: string, shared: boolean,
): Promise<SharedDevbox[]> {
  const ids = teamActorIds(actor);
  await ensureConfigSchema();
  return withWeaconTransaction(async (tx) => {
    const member = await lockActiveTeamMember(tx, teamId, ids);
    const devbox = await lockOwnedDevbox(tx, devboxId, ids);
    if (shared) {
      // A new owner or membership must not inherit the old sharing row's grants.
      await tx.execute(
        `DELETE FROM weacon_team_digital_employee_configs
          WHERE team_id = ? AND slot = ? AND (devbox_owner_sso_id <> ? OR shared_by_member_id <> ?)`,
        [teamId, devbox.rowId, devbox.ownerId, member.id],
      );
      await tx.execute(
        `INSERT INTO weacon_team_digital_employee_configs
           (team_id, slot, devbox_id, devbox_owner_sso_id, shared_by_member_id)
         VALUES (?, ?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE devbox_owner_sso_id = VALUES(devbox_owner_sso_id),
           shared_by_member_id = VALUES(shared_by_member_id)`,
        [teamId, devbox.rowId, devbox.rowId, devbox.ownerId, member.id],
      );
    } else {
      await tx.execute(
        `DELETE FROM weacon_team_digital_employee_configs
          WHERE team_id = ? AND slot = ? AND devbox_owner_sso_id = ?`,
        [teamId, devbox.rowId, devbox.ownerId],
      );
    }
    return listSharedDevboxes(teamId, ids, tx);
  });
}
