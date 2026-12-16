import 'server-only';
import {
  type WeaconTransaction,
  executeWeacon as execute,
  queryWeaconRows as query,
  queryOneWeaconRow as queryOne,
  withWeaconTransaction as withTransaction,
} from '../rds';
import { digitalEmployeesSchemaAvailable, ensureTeamSchema } from '../rds/schema';
import type { TeamMember, TeamRole } from '../teams/types';
import { SuperAdminError, superAdminErrors } from './errors';
import type {
  AdminOverview,
  AdminTeamDetail,
  AdminTeamInput,
  AdminTeamSummary,
  AdminUser,
  AdminUserInput,
  AdminUserStats,
  AgentRelease,
} from './types';

const VALID_ROLES = new Set<TeamRole>(['admin', 'member', 'observer']);
const STABLE_VERSION_PATTERN = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/;
const NPM_REGISTRY = process.env.WEACON_NPM_REGISTRY?.trim().replace(/\/+$/, '');

export async function listPublishedAgentVersions(): Promise<string[]> {
  if (!NPM_REGISTRY) return process.env.WEACON_AGENT_VERSION ? [process.env.WEACON_AGENT_VERSION] : [];
  try {
    const response = await fetch(`${NPM_REGISTRY}/@weacon%2Fweacon-agent`, {
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) {
      throw new SuperAdminError(
        `npm 暂时不可用（HTTP ${response.status}）`,
        503,
        'AGENT_REGISTRY_UNAVAILABLE',
      );
    }
    const metadata = (await response.json()) as { versions?: Record<string, unknown> };
    if (!metadata.versions) {
      throw new SuperAdminError(
        'npm 返回了无效的版本信息',
        503,
        'AGENT_REGISTRY_INVALID_RESPONSE',
      );
    }
    return Object.keys(metadata.versions)
      .filter((version) => STABLE_VERSION_PATTERN.test(version))
      .sort((left, right) => {
        const leftParts = left.split('.').map(Number);
        const rightParts = right.split('.').map(Number);
        for (let index = 0; index < 3; index += 1) {
          if (leftParts[index] !== rightParts[index]) return rightParts[index] - leftParts[index];
        }
        return 0;
      });
  } catch (error) {
    if (error instanceof SuperAdminError) throw error;
    throw new SuperAdminError(
      `无法连接 npm：${error instanceof Error ? error.message : String(error)}`,
      503,
      'AGENT_REGISTRY_UNAVAILABLE',
    );
  }
}

async function verifyPublishedAgentVersion(version: string): Promise<void> {
  if (!NPM_REGISTRY) {
    if (process.env.WEACON_AGENT_VERSION === version) return;
    throw new SuperAdminError('源码部署请随平台更新 Agent', 409, 'AGENT_VERSION_NOT_PUBLISHED');
  }
  try {
    const response = await fetch(
      `${NPM_REGISTRY}/@weacon%2Fweacon-agent/${encodeURIComponent(version)}`,
      { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(15_000) },
    );
    if (response.status === 404) {
      throw new SuperAdminError(
        `npm 中不存在 @weacon/weacon-agent@${version}`,
        409,
        'AGENT_VERSION_NOT_PUBLISHED',
      );
    }
    if (!response.ok) {
      throw new SuperAdminError(
        `npm 暂时不可用（HTTP ${response.status}）`,
        503,
        'AGENT_REGISTRY_UNAVAILABLE',
      );
    }
    const metadata = (await response.json()) as { version?: string; versions?: string[] };
    if (metadata.version !== version && !metadata.versions?.includes(version)) {
      throw new SuperAdminError(
        `npm 返回了不匹配的版本信息`,
        503,
        'AGENT_REGISTRY_INVALID_RESPONSE',
      );
    }
  } catch (error) {
    if (error instanceof SuperAdminError) throw error;
    throw new SuperAdminError(
      `无法连接 npm：${error instanceof Error ? error.message : String(error)}`,
      503,
      'AGENT_REGISTRY_UNAVAILABLE',
    );
  }
}

export async function getAgentRelease(): Promise<AgentRelease> {
  await ensureTeamSchema();
  const release = await queryOne<AgentRelease>(
    'SELECT * FROM weacon_agent_releases WHERE channel = ?',
    ['stable'],
  );
  if (!release) throw new SuperAdminError('尚未配置 Agent 对外版本', 503, 'AGENT_RELEASE_NOT_CONFIGURED');
  if (!NPM_REGISTRY && process.env.WEACON_AGENT_VERSION) {
    return { ...release, target_version: process.env.WEACON_AGENT_VERSION };
  }
  return release;
}

export async function updateAgentRelease(version: string, actorSsoId: string): Promise<AgentRelease> {
  await ensureTeamSchema();
  const normalized = version.trim();
  if (!STABLE_VERSION_PATTERN.test(normalized)) throw superAdminErrors.invalidAgentVersion();
  await verifyPublishedAgentVersion(normalized);
  await withTransaction(async (connection) => {
    const current = await connection.queryOne<{ target_version: string }>(
      'SELECT target_version FROM weacon_agent_releases WHERE channel = ? FOR UPDATE',
      ['stable'],
    );
    await connection.execute(
      `INSERT INTO weacon_agent_releases (channel, target_version, updated_by_sso_id)
       VALUES (?, ?, ?)
       ON DUPLICATE KEY UPDATE target_version = VALUES(target_version), updated_by_sso_id = VALUES(updated_by_sso_id)`,
      ['stable', normalized, actorSsoId],
    );
    if (current?.target_version !== normalized) {
      await connection.execute(
        `INSERT INTO weacon_agent_release_history
           (channel, previous_version, target_version, updated_by_sso_id)
         VALUES (?, ?, ?, ?)`,
        ['stable', current?.target_version ?? null, normalized, actorSsoId],
      );
      await connection.execute(
        `INSERT INTO weacon_notifications
           (owner_sso_id, action_type, stage, title, content, ok, callback_id)
         SELECT u.sso_id, 'agent-release', ?, ?, ?, 1, NULL
           FROM weacon_users u
          WHERE NOT EXISTS (
            SELECT 1 FROM weacon_notifications n
             WHERE n.owner_sso_id = u.sso_id
               AND n.action_type = 'agent-release'
               AND n.stage = ?
          )`,
        [
          `released:${normalized}`,
          `weacon-agent ${normalized} 已发布`,
          '新版本已发布，建议更新你的开发机 Agent。',
          `released:${normalized}`,
        ],
      );
    }
  });
  return getAgentRelease();
}

function normalizeEmail(value: string): string {
  const email = value.trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 255) {
    throw superAdminErrors.invalidEmail();
  }
  return email;
}

