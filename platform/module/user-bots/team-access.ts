import 'server-only';

import { queryOneWeaconRow } from '../rds';
import { BotConfigError } from './config-errors';

export async function requireTeamBotAccess(teamId: number, actorIds: string[], write: boolean, query = queryOneWeaconRow): Promise<string> {
  const ids = [...new Set(actorIds.map((value) => value.trim()).filter(Boolean))];
  if (!ids.length) throw new BotConfigError(403, '无权访问该团队');
  const placeholders = ids.map(() => '?').join(',');
  const row = await query<{ role: string | null; archived_at: string | Date | null }>(
    `SELECT team.archived_at,
      (SELECT member.role FROM weacon_team_members member
        WHERE member.team_id = team.id AND member.user_id IN (${placeholders})
        ORDER BY FIELD(member.user_id, ${placeholders}) LIMIT 1) AS role
      FROM weacon_teams team WHERE team.id = ?`,
    [...ids, ...ids, teamId],
  );
  if (!row || !row.role) throw new BotConfigError(403, '无权访问该团队');
  if (row.archived_at) throw new BotConfigError(403, '团队已归档');
  if (write && row.role !== 'admin') throw new BotConfigError(403, '只有团队管理员可以管理团队机器人');
  return row.role;
}

export async function requireTeamBotDevbox(teamId: number, agentId: string): Promise<void> {
  const shared = await queryOneWeaconRow<{ agent_id: string }>(
    'SELECT agent_id FROM weacon_devbox_team_shares WHERE team_id = ? AND agent_id = ?', [teamId, agentId],
  );
  if (!shared) throw new Error('所选 DevBox 未共享给机器人所属团队');
}
