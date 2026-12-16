import 'server-only';

import { executeWeacon, queryWeaconRows, queryOneWeaconRow } from '../rds';
import { ensureWeaconSchema } from '../rds/schema';
import { TeamError } from '../teams';
import type { TeamActorId } from '../teams/service';
import type { TeamScript, TeamScriptInput } from './types';

interface ScriptAccess {
  archived_at: string | null;
  role: 'admin' | 'member' | 'observer' | null;
}

function actorIds(actor: TeamActorId): string[] {
  const values = typeof actor === 'string' ? [actor] : actor;
  return [...new Set(values.map((value) => value.trim()).filter(Boolean))];
}

async function requireAccess(teamId: number, actor: TeamActorId, write = false): Promise<void> {
  const ids = actorIds(actor);
  if (!ids.length) throw new TeamError('无权访问该团队', 403, 'NOT_TEAM_MEMBER');
  const placeholders = ids.map(() => '?').join(',');
  const access = await queryOneWeaconRow<ScriptAccess>(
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
    throw new TeamError('团队观察者只能查看脚本', 403, 'TEAM_SCRIPT_READ_ONLY');
  }
}

function normalized(input: TeamScriptInput): TeamScriptInput {
  const name = input.name.trim();
  const description = input.description?.trim() || null;
  if (!name || [...name].length > 128) {
    throw new TeamError('脚本名称需为 1-128 字符', 400, 'INVALID_SCRIPT_NAME');
  }
  if (description && [...description].length > 512) {
    throw new TeamError('脚本描述不能超过 512 字符', 400, 'INVALID_SCRIPT_DESCRIPTION');
  }
  if (Buffer.byteLength(input.content, 'utf8') > 1_000_000) {
    throw new TeamError('脚本内容不能超过 1 MB', 400, 'INVALID_SCRIPT_CONTENT');
  }
  return { name, description, content: input.content };
}

async function scriptById(teamId: number, scriptId: number): Promise<TeamScript> {
  const script = await queryOneWeaconRow<TeamScript>(
    'SELECT * FROM weacon_team_scripts WHERE id = ? AND team_id = ?',
    [scriptId, teamId],
  );
  if (!script) throw new TeamError('脚本不存在', 404, 'TEAM_SCRIPT_NOT_FOUND');
  return script;
}

function mapWriteError(error: unknown): never {
  if (error instanceof Error) {
    const databaseError = error as Error & { code?: string; original?: { code?: string } };
    if (databaseError.code === 'ER_DUP_ENTRY' || databaseError.original?.code === 'ER_DUP_ENTRY') {
      throw new TeamError('当前团队已存在同名脚本', 409, 'TEAM_SCRIPT_NAME_CONFLICT');
    }
  }
  throw error;
}

export async function listTeamScripts(teamId: number, actor: TeamActorId): Promise<TeamScript[]> {
  await ensureWeaconSchema();
  await requireAccess(teamId, actor);
  return queryWeaconRows<TeamScript>(
    'SELECT * FROM weacon_team_scripts WHERE team_id = ? ORDER BY updated_at DESC, id DESC',
    [teamId],
  );
}

export async function createTeamScript(
  teamId: number,
  actor: TeamActorId,
  input: TeamScriptInput,
): Promise<TeamScript> {
  await ensureWeaconSchema();
  await requireAccess(teamId, actor, true);
  const value = normalized(input);
  try {
    const result = await executeWeacon(
      'INSERT INTO weacon_team_scripts (team_id, name, description, content, created_by) VALUES (?, ?, ?, ?, ?)',
      [teamId, value.name, value.description ?? null, value.content, actorIds(actor)[0]],
    );
    return scriptById(teamId, result.insertId);
  } catch (error) {
    mapWriteError(error);
  }
}

export async function updateTeamScript(
  teamId: number,
  scriptId: number,
  actor: TeamActorId,
  input: TeamScriptInput,
): Promise<TeamScript> {
  await ensureWeaconSchema();
  await requireAccess(teamId, actor, true);
  await scriptById(teamId, scriptId);
  const value = normalized(input);
  try {
    await executeWeacon(
      'UPDATE weacon_team_scripts SET name = ?, description = ?, content = ? WHERE id = ? AND team_id = ?',
      [value.name, value.description ?? null, value.content, scriptId, teamId],
    );
    return scriptById(teamId, scriptId);
  } catch (error) {
    mapWriteError(error);
  }
}

export async function deleteTeamScript(teamId: number, scriptId: number, actor: TeamActorId): Promise<void> {
  await ensureWeaconSchema();
  await requireAccess(teamId, actor, true);
  const result = await executeWeacon(
    'DELETE FROM weacon_team_scripts WHERE id = ? AND team_id = ?',
    [scriptId, teamId],
  );
  if (!result.affectedRows) throw new TeamError('脚本不存在', 404, 'TEAM_SCRIPT_NOT_FOUND');
}