function normalizeOptional(value: string | null | undefined, maxLength: number): string | null {
  const normalized = value?.trim() || null;
  if (normalized && [...normalized].length > maxLength) throw new SuperAdminError('字段内容过长');
  return normalized;
}

function normalizeName(value: string): string {
  const name = value.trim();
  if (!name || [...name].length > 128) throw superAdminErrors.invalidName();
  return name;
}

function normalizeDescription(value: string | null | undefined): string | null {
  const description = value?.trim() || null;
  if (description && [...description].length > 512) throw superAdminErrors.invalidDescription();
  return description;
}

function normalizeRole(value: string | undefined): TeamRole {
  const role = (value?.trim() || 'member') as TeamRole;
  if (!VALID_ROLES.has(role)) throw superAdminErrors.invalidRole();
  return role;
}

function normalizeIds(values: string[]): string[] {
  return [...new Set(values.map((value) => value.trim()).filter(Boolean))];
}

async function listUsers(): Promise<AdminUser[]> {
  return query<AdminUser>(
    `SELECT u.*,
            (SELECT COUNT(*) FROM weacon_tasks task
              WHERE task.owner_sso_id IN (u.sso_id, COALESCE(u.email, u.sso_id))) AS task_count,
            (SELECT COUNT(*) FROM weacon_task_chats chat
              WHERE chat.owner_sso_id IN (u.sso_id, COALESCE(u.email, u.sso_id))) AS chat_count,
            (SELECT COALESCE(SUM(JSON_LENGTH(task.repos)), 0) FROM weacon_tasks task
              WHERE task.owner_sso_id IN (u.sso_id, COALESCE(u.email, u.sso_id))) AS repo_count,
            (SELECT COUNT(*) FROM weacon_agents agent
              WHERE agent.owner_sso_id IN (u.sso_id, COALESCE(u.email, u.sso_id))) AS agent_count,
            (SELECT COUNT(*) FROM weacon_requirements requirement_row
              WHERE requirement_row.owner_sso_id IN (u.sso_id, COALESCE(u.email, u.sso_id))) AS requirement_count,
            (SELECT COUNT(*) FROM weacon_team_members tm
              WHERE tm.user_id = u.sso_id OR tm.user_id = u.email) AS team_count
       FROM weacon_users u
      ORDER BY u.created_at DESC, u.id DESC`,
  );
}

