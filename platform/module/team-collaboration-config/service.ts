import 'server-only';

import { executeWeacon, queryOneWeaconRow } from '../rds';
import { ensureWeaconSchema } from '../rds/schema';
import { TeamError } from '../teams';
import type { TeamActorId } from '../teams/service';
import type { RequirementAssociationField, TeamCollaborationConfig } from './types';
import {
  DEFAULT_OBSERVER_PROMPT_TEMPLATE,
} from '../tasks/collaboration-template';

interface ConfigAccess {
  archived_at: string | null;
  role: 'admin' | 'member' | 'observer' | null;
}

const MAX_PROMPT_BYTES = 65_535;

function actorIds(actor: TeamActorId): string[] {
  const values = typeof actor === 'string' ? [actor] : actor;
  return [...new Set(values.map((value) => value.trim()).filter(Boolean))];
}

async function requireAccess(
  teamId: number,
  actor: TeamActorId,
  write = false,
): Promise<string[]> {
  const ids = actorIds(actor);
  if (!ids.length) throw new TeamError('无权访问该团队', 403, 'NOT_TEAM_MEMBER');
  const placeholders = ids.map(() => '?').join(',');
  const access = await queryOneWeaconRow<ConfigAccess>(
    `SELECT t.archived_at,
            (SELECT tm.role FROM weacon_team_members tm
              WHERE tm.team_id = t.id AND tm.user_id IN (${placeholders})
              ORDER BY FIELD(tm.user_id, ${placeholders}) LIMIT 1) AS role
       FROM weacon_teams t
      WHERE t.id = ?`,
    [...ids, ...ids, teamId],
  );
  if (!access) throw new TeamError('团队不存在', 404, 'TEAM_NOT_FOUND');
  if (!access.role) throw new TeamError('无权访问该团队', 403, 'NOT_TEAM_MEMBER');
  if (access.archived_at) throw new TeamError('团队已归档', 409, 'TEAM_ARCHIVED');
  if (write && access.role === 'observer') {
    throw new TeamError('团队观察者只能查看协同配置', 403, 'TEAM_COLLABORATION_CONFIG_READ_ONLY');
  }
  return ids;
}

function emptyConfig(teamId: number): TeamCollaborationConfig {
  return {
    team_id: teamId,
    system_prompt: DEFAULT_OBSERVER_PROMPT_TEMPLATE,
    inject_system_prompt: true,
    requirement_association_fields: [],
    updated_by: null,
    updated_at: null,
  };
}

export async function getTeamCollaborationConfig(
  teamId: number,
  actor: TeamActorId,
): Promise<TeamCollaborationConfig> {
  await ensureWeaconSchema();
  await requireAccess(teamId, actor);
  const config = await queryOneWeaconRow<TeamCollaborationConfig>(
    `SELECT team_id, system_prompt, inject_system_prompt, requirement_association_fields, updated_by, updated_at
       FROM weacon_team_collaboration_configs WHERE team_id = ?`,
    [teamId],
  );
  if (!config) return emptyConfig(teamId);
  return config;
}

export async function getTeamCollaborationPrompt(teamId: number): Promise<string> {
  await ensureWeaconSchema();
  const row = await queryOneWeaconRow<{
    system_prompt: string;
    inject_system_prompt: number | boolean;
  }>(
    `SELECT system_prompt, inject_system_prompt
       FROM weacon_team_collaboration_configs WHERE team_id = ?`,
    [teamId],
  );
  return row && Boolean(row.inject_system_prompt)
    ? row.system_prompt
    : DEFAULT_OBSERVER_PROMPT_TEMPLATE;
}

export async function updateTeamCollaborationConfig(
  teamId: number,
  actor: TeamActorId,
  systemPrompt: string,
  injectSystemPrompt: boolean,
  requirementAssociationFields?: RequirementAssociationField[],
): Promise<TeamCollaborationConfig> {
  await ensureWeaconSchema();
  const ids = await requireAccess(teamId, actor, true);
  if (Buffer.byteLength(systemPrompt, 'utf8') > MAX_PROMPT_BYTES) {
    throw new TeamError('协同系统 Prompt 不能超过 64 KiB', 400, 'INVALID_COLLABORATION_PROMPT');
  }
  const existing = requirementAssociationFields === undefined
    ? await queryOneWeaconRow<{ requirement_association_fields: RequirementAssociationField[] }>(
      'SELECT requirement_association_fields FROM weacon_team_collaboration_configs WHERE team_id = ?',
      [teamId],
    )
    : null;
  const fields = (requirementAssociationFields ?? existing?.requirement_association_fields ?? [])
    .map((field) => ({ name: String(field.name ?? '').trim(), required: Boolean(field.required) }));
  if (fields.some((field) => !field.name || [...field.name].length > 128)) {
    throw new TeamError('关联字段名称需为 1-128 字符', 400, 'INVALID_REQUIREMENT_ASSOCIATION_FIELD');
  }
  if (new Set(fields.map((field) => field.name)).size !== fields.length) {
    throw new TeamError('关联字段名称不能重复', 400, 'DUPLICATE_REQUIREMENT_ASSOCIATION_FIELD');
  }
  await executeWeacon(
    `INSERT INTO weacon_team_collaboration_configs
       (team_id, system_prompt, inject_system_prompt, requirement_association_fields, updated_by)
     VALUES (?, ?, ?, ?, ?)
     ON DUPLICATE KEY UPDATE system_prompt = VALUES(system_prompt),
       inject_system_prompt = VALUES(inject_system_prompt),
       requirement_association_fields = VALUES(requirement_association_fields),
       updated_by = VALUES(updated_by), updated_at = CURRENT_TIMESTAMP(3)`,
    [teamId, systemPrompt, injectSystemPrompt ? 1 : 0, JSON.stringify(fields), ids[0]],
  );
  return getTeamCollaborationConfig(teamId, actor);
}
