import 'server-only';

import { queryWeaconRows, queryOneWeaconRow } from '../rds';
import { getUserBySsoId } from '../auth/users';
import { requireTeamRequirementWriteAccess } from '../teams';
import { resolveRepositoryTemplateRepos } from '../repository-templates/service';
import type { UserBotRuntimeConfig } from '../user-bots/registry';

export interface GroupTemplateOption { id: number; teamId: number; label: string }

export async function groupTemplateActor(config: UserBotRuntimeConfig): Promise<string[]> {
  const user = await getUserBySsoId(config.ownerSsoId);
  return [...new Set([config.ownerSsoId, user?.email].filter((id): id is string => Boolean(id)))];
}

export async function listGroupTemplateOptions(config: UserBotRuntimeConfig): Promise<GroupTemplateOption[]> {
  const actor = await groupTemplateActor(config);
  const placeholders = actor.map(() => '?').join(',');
  const rows = await queryWeaconRows<{ id: number; team_id: number; name: string; team_name: string }>(
    `SELECT template.id, template.team_id, template.name, team.name AS team_name
       FROM weacon_requirement_templates template
       JOIN weacon_teams team ON team.id = template.team_id AND team.archived_at IS NULL
       LEFT JOIN weacon_user_settings settings ON settings.sso_id = ?
      WHERE EXISTS (SELECT 1 FROM weacon_team_members member
        WHERE member.team_id = team.id AND member.user_id IN (${placeholders}))
        ${config.scope === 'team' ? 'AND team.id = ?' : ''}
      ORDER BY (team.id = COALESCE(settings.selected_team_id, 0)) DESC,
               team.name, team.id, template.updated_at DESC, template.id DESC`,
    [config.ownerSsoId, ...actor, ...(config.scope === 'team' ? [config.teamId] : [])],
  );
  return rows.map((row) => ({ id: Number(row.id), teamId: Number(row.team_id), label: `${row.name} - 「${row.team_name}」` }));
}

export async function resolveGroupTemplate(config: UserBotRuntimeConfig, templateId: number) {
  const row = await queryOneWeaconRow<{ team_id: number; name: string; team_name: string }>(
    `SELECT template.team_id, template.name, team.name AS team_name
       FROM weacon_requirement_templates template
       JOIN weacon_teams team ON team.id = template.team_id AND team.archived_at IS NULL
      WHERE template.id = ?`, [templateId],
  );
  if (!row) throw new Error('仓库模板不存在或所属团队已归档，请刷新模板列表');
  if (config.scope === 'team' && Number(row.team_id) !== Number(config.teamId)) {
    throw new Error('仓库模板不属于机器人所属团队');
  }
  const actor = await groupTemplateActor(config);
  await requireTeamRequirementWriteAccess(Number(row.team_id), actor);
  const template = await resolveRepositoryTemplateRepos(Number(row.team_id), templateId, actor);
  if (!template.repos.length) throw new Error('仓库模板尚未配置仓库，请完善模板后重试');
  return { ...template, teamId: Number(row.team_id), label: `${row.name} - 「${row.team_name}」`, actor };
}