export async function getAdminUserStats(userId: number): Promise<AdminUserStats> {
  await ensureTeamSchema();
  const user = await queryOne<{ sso_id: string; email: string | null }>(
    'SELECT sso_id, email FROM weacon_users WHERE id = ?',
    [userId],
  );
  if (!user) throw superAdminErrors.invalidUser();
  const email = user.email || user.sso_id;
  const stats = await queryOne<AdminUserStats>(
    `SELECT
       (SELECT COUNT(*) FROM weacon_tasks WHERE owner_sso_id IN (?, ?)) AS task_count,
       (SELECT COUNT(*) FROM weacon_task_chats WHERE owner_sso_id IN (?, ?)) AS chat_count,
       (SELECT COALESCE(SUM(JSON_LENGTH(repos)), 0) FROM weacon_tasks WHERE owner_sso_id IN (?, ?)) AS repo_count,
       (SELECT COUNT(*) FROM weacon_agents WHERE owner_sso_id IN (?, ?)) AS agent_count,
       (SELECT COUNT(*) FROM weacon_requirements WHERE owner_sso_id IN (?, ?)) AS requirement_count,
       (SELECT COUNT(*) FROM weacon_team_members WHERE user_id IN (?, ?)) AS team_count`,
    [
      user.sso_id, email,
      user.sso_id, email,
      user.sso_id, email,
      user.sso_id, email,
      user.sso_id, email,
      user.sso_id, email,
    ],
  );
  return stats || {
    task_count: 0,
    chat_count: 0,
    repo_count: 0,
    agent_count: 0,
    requirement_count: 0,
    team_count: 0,
  };
}

export async function listAdminTeams(): Promise<AdminTeamSummary[]> {
  return query<AdminTeamSummary>(
    `SELECT t.*,
            (SELECT COUNT(*) FROM weacon_team_members tm WHERE tm.team_id = t.id) AS member_count,
            (SELECT COUNT(*) FROM weacon_team_members tm WHERE tm.team_id = t.id AND tm.role = 'admin') AS admin_count
       FROM weacon_teams t
      ORDER BY t.archived_at IS NOT NULL, t.updated_at DESC, t.id DESC`,
  );
}

export async function getAdminOverview(): Promise<AdminOverview> {
  await ensureTeamSchema();
  const [users, teams] = await Promise.all([listUsers(), listAdminTeams()]);
  return { users, teams };
}

