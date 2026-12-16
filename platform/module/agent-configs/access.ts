import 'server-only';
import type { SessionIdentity } from '../auth';
import { type WeaconTransaction, queryOneWeaconRow } from '../rds';
import type { TeamRole } from '../teams/types';
import { UserAgentConfigError } from './files';
import { canManageTeamAgent } from './types';

export async function requireTeamAgentAccess(actor: SessionIdentity, teamId: number, write = false, tx?: WeaconTransaction, lock = Boolean(tx)): Promise<TeamRole> {
  const query = tx ? tx.queryOne.bind(tx) : queryOneWeaconRow;
  const team = await query<{ archived_at: string | Date | null }>(
    `SELECT archived_at FROM weacon_teams WHERE id = ?${lock ? ' FOR UPDATE' : ''}`, [teamId],
  );
  const ids = [...new Set([actor.email, actor.ssoId].map((value) => value.trim()).filter(Boolean))];
  if (!team || !ids.length) throw new UserAgentConfigError('团队不存在或无权访问', 404, 'TEAM_NOT_FOUND');
  const placeholders = ids.map(() => '?').join(',');
  const member = await query<{ role: TeamRole }>(
    `SELECT role FROM weacon_team_members WHERE team_id = ? AND user_id IN (${placeholders})
       ORDER BY FIELD(user_id, ${placeholders}) LIMIT 1${lock ? ' FOR UPDATE' : ''}`, [teamId, ...ids, ...ids],
  );
  if (!member) throw new UserAgentConfigError('团队不存在或无权访问', 404, 'TEAM_NOT_FOUND');
  if (team.archived_at) throw new UserAgentConfigError('团队已归档', 409, 'TEAM_ARCHIVED');
  if (write && !canManageTeamAgent(member.role)) throw new UserAgentConfigError('团队观察者只能查看 Agent 配置', 403, 'TEAM_AGENT_READ_ONLY');
  return member.role;
}
