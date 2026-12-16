import 'server-only';
import type { SessionIdentity } from '../auth';
import { devboxStatusSql } from '../agents/status-sql';
import { queryWeaconRows, type WeaconTransaction } from '../rds';
import { agentDevboxGrantsSchemaAvailable } from '../rds/schema';
import { UserAgentConfigError } from './files';
import type { AgentBoundWorkspace, AgentDevboxGrant } from './types';

// Grants belong to one configuration, device registration and admin membership.
// They never participate in general DevBox discovery or Task authorization.
const activeGrant = `FROM weacon_agent_devbox_grants g
  JOIN weacon_agents a ON a.id = g.devbox_id AND a.owner_sso_id = g.owner_sso_id
  JOIN weacon_agent_configs c ON c.id = g.agent_config_id AND c.type = 'team'
  JOIN weacon_team_members issuer ON issuer.id = g.owner_member_id AND issuer.team_id = c.team_id AND issuer.role = 'admin'`;

export async function readAgentDevboxGrants(configId: number, tx?: WeaconTransaction) {
  if (!await agentDevboxGrantsSchemaAvailable(tx)) return [];
  const query = tx ? tx.query.bind(tx) : queryWeaconRows;
  return query<AgentDevboxGrant>(`SELECT a.agent_id AS id, g.task_id AS taskId, ${devboxStatusSql} AS status
    ${activeGrant} WHERE g.agent_config_id = ?${tx ? ' FOR UPDATE' : ''}`, [configId]);
}

// Only the active workspace mode counts. An Agent can retain a pool while
// bound to a Task, but that pool cannot authorize the binding (or vice versa).
export async function readConfiguredDevboxGrants(teamId: number, configIds: number[], tx?: WeaconTransaction) {
  if (!configIds.length || !await agentDevboxGrantsSchemaAvailable(tx)) return [];
  const query = tx ? tx.query.bind(tx) : queryWeaconRows;
  return query<{ configId: number; registrationId: number; memberId: number; ownerSsoId: string }>(
    `SELECT g.agent_config_id AS configId, g.devbox_id AS registrationId,
            g.owner_member_id AS memberId, g.owner_sso_id AS ownerSsoId
       ${activeGrant}
      WHERE c.team_id = ? AND g.agent_config_id IN (${configIds.map(() => '?').join(',')})
        AND g.task_id = IF(c.bound_workspace IS NULL, '', JSON_UNQUOTE(JSON_EXTRACT(c.bound_workspace, '$.taskId')))
        ${tx ? 'FOR UPDATE' : ''}`, [teamId, ...configIds]);
}

/** Caller has checked team membership and the configured workspace. Alias a is the target DevBox. */
export function teamDispatchAccess(teamId: number, configId?: number, taskId = '') {
  const shared = 'EXISTS (SELECT 1 FROM weacon_devbox_team_shares s WHERE s.team_id = ? AND s.agent_id = a.agent_id)';
  if (!configId) return { sql: shared, params: [teamId] };
  return {
    sql: `(${shared} OR EXISTS (SELECT 1 FROM weacon_agent_devbox_grants g
      JOIN weacon_team_members issuer ON issuer.id = g.owner_member_id AND issuer.team_id = ? AND issuer.role = 'admin'
      WHERE g.agent_config_id = ? AND g.task_id = ? AND g.devbox_id = a.id AND g.owner_sso_id = a.owner_sso_id))`,
    params: [teamId, teamId, configId, taskId],
  };
}