export async function getAdminTeamDetail(teamId: number): Promise<AdminTeamDetail> {
  await ensureTeamSchema();
  const team = await queryOne<AdminTeamSummary>(
    `SELECT t.*,
            (SELECT COUNT(*) FROM weacon_team_members tm WHERE tm.team_id = t.id) AS member_count,
            (SELECT COUNT(*) FROM weacon_team_members tm WHERE tm.team_id = t.id AND tm.role = 'admin') AS admin_count
       FROM weacon_teams t WHERE t.id = ?`,
    [teamId],
  );
  if (!team) throw superAdminErrors.invalidTeam();
  const members = await query<TeamMember>(
    `SELECT tm.*, u.name, u.email, u.username, u.avatar
       FROM weacon_team_members tm
       LEFT JOIN weacon_users u ON u.id = (
         SELECT candidate.id FROM weacon_users candidate
          WHERE candidate.email = tm.user_id OR candidate.sso_id = tm.user_id
          ORDER BY candidate.email = tm.user_id DESC, candidate.id LIMIT 1
       )
      WHERE tm.team_id = ?
      ORDER BY FIELD(tm.role, 'admin', 'member', 'observer'), tm.joined_at, tm.id`,
    [teamId],
  );
  return { team, members };
}

export async function createAdminUser(input: AdminUserInput): Promise<AdminUser> {
  await ensureTeamSchema();
  const email = normalizeEmail(input.email);
  const existing = await queryOne<{ id: number }>('SELECT id FROM weacon_users WHERE sso_id = ? OR email = ?', [email, email]);
  if (existing) throw superAdminErrors.duplicateUser();
  const username = normalizeOptional(input.username, 255) || email.split('@')[0];
  const result = await execute(
    'INSERT INTO weacon_users (sso_id, name, email, username, avatar) VALUES (?, ?, ?, ?, ?)',
    [email, normalizeOptional(input.name, 255), email, username, normalizeOptional(input.avatar, 1024)],
  );
  const user = await queryOne<AdminUser>(
    `SELECT u.*,
            0 AS task_count,
            0 AS chat_count,
            0 AS repo_count,
            0 AS agent_count,
            0 AS requirement_count,
            0 AS team_count
       FROM weacon_users u
      WHERE u.id = ?`,
    [result.insertId],
  );
  if (!user) throw superAdminErrors.invalidUser();
  return user;
}

export async function updateAdminUser(
  userId: number,
  patch: Pick<AdminUserInput, 'name' | 'username' | 'avatar'>,
): Promise<AdminUser> {
  await ensureTeamSchema();
  const fields: string[] = [];
  const params: unknown[] = [];
  for (const [column, value, max] of [
    ['name', patch.name, 255],
    ['username', patch.username, 255],
    ['avatar', patch.avatar, 1024],
  ] as const) {
    if (value !== undefined) {
      fields.push(`${column} = ?`);
      params.push(normalizeOptional(value, max));
    }
  }
  if (fields.length) await execute(`UPDATE weacon_users SET ${fields.join(', ')} WHERE id = ?`, [...params, userId]);
  const user = (await listUsers()).find((candidate) => candidate.id === userId);
  if (!user) throw superAdminErrors.invalidUser();
  return user;
}

interface UserReferences {
  team_count: number;
  agent_count: number;
  task_count: number;
  requirement_count: number;
}

