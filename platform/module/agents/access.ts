import 'server-only';

import type { SessionIdentity } from '../auth';
import { queryWeaconRows, queryOneWeaconRow, withWeaconTransaction } from '../rds';
import { ensureDevboxSharingSchema } from '../rds/schema';
import { teamActorIds } from '../teams/http';
import { getAgent, type AgentRow } from './registry';
import { devboxStatusSql } from './status-sql';

export type DevboxAccessRole = 'owner' | 'shared';

export interface SharedTeam {
  id: number;
  name: string;
}

export interface AccessibleAgent extends AgentRow {
  access_role: DevboxAccessRole;
  is_shared: boolean;
  owner_name: string | null;
  shared_teams: SharedTeam[];
}

export class DevboxAccessError extends Error {
  readonly status = 403;

  constructor() {
    super('DevBox 不存在或无权使用');
    this.name = 'DevboxAccessError';
  }
}

export class DevboxSharingError extends Error {
  constructor(readonly status: 400 | 403 | 404, message: string) {
    super(message);
    this.name = 'DevboxSharingError';
  }
}

function placeholders(values: readonly unknown[]): string {
  return values.map(() => '?').join(',');
}

/** DevBox discovery predicate for queries that alias weacon_agents as a. */
export function devboxUsePredicate(ids: readonly string[]) {
  const slots = placeholders(ids);
  return {
    sql: `(a.owner_sso_id IN (${slots}) OR EXISTS (
      SELECT 1 FROM weacon_devbox_team_shares share
      JOIN weacon_teams team ON team.id = share.team_id AND team.archived_at IS NULL
      LEFT JOIN weacon_team_members member ON member.team_id = team.id
      WHERE share.agent_id = a.agent_id
        AND (team.created_by IN (${slots}) OR (member.user_id IN (${slots}) AND member.role IN ('admin', 'member')))
    ))`,
    params: [...ids, ...ids, ...ids],
  };
}

async function accessibleDevboxIds(agentIds: readonly string[], identity: SessionIdentity): Promise<Set<string>> {
  if (agentIds.length === 0) return new Set();
  await ensureDevboxSharingSchema();
  const access = devboxUsePredicate(teamActorIds(identity));
  const rows = await queryWeaconRows<{ agent_id: string }>(
    `SELECT a.agent_id
       FROM weacon_agents a
      WHERE a.agent_id IN (${placeholders(agentIds)})
        AND ${access.sql}`,
    [...agentIds, ...access.params],
  );
  return new Set(rows.map((row) => row.agent_id));
}

export async function canUseDevbox(agentId: string, identity: SessionIdentity): Promise<boolean> {
  return (await accessibleDevboxIds([agentId], identity)).has(agentId);
}

/** Authorize a batch in one query with the same ownership/share rules as a single DevBox. */
export async function requireDevboxUses(agentIds: readonly string[], identity: SessionIdentity): Promise<void> {
  const allowed = await accessibleDevboxIds(agentIds, identity);
  if (agentIds.some((id) => !allowed.has(id))) throw new DevboxAccessError();
}

export async function requireDevboxUse(agentId: string, identity: SessionIdentity): Promise<AgentRow> {
  if (!(await canUseDevbox(agentId, identity))) throw new DevboxAccessError();
  const agent = await getAgent(agentId);
  if (!agent) throw new DevboxAccessError();
  return agent;
}

export async function requireDevboxOwner(agentId: string, identity: SessionIdentity): Promise<AgentRow> {
  const agent = await getAgent(agentId);
  if (!agent || !teamActorIds(identity).includes(agent.owner_sso_id ?? '')) {
    throw new DevboxSharingError(404, 'DevBox 不存在');
  }
  return agent;
}