/** Only the dispatch actor can read their own receipt. The outer query supplies d and filters actor_sso_id. */
export function dispatchReceiptGrant(ids: string[]) {
  const slots = ids.map(() => '?').join(',');
  return {
    sql: `EXISTS (SELECT 1 ${activeGrant}
      JOIN weacon_teams team ON team.id = c.team_id AND team.archived_at IS NULL
      JOIN weacon_team_members sender ON sender.id = (
        SELECT m.id FROM weacon_team_members m WHERE m.team_id = team.id AND m.user_id IN (${slots})
        ORDER BY FIELD(m.user_id, ${slots}) LIMIT 1
      )
      WHERE g.agent_config_id = d.agent_config_id AND a.agent_id = d.devbox_id
        AND g.task_id = COALESCE(d.bound_task_id, '') AND sender.role IN ('admin', 'member')
        AND d.orchestrator_agent_grant IS NULL)`,
    params: [...ids, ...ids],
  };
}

/** Editors can retain an existing grant for the same Agent and Task. Only an admin can grant their own device. */
export async function writeTeamDevboxGrants(tx: WeaconTransaction, actor: SessionIdentity, teamId: number,
  configId: number, target: string[] | AgentBoundWorkspace | null) {
  const pool = Array.isArray(target);
  const devboxIds = pool ? target : target ? [target.devboxId] : [];
  const taskId = pool ? '' : target?.taskId;
  const ids = (await import('../teams/http')).teamActorIds(actor);
  const slots = ids.map(() => '?').join(',');
  const boxes = devboxIds.length ? await tx.query<{
    id: number; agent_id: string; owner_sso_id: string; shared: number; owner: number; previous: number | null;
  }>(`SELECT a.id, a.agent_id, a.owner_sso_id, (s.team_id IS NOT NULL) AS shared,
      (a.owner_sso_id IN (${slots})) AS owner, issuer.id AS previous
    FROM weacon_agents a
    LEFT JOIN weacon_devbox_team_shares s ON s.agent_id = a.agent_id AND s.team_id = ?
    LEFT JOIN weacon_agent_devbox_grants g ON g.devbox_id = a.id AND g.owner_sso_id = a.owner_sso_id
      AND g.agent_config_id = ? AND g.task_id = ?
    LEFT JOIN weacon_team_members issuer ON issuer.id = g.owner_member_id AND issuer.team_id = ? AND issuer.role = 'admin'
    WHERE a.agent_id IN (${devboxIds.map(() => '?').join(',')}) FOR UPDATE`,
  [...ids, teamId, configId, taskId ?? '', teamId, ...devboxIds]) : [];
  if (boxes.length !== devboxIds.length || boxes.some(box => !devboxIds.includes(box.agent_id)
    || (!box.shared && !box.owner && !box.previous))) {
    if (pool) throw new UserAgentConfigError('部分 DevBox 已不在可选范围，请刷新后重试', 409);
    throw new UserAgentConfigError('指定的工作区不存在或当前无权使用', 403);
  }
  await tx.execute(`DELETE FROM weacon_agent_devbox_grants WHERE agent_config_id = ? AND task_id ${pool ? '=' : '<>'} ''`, [configId]);
  const privateBoxes = boxes.filter(box => !box.shared);
  if (!privateBoxes.length) return;
  const member = privateBoxes.some(box => !box.previous) ? await tx.queryOne<{ id: number; role: string }>(`SELECT id, role FROM weacon_team_members
    WHERE team_id = ? AND user_id IN (${slots}) ORDER BY FIELD(user_id, ${slots}) LIMIT 1 FOR UPDATE`,
  [teamId, ...ids, ...ids]) : null;
  const values = privateBoxes.flatMap(box => {
    const issuer = box.previous ?? (box.owner && member?.role === 'admin' ? member.id : null);
    if (!issuer) throw new UserAgentConfigError('只有团队管理员可以将自己的未共享 DevBox 授权给团队 Agent', 403);
    return [configId, taskId, box.id, box.owner_sso_id, issuer];
  });
  await tx.execute(`INSERT INTO weacon_agent_devbox_grants (agent_config_id, task_id, devbox_id, owner_sso_id, owner_member_id)
    VALUES ${privateBoxes.map(() => '(?, ?, ?, ?, ?)').join(',')}`,
  values);
}