export async function deleteAdminUser(userId: number, currentActorIds: readonly string[]): Promise<void> {
  await ensureTeamSchema();
  const user = await queryOne<{ id: number; sso_id: string; email: string | null }>(
    'SELECT id, sso_id, email FROM weacon_users WHERE id = ?',
    [userId],
  );
  if (!user) throw superAdminErrors.invalidUser();
  if ([user.sso_id, user.email].filter(Boolean).some((id) => currentActorIds.includes(id as string))) {
    throw superAdminErrors.cannotDeleteSelf();
  }
  const email = user.email || user.sso_id;
  const refs = await queryOne<UserReferences>(
    `SELECT
       (SELECT COUNT(*) FROM weacon_team_members WHERE user_id IN (?, ?)) AS team_count,
       (SELECT COUNT(*) FROM weacon_agents WHERE owner_sso_id IN (?, ?)) AS agent_count,
       (SELECT COUNT(*) FROM weacon_tasks WHERE owner_sso_id IN (?, ?)) AS task_count,
       (SELECT COUNT(*) FROM weacon_requirements WHERE owner_sso_id IN (?, ?)) AS requirement_count`,
    [user.sso_id, email, user.sso_id, email, user.sso_id, email, user.sso_id, email],
  );
  if (refs && Object.values(refs).some((count) => Number(count) > 0)) throw superAdminErrors.userInUse();
  const digitalEmployeesAvailable = await digitalEmployeesSchemaAvailable();
  await withTransaction(async (transaction) => {
    // Use the same unique index as addition/revocation, avoiding a secondary/primary lock-order cycle.
    const locked = await transaction.queryOne<{ id: number }>('SELECT id FROM weacon_users WHERE sso_id = ? FOR UPDATE', [user.sso_id]);
    if (!locked || Number(locked.id) !== Number(userId)) throw superAdminErrors.invalidUser();
    const ownerIds = [user.sso_id, email];
    if (digitalEmployeesAvailable) await transaction.execute(
      `UPDATE weacon_user_digital_employees SET revoked_at = CURRENT_TIMESTAMP(3)
        WHERE owner_sso_id IN (?, ?) AND revoked_at IS NULL`, ownerIds);
    const bots = await transaction.query<{ id: number }>(
      'SELECT id FROM weacon_user_bots WHERE owner_sso_id IN (?, ?)', ownerIds,
    );
    for (const bot of bots) {
      await transaction.execute('DELETE FROM weacon_user_bot_group_worktrees WHERE bot_id = ?', [bot.id]);
      await transaction.execute('DELETE FROM weacon_user_bot_outbox WHERE bot_id = ?', [bot.id]);
      await transaction.execute('DELETE FROM weacon_user_bot_messages WHERE bot_id = ?', [bot.id]);
      await transaction.execute('DELETE FROM weacon_user_bot_conversations WHERE bot_id = ?', [bot.id]);
      await transaction.execute('DELETE FROM weacon_user_bot_connections WHERE bot_id = ?', [bot.id]);
    }
    await transaction.execute('DELETE FROM weacon_user_bots WHERE owner_sso_id IN (?, ?)', ownerIds);
    await transaction.execute('DELETE FROM weacon_user_settings WHERE sso_id IN (?, ?)', ownerIds);
    await transaction.execute('DELETE FROM weacon_users WHERE id = ?', [userId]);
  });
}

async function resolveKnownUsers(connection: WeaconTransaction, rawIds: string[]): Promise<string[]> {
  const ids = normalizeIds(rawIds);
  if (!ids.length) throw superAdminErrors.noUsers();
  const placeholders = ids.map(() => '?').join(',');
  const known = await connection.query<{ sso_id: string; email: string | null }>(
    `SELECT sso_id, email FROM weacon_users
      WHERE sso_id IN (${placeholders}) OR email IN (${placeholders})`,
    [...ids, ...ids],
  );
  const resolved = new Map<string, string>();
  for (const user of known) {
    const preferred = user.email?.trim() || user.sso_id;
    resolved.set(user.sso_id, preferred);
    if (user.email) resolved.set(user.email, preferred);
  }
  const missing = ids.filter((id) => !resolved.has(id));
  if (missing.length) throw superAdminErrors.usersNotFound(missing);
  return ids.map((id) => resolved.get(id) as string);
}

export async function createAdminTeam(input: AdminTeamInput): Promise<AdminTeamDetail> {
  await ensureTeamSchema();
  const teamId = await withTransaction(async (connection) => {
    const [ownerId] = await resolveKnownUsers(connection, [input.ownerUserId]);
    const result = await connection.execute(
      'INSERT INTO weacon_teams (name, description, created_by) VALUES (?, ?, ?)',
      [normalizeName(input.name), normalizeDescription(input.description), ownerId],
    );
    await connection.execute(
      "INSERT INTO weacon_team_members (team_id, user_id, role) VALUES (?, ?, 'admin')",
      [result.insertId, ownerId],
    );
    return result.insertId;
  });
  return getAdminTeamDetail(teamId);
}