export async function listAccessibleAgents(identity: SessionIdentity): Promise<AccessibleAgent[]> {
  await ensureDevboxSharingSchema();
  const ids = teamActorIds(identity);
  const access = devboxUsePredicate(ids);
  const rows = await queryWeaconRows<Omit<AccessibleAgent, 'is_shared' | 'shared_teams'>>(
    `SELECT DISTINCT a.*,
       COALESCE(NULLIF(TRIM(devbox_owner.name), ''), NULLIF(TRIM(devbox_owner.username), '')) AS owner_name,
       TIMESTAMPDIFF(SECOND, a.last_report_at, CURRENT_TIMESTAMP) AS report_age_seconds,
       TIMESTAMPDIFF(SECOND, a.last_connected_at, CURRENT_TIMESTAMP) AS channel_age_seconds,
       ${devboxStatusSql} AS status,
       CASE WHEN a.owner_sso_id IN (${placeholders(ids)}) THEN 'owner' ELSE 'shared' END AS access_role
     FROM weacon_agents a
     LEFT JOIN weacon_users devbox_owner ON devbox_owner.sso_id = a.owner_sso_id
     WHERE ${access.sql}
     ORDER BY a.last_report_at DESC`,
    [...ids, ...access.params],
  );
  return Promise.all(rows.map(async (agent) => ({
    ...agent,
    is_shared: agent.access_role === 'shared',
    shared_teams: await listVisibleSharedTeams(agent.agent_id, identity, agent.access_role === 'owner'),
  })));
}

async function listVisibleSharedTeams(agentId: string, identity: SessionIdentity, owner: boolean): Promise<SharedTeam[]> {
  const ids = teamActorIds(identity);
  return queryWeaconRows<SharedTeam>(
    `SELECT DISTINCT team.id, team.name
       FROM weacon_devbox_team_shares share
       JOIN weacon_teams team ON team.id = share.team_id AND team.archived_at IS NULL
       LEFT JOIN weacon_team_members member ON member.team_id = team.id
      WHERE share.agent_id = ?
        AND (? = 1 OR team.created_by IN (${placeholders(ids)}) OR (member.user_id IN (${placeholders(ids)}) AND member.role IN ('admin', 'member')))
      ORDER BY team.name, team.id`,
    [agentId, owner ? 1 : 0, ...ids, ...ids],
  );
}

export async function getDevboxSharing(agentId: string, identity: SessionIdentity): Promise<SharedTeam[]> {
  await ensureDevboxSharingSchema();
  await requireDevboxOwner(agentId, identity);
  return listVisibleSharedTeams(agentId, identity, true);
}

export async function setDevboxSharing(agentId: string, teamIds: number[], identity: SessionIdentity): Promise<SharedTeam[]> {
  await ensureDevboxSharingSchema();
  await requireDevboxOwner(agentId, identity);
  const ids = teamActorIds(identity);
  const uniqueTeamIds = [...new Set(teamIds)];
  if (uniqueTeamIds.length > 50) throw new DevboxSharingError(400, '最多共享给 50 个团队');
  if (uniqueTeamIds.length) {
    const allowed = await queryWeaconRows<{ id: number }>(
      `SELECT DISTINCT team.id FROM weacon_teams team
       LEFT JOIN weacon_team_members member ON member.team_id = team.id
       WHERE team.id IN (${placeholders(uniqueTeamIds)}) AND team.archived_at IS NULL
         AND (team.created_by IN (${placeholders(ids)}) OR (member.user_id IN (${placeholders(ids)}) AND member.role IN ('admin', 'member')))`,
      [...uniqueTeamIds, ...ids, ...ids],
    );
    if (allowed.length !== uniqueTeamIds.length) {
      throw new DevboxSharingError(403, '包含无权访问或已归档的团队');
    }
  }
  await withWeaconTransaction(async (transaction) => {
    await transaction.execute('DELETE FROM weacon_devbox_team_shares WHERE agent_id = ?', [agentId]);
    for (const teamId of uniqueTeamIds) {
      await transaction.execute(
        'INSERT INTO weacon_devbox_team_shares (agent_id, team_id, created_by) VALUES (?, ?, ?)',
        [agentId, teamId, identity.ssoId],
      );
    }
  });
  return getDevboxSharing(agentId, identity);
}