export async function updateAdminTeam(
  teamId: number,
  patch: { name?: string; description?: string | null; archived?: boolean },
): Promise<AdminTeamDetail> {
  await ensureTeamSchema();
  const fields: string[] = [];
  const params: unknown[] = [];
  if (patch.name !== undefined) {
    fields.push('name = ?');
    params.push(normalizeName(patch.name));
  }
  if (patch.description !== undefined) {
    fields.push('description = ?');
    params.push(normalizeDescription(patch.description));
  }
  if (patch.archived !== undefined) fields.push(`archived_at = ${patch.archived ? 'CURRENT_TIMESTAMP(3)' : 'NULL'}`);
  if (fields.length) {
    const result = await execute(
      `UPDATE weacon_teams SET ${fields.join(', ')}, updated_at = CURRENT_TIMESTAMP(3) WHERE id = ?`,
      [...params, teamId],
    );
    if (!result.affectedRows) throw superAdminErrors.invalidTeam();
  }
  return getAdminTeamDetail(teamId);
}

async function lockActiveTeam(connection: WeaconTransaction, teamId: number): Promise<Array<{ user_id: string; role: TeamRole }>> {
  const teams = await connection.query<{ archived_at: string | null }>(
    'SELECT archived_at FROM weacon_teams WHERE id = ? FOR UPDATE',
    [teamId],
  );
  if (!teams[0]) throw superAdminErrors.invalidTeam();
  if (teams[0].archived_at) throw superAdminErrors.archivedTeam();
  return connection.query('SELECT user_id, role FROM weacon_team_members WHERE team_id = ? ORDER BY id FOR UPDATE', [teamId]);
}

export async function addAdminTeamMembers(teamId: number, rawIds: string[], rawRole?: string): Promise<void> {
  await ensureTeamSchema();
  const role = normalizeRole(rawRole);
  await withTransaction(async (connection) => {
    await lockActiveTeam(connection, teamId);
    const userIds = await resolveKnownUsers(connection, rawIds);
    for (const userId of userIds) {
      await connection.execute(
        'INSERT IGNORE INTO weacon_team_members (team_id, user_id, role) VALUES (?, ?, ?)',
        [teamId, userId, role],
      );
    }
  });
}

export async function setAdminTeamMemberRole(
  teamId: number,
  targetUserId: string,
  rawRole: string,
): Promise<void> {
  await ensureTeamSchema();
  const role = normalizeRole(rawRole);
  await withTransaction(async (connection) => {
    const members = await lockActiveTeam(connection, teamId);
    const target = members.find((member) => member.user_id === targetUserId);
    if (!target) throw superAdminErrors.memberNotFound();
    if (target.role === 'admin' && role !== 'admin' && members.filter((member) => member.role === 'admin').length <= 1) {
      throw superAdminErrors.lastAdmin();
    }
    await connection.execute('UPDATE weacon_team_members SET role = ? WHERE team_id = ? AND user_id = ?', [role, teamId, targetUserId]);
  });
}

export async function removeAdminTeamMember(teamId: number, targetUserId: string): Promise<void> {
  await ensureTeamSchema();
  await withTransaction(async (connection) => {
    const members = await lockActiveTeam(connection, teamId);
    const target = members.find((member) => member.user_id === targetUserId);
    if (!target) throw superAdminErrors.memberNotFound();
    if (target.role === 'admin' && members.filter((member) => member.role === 'admin').length <= 1) {
      throw superAdminErrors.lastAdmin();
    }
    await connection.execute('DELETE FROM weacon_team_members WHERE team_id = ? AND user_id = ?', [teamId, targetUserId]);
  });
}
