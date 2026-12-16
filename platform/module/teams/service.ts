import 'server-only';

import {
  type WeaconExecuteResult,
  type WeaconTransaction,
  executeWeacon as execute,
  queryWeaconRows as query,
  queryOneWeaconRow as queryOne,
  withWeaconTransaction as withTransaction,
} from '../rds';
import { ensureAgentRuntimeSnapshotSchema, ensureDevboxSharingSchema, ensureTaskRequirementSchema, ensureTeamSchema } from '../rds/schema';
import { buildDevboxSearchVisibility } from '../search/visibility.mjs';
import { taskChatListParentExistsSql } from '../tasks/task-chat-tree';
import { TeamError, teamErrors } from './errors';
import type { RequirementChatSummary, RequirementSummary, RequirementTaskSummary, TeamDetail, TeamMember, TeamRole, TeamSummary, TeamUserOption } from './types';
import type { MeegoLink, MeegoWorkItem } from '../meego';

const VALID_ROLES = new Set<TeamRole>(['admin', 'member', 'observer']);

interface LockedMember {
  id: number;
  user_id: string;
  role: TeamRole;
}

export type TeamActorId = string | readonly string[];

function actorIds(actor: TeamActorId): string[] {
  const values = typeof actor === 'string' ? [actor] : actor;
  const ids = normalizeUserIds([...values]);
  if (!ids.length) throw teamErrors.notMember();
  return ids;
}

function primaryActorId(actor: TeamActorId): string {
  return actorIds(actor)[0];
}

function actorPlaceholders(actor: TeamActorId): { ids: string[]; sql: string } {
  const ids = actorIds(actor);
  return { ids, sql: ids.map(() => '?').join(',') };
}

function findActorMember(members: LockedMember[], actor: TeamActorId): LockedMember | undefined {
  for (const id of actorIds(actor)) {
    const member = members.find((candidate) => candidate.user_id === id);
    if (member) return member;
  }
  return undefined;
}

function normalizeName(value: string): string {
  const name = value.trim();
  if (!name || [...name].length > 128) throw teamErrors.invalidName();
  return name;
}

function normalizeDescription(value: string | null | undefined): string | null {
  const description = value?.trim() || null;
  if (description && [...description].length > 512) throw teamErrors.invalidDescription();
  return description;
}

function normalizeRole(value: string | undefined): TeamRole {
  const role = (value?.trim() || 'member') as TeamRole;
  if (!VALID_ROLES.has(role)) throw teamErrors.invalidRole();
  return role;
}

function normalizeUserIds(values: string[]): string[] {
  return [...new Set(values.map((value) => value.trim()).filter(Boolean))];
}

async function txRows<T extends object>(connection: WeaconTransaction, sql: string, params: unknown[] = []): Promise<T[]> {
  return connection.query<T>(sql, params);
}

async function txExecute(
  connection: WeaconTransaction,
  sql: string,
  params: unknown[] = [],
): Promise<WeaconExecuteResult> {
  return connection.execute(sql, params);
}

async function lockActiveTeamMembers(connection: WeaconTransaction, teamId: number): Promise<LockedMember[]> {
  const teams = await txRows<{ archived_at: string | null }>(
    connection,
    'SELECT archived_at FROM weacon_teams WHERE id = ? FOR UPDATE',
    [teamId],
  );
  if (!teams[0]) throw teamErrors.notFound();
  if (teams[0].archived_at) throw teamErrors.archived();
  return txRows<LockedMember>(
    connection,
    'SELECT id, user_id, role FROM weacon_team_members WHERE team_id = ? ORDER BY id FOR UPDATE',
    [teamId],
  );
}

export async function lockActiveTeamMember(
  connection: WeaconTransaction, teamId: number, requesterId: TeamActorId,
): Promise<LockedMember> {
  const member = findActorMember(await lockActiveTeamMembers(connection, teamId), requesterId);
  if (!member) throw teamErrors.notMember();
  return member;
}

function requireAdmin(members: LockedMember[], requesterId: TeamActorId): void {
  const requester = findActorMember(members, requesterId);
  if (!requester) throw teamErrors.notMember();
  if (requester.role !== 'admin') throw teamErrors.notAdmin();
}

export async function listMyTeams(userId: TeamActorId): Promise<TeamSummary[]> {
  await ensureTeamSchema();
  const actor = actorPlaceholders(userId);
  return query<TeamSummary>(
    `SELECT t.*,
            (SELECT tm.role FROM weacon_team_members tm
              WHERE tm.team_id = t.id AND tm.user_id IN (${actor.sql})
              ORDER BY FIELD(tm.user_id, ${actor.sql}) LIMIT 1) AS my_role,
            (SELECT COUNT(*) FROM weacon_team_members c WHERE c.team_id = t.id) AS member_count
       FROM weacon_teams t
      WHERE EXISTS (SELECT 1 FROM weacon_team_members tm
                     WHERE tm.team_id = t.id AND tm.user_id IN (${actor.sql}))
      ORDER BY t.archived_at IS NOT NULL, t.name, t.id`,
    [...actor.ids, ...actor.ids, ...actor.ids],
  );
}

export async function getTeamDetail(teamId: number, requesterId: TeamActorId): Promise<TeamDetail> {
  await ensureTeamSchema();
  const actor = actorPlaceholders(requesterId);
  const team = await queryOne<TeamSummary>(
    `SELECT t.*,
            (SELECT tm.role FROM weacon_team_members tm
              WHERE tm.team_id = t.id AND tm.user_id IN (${actor.sql})
              ORDER BY FIELD(tm.user_id, ${actor.sql}) LIMIT 1) AS my_role,
            (SELECT COUNT(*) FROM weacon_team_members c WHERE c.team_id = t.id) AS member_count
       FROM weacon_teams t
      WHERE t.id = ?
        AND EXISTS (SELECT 1 FROM weacon_team_members tm
                     WHERE tm.team_id = t.id AND tm.user_id IN (${actor.sql}))`,
    [...actor.ids, ...actor.ids, teamId, ...actor.ids],
  );
  if (!team) {
    const exists = await queryOne<{ present: number }>('SELECT 1 AS present FROM weacon_teams WHERE id = ?', [teamId]);
    throw exists ? teamErrors.notMember() : teamErrors.notFound();
  }
  const members = await query<TeamMember>(
    `SELECT tm.*, u.name, u.email, u.username, u.avatar
       FROM weacon_team_members tm
       LEFT JOIN weacon_users u ON u.id = (
         SELECT candidate.id FROM weacon_users candidate
          WHERE candidate.email = tm.user_id OR candidate.sso_id = tm.user_id
          ORDER BY candidate.email = tm.user_id DESC, candidate.id
          LIMIT 1
       )
      WHERE tm.team_id = ?
      ORDER BY FIELD(tm.role, 'admin', 'member', 'observer'), tm.joined_at, tm.id`,
    [teamId],
  );
  return { team, members };
}

export async function createTeam(
  creatorId: TeamActorId,
  input: { name: string; description?: string },
): Promise<TeamSummary> {
  await ensureTeamSchema();
  const name = normalizeName(input.name);
  const description = normalizeDescription(input.description);
  const ownerId = primaryActorId(creatorId);
  const teamId = await withTransaction(async (connection) => {
    const result = await txExecute(
      connection,
      'INSERT INTO weacon_teams (name, description, created_by) VALUES (?, ?, ?)',
      [name, description, ownerId],
    );
    await txExecute(
      connection,
      "INSERT INTO weacon_team_members (team_id, user_id, role) VALUES (?, ?, 'admin')",
      [result.insertId, ownerId],
    );
    return result.insertId;
  });
  return (await getTeamDetail(teamId, creatorId)).team;
}

export async function requireActiveTeamMember(teamId: number, requesterId: TeamActorId): Promise<TeamRole> {
  const actor = actorPlaceholders(requesterId);
  const team = await queryOne<{ archived_at: string | null; role: TeamRole | null }>(
    `SELECT t.archived_at,
            (SELECT tm.role FROM weacon_team_members tm
              WHERE tm.team_id = t.id AND tm.user_id IN (${actor.sql})
              ORDER BY FIELD(tm.user_id, ${actor.sql}) LIMIT 1) AS role
       FROM weacon_teams t
      WHERE t.id = ?`,
    [...actor.ids, ...actor.ids, teamId],
  );
  if (!team) throw teamErrors.notFound();
  if (!team.role) throw teamErrors.notMember();
  if (team.archived_at) throw teamErrors.archived();
  return team.role;
}

function normalizeRequirementName(value: string): string {
  const name = value.trim();
  if (!name || [...name].length > 128) throw teamErrors.invalidRequirementName();
  return name;
}

function normalizeRequirementDescription(value: string | null | undefined): string | null {
  const description = value?.trim() || null;
  if (description && [...description].length > 2000) throw teamErrors.invalidRequirementDescription();
  return description;
}

function normalizeFeishuChatId(value: string | null | undefined): string | null {
  const chatId = value?.trim() || null;
  if (chatId && (!/^oc_[A-Za-z0-9_-]+$/.test(chatId) || chatId.length > 128)) {
    throw new TeamError('飞书群 ID 格式无效', 400, 'INVALID_FEISHU_CHAT_ID');
  }
  return chatId;
}

export async function listTeamRequirements(teamId: number, requesterId: TeamActorId): Promise<RequirementSummary[]> {
  await ensureTeamSchema();
  await ensureAgentRuntimeSnapshotSchema();
  await requireActiveTeamMember(teamId, requesterId);
  return query<RequirementSummary>(
    `SELECT r.*,
            (SELECT COUNT(*) FROM weacon_task_chats tc
               JOIN weacon_tasks t ON t.task_id = tc.task_id
              WHERE t.requirement_id = r.id AND tc.chat_kind NOT IN ('temporary-chat', 'local-chat')
                AND ${taskChatListParentExistsSql()}) AS chat_count,
            EXISTS(SELECT 1 FROM weacon_task_chats tc
               JOIN weacon_tasks t ON t.task_id = tc.task_id
               LEFT JOIN weacon_agents agent ON agent.agent_id = t.agent_id
              WHERE t.requirement_id = r.id AND tc.chat_kind NOT IN ('temporary-chat', 'local-chat') AND ${taskChatListParentExistsSql()} AND (
                (JSON_CONTAINS(COALESCE(agent.active_chats, JSON_ARRAY()), JSON_QUOTE(tc.chat_id))
                  AND agent.runtime_report_at >= CURRENT_TIMESTAMP - INTERVAL 30 SECOND)
                OR (tc.chat_kind = 'feature-chat'
                  AND JSON_UNQUOTE(JSON_EXTRACT(tc.settings_json, '$.featureInitialization.status')) = 'initializing')
              )) AS has_running_chat,
            u.name AS owner_name, u.email AS owner_email,
            u.username AS owner_username, u.avatar AS owner_avatar
            , CASE WHEN ml.id IS NULL THEN NULL ELSE JSON_OBJECT(
                'url', ml.url, 'project_key', ml.project_key, 'project_simple_name', ml.project_simple_name,
                'work_item_type_key', ml.work_item_type_key, 'work_item_id', ml.work_item_id,
                'state_key', ml.state_key, 'created_at', ml.meego_created_at, 'updated_at', ml.meego_updated_at) END AS meego_source
       FROM weacon_requirements r
       LEFT JOIN weacon_users u ON u.sso_id = r.owner_sso_id
       LEFT JOIN weacon_requirement_meego_links ml ON ml.requirement_id = r.id
      WHERE r.team_id = ? AND r.deleted_at IS NULL
      ORDER BY r.created_at DESC, r.id DESC`,
    [teamId],
  );
}

export async function requireTeamRequirementWriteAccess(teamId: number, requesterId: TeamActorId): Promise<void> {
  await ensureTeamSchema();
  const role = await requireActiveTeamMember(teamId, requesterId);
  if (role === 'observer') throw teamErrors.requirementReadOnly();
}

export async function findTeamRequirementByMeegoLink(
  teamId: number,
  requesterId: TeamActorId,
  link: MeegoLink,
): Promise<RequirementSummary | null> {
  await requireActiveTeamMember(teamId, requesterId);
  const requirements = await listTeamRequirements(teamId, requesterId);
  return requirements.find((requirement) => requirement.meego_source
    && requirement.meego_source.project_key === link.projectKey
    && requirement.meego_source.work_item_type_key === link.workItemTypeKey
    && requirement.meego_source.work_item_id === link.workItemId) ?? null;
}

export async function createMeegoTeamRequirement(
  teamId: number,
  requesterId: TeamActorId,
  link: MeegoLink,
  item: MeegoWorkItem,
): Promise<RequirementSummary> {
  await requireTeamRequirementWriteAccess(teamId, requesterId);
  const { requirementId } = await withTransaction(connection =>
    saveMeegoRequirement(connection, teamId, requesterId, link, { kind: 'api', item }));
  const requirements = await listTeamRequirements(teamId, requesterId);
  const requirement = requirements.find((row) => row.id === requirementId);
  if (!requirement) throw new Error('Meego 需求创建后读取失败');
  return requirement;
}

export interface ManualRequirementFields {
  name?: string;
  description?: string;
  associationValues?: Record<string, string>;
}

// Callers must already have checked team membership. Only expose field definitions, never the team prompt.
export async function requirementAssociationFields(teamId: number, tx?: WeaconTransaction) {
  const read = tx ? tx.queryOne.bind(tx) : queryOne;
  const row = await read<{ requirement_association_fields: unknown }>(
    'SELECT requirement_association_fields FROM weacon_team_collaboration_configs WHERE team_id = ?' +
      (tx ? ' FOR UPDATE' : ''), [teamId]);
  const raw = row?.requirement_association_fields;
  const fields = typeof raw === 'string' ? JSON.parse(raw) as unknown : raw;
  if (fields == null) return [];
  if (!Array.isArray(fields)) throw new Error('团队需求字段配置无效');
  return fields.map((field): { name: string; required: boolean } => {
    if (typeof field?.name !== 'string' || !field.name.trim()) throw new Error('团队需求字段配置无效');
    return { name: field.name, required: Boolean(field.required) };
  });
}

function manualRequirementValues(input: ManualRequirementFields, fields: Awaited<ReturnType<typeof requirementAssociationFields>>,
  direct = false) {
  const missing = input.name?.trim() ? [] : ['name'];
  const associationValues = Object.fromEntries(fields.map((field) => {
    const value = Object.hasOwn(input.associationValues ?? {}, field.name) ? input.associationValues![field.name].trim() : '';
    if ([...value].length > 500) throw new TeamError(`${field.name}不能超过 500 个字符`, 400, 'INVALID_REQUIREMENT_ASSOCIATION_VALUE');
    if (field.required && !value) missing.push('associationValues.' + field.name);
    return [field.name, value];
  }));
  if (direct && missing.length) {
    const labels = missing.map(key => key === 'name' ? '需求名称' : key.slice('associationValues.'.length));
    throw new TeamError('请补充' + labels.join('、'), 400, 'REQUIREMENT_FIELDS_REQUIRED', missing);
  }
  const name = normalizeRequirementName(input.name ?? '');
  if (missing.length) throw new TeamError('请填写' + missing[0].slice('associationValues.'.length), 400, 'REQUIRED_REQUIREMENT_ASSOCIATION_VALUE');
  return { name, description: normalizeRequirementDescription(input.description), associationValues };
}

type MeegoSource = { kind: 'api'; item: MeegoWorkItem } | { kind: 'manual'; fields: ManualRequirementFields };

// Lock before checking for an existing item. Reuse must work even when the caller only knows the URL.
export async function saveMeegoRequirement(
  tx: WeaconTransaction, teamId: number, requesterId: TeamActorId, link: MeegoLink,
  source: MeegoSource, targetId?: number,
): Promise<{ requirementId: number; existing: boolean }> {
  const member = await lockActiveTeamMember(tx, teamId, requesterId);
  if (member.role === 'observer') throw teamErrors.requirementReadOnly();
  if (targetId !== undefined) await lockTeamRequirement(tx, teamId, targetId);
  const item = source.kind === 'api' ? source.item : undefined;
  const projectKey = item?.projectKey ?? link.projectKey;
  const typeKey = item?.workItemTypeKey ?? link.workItemTypeKey;
  const workItemId = item?.id ?? link.workItemId;
  // API project/type keys can differ from the path in the original detail URL.
  const path = new URL(link.url).pathname;
  const linked = await tx.query<{ requirement_id: number }>(
    `SELECT ml.requirement_id FROM weacon_requirement_meego_links ml
       JOIN weacon_requirements r ON r.id = ml.requirement_id AND r.team_id = ml.team_id AND r.deleted_at IS NULL
      WHERE ml.team_id = ? AND ml.work_item_id = ? AND
        ((ml.project_key = ? AND ml.work_item_type_key = ?) OR ml.url IN (?, ?)) FOR UPDATE`,
    [teamId, workItemId, projectKey, typeKey, 'https://meego.feishu.cn' + path, 'https://meego.larkoffice.com' + path]);
  if (linked.length) {
    const id = Number(linked[0].requirement_id);
    if (linked.length > 1 || (targetId !== undefined && targetId !== id)) {
      throw new TeamError('这个 Meego 工作项已关联其他需求', 409, 'MEEGO_REQUIREMENT_ALREADY_LINKED');
    }
    return { requirementId: id, existing: true };
  }
  let requirementId = targetId;
  if (requirementId === undefined) {
    const fields = await requirementAssociationFields(teamId, tx);
    const { name, description, associationValues } = source.kind === 'manual'
      ? manualRequirementValues(source.fields, fields, true)
      : {
          name: normalizeRequirementName(source.item.name),
          description: normalizeRequirementDescription(source.item.description ? [...source.item.description].slice(0, 2000).join('') : null),
          associationValues: Object.fromEntries(fields.map(field => [field.name, ''])),
        };
    const result = await tx.execute(
      'INSERT INTO weacon_requirements (team_id, owner_sso_id, name, description, association_values) VALUES (?, ?, ?, ?, ?)',
      [teamId, primaryActorId(requesterId), name, description, JSON.stringify(associationValues)]);
    requirementId = result.insertId;
  }
  try {
    await tx.execute(
      `INSERT INTO weacon_requirement_meego_links
        (requirement_id, team_id, url, project_key, project_simple_name, work_item_type_key, work_item_id,
         state_key, meego_created_at, meego_updated_at, source_kind)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [requirementId, teamId, link.url, projectKey, item?.projectSimpleName ?? link.projectKey, typeKey, workItemId,
        item?.stateKey ?? null, item?.createdAt ?? null, item?.updatedAt ?? null, source.kind]);
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'ER_DUP_ENTRY') {
      throw new TeamError('该需求或 Meego 工作项已有其他关联', 409, 'MEEGO_REQUIREMENT_ALREADY_LINKED');
    }
    throw error;
  }
  return { requirementId, existing: false };
}

export async function lockTeamRequirement(tx: WeaconTransaction, teamId: number, requirementId: number) {
  const row = await tx.queryOne<{ id: number; name: string }>(
    'SELECT id, name FROM weacon_requirements WHERE id = ? AND team_id = ? AND deleted_at IS NULL FOR UPDATE',
    [requirementId, teamId]);
  if (!row) throw new TeamError('需求不存在或不属于当前团队', 404, 'REQUIREMENT_NOT_FOUND');
  return row;
}

export async function createTeamRequirement(
  teamId: number,
  requesterId: TeamActorId,
  input: { name: string; description?: string; associationValues?: Record<string, string>; feishuChatId?: string },
  tx?: WeaconTransaction,
): Promise<RequirementSummary> {
  if (!tx) await ensureTeamSchema();
  const role = tx ? (await lockActiveTeamMember(tx, teamId, requesterId)).role : await requireActiveTeamMember(teamId, requesterId);
  const read = tx ? tx.queryOne.bind(tx) : queryOne;
  const write = tx ? tx.execute.bind(tx) : execute;
  if (role === 'observer') throw teamErrors.requirementReadOnly();
  const { name, description, associationValues } = manualRequirementValues(input, await requirementAssociationFields(teamId, tx));
  const feishuChatId = normalizeFeishuChatId(input.feishuChatId);
  const ownerId = primaryActorId(requesterId);
  let result: WeaconExecuteResult;
  try {
    result = await write(
      'INSERT INTO weacon_requirements (team_id, owner_sso_id, name, description, association_values, feishu_chat_id) VALUES (?, ?, ?, ?, ?, ?)',
      [teamId, ownerId, name, description, JSON.stringify(associationValues), feishuChatId],
    );
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'ER_DUP_ENTRY') {
      throw new TeamError('这个飞书群已绑定当前团队的其他需求', 409, 'FEISHU_CHAT_ALREADY_LINKED');
    }
    throw error;
  }
  const requirement = await read<RequirementSummary>(
    `SELECT r.*, u.name AS owner_name, u.email AS owner_email,
            u.username AS owner_username, u.avatar AS owner_avatar
            , NULL AS meego_source
       FROM weacon_requirements r
       LEFT JOIN weacon_users u ON u.sso_id = r.owner_sso_id
      WHERE r.id = ? AND r.team_id = ?`,
    [result.insertId, teamId],
  );
  if (!requirement) throw new Error('需求创建后读取失败');
  return requirement;
}

export async function updateTeamRequirement(
  teamId: number,
  requirementId: number,
  requesterId: TeamActorId,
  input: { name: string; description?: string | null; associationValues?: Record<string, string>; feishuChatId?: string | null },
): Promise<RequirementSummary> {
  await ensureTeamSchema();
  const role = await requireActiveTeamMember(teamId, requesterId);
  if (role === 'observer') throw teamErrors.requirementReadOnly();
  const existing = await queryOne<{ id: number }>(
    'SELECT id FROM weacon_requirements WHERE id = ? AND team_id = ? AND deleted_at IS NULL',
    [requirementId, teamId],
  );
  if (!existing) throw teamErrors.notFound();
  const name = normalizeRequirementName(input.name);
  const description = normalizeRequirementDescription(input.description);
  const feishuChatId = normalizeFeishuChatId(input.feishuChatId);
  const config = await queryOne<{ requirement_association_fields: Array<{ name: string; required: boolean }> }>(
    'SELECT requirement_association_fields FROM weacon_team_collaboration_configs WHERE team_id = ?',
    [teamId],
  );
  const fields = Array.isArray(config?.requirement_association_fields) ? config.requirement_association_fields : [];
  const associationValues = Object.fromEntries(fields.map((field) => {
    const value = String(input.associationValues?.[field.name] ?? '').trim();
    if ([...value].length > 500) throw new TeamError(`${field.name}不能超过 500 个字符`, 400, 'INVALID_REQUIREMENT_ASSOCIATION_VALUE');
    if (field.required && !value) throw new TeamError(`请填写${field.name}`, 400, 'REQUIRED_REQUIREMENT_ASSOCIATION_VALUE');
    return [field.name, value];
  }));
  try {
    await execute(
      'UPDATE weacon_requirements SET name = ?, description = ?, association_values = ?, feishu_chat_id = ? WHERE id = ? AND team_id = ? AND deleted_at IS NULL',
      [name, description, JSON.stringify(associationValues), feishuChatId, requirementId, teamId],
    );
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'ER_DUP_ENTRY') {
      throw new TeamError('这个飞书群已绑定当前团队的其他需求', 409, 'FEISHU_CHAT_ALREADY_LINKED');
    }
    throw error;
  }
  const requirement = await queryOne<RequirementSummary>(
    `SELECT r.*, u.name AS owner_name, u.email AS owner_email,
            u.username AS owner_username, u.avatar AS owner_avatar,
            CASE WHEN ml.id IS NULL THEN NULL ELSE JSON_OBJECT(
              'url', ml.url, 'project_key', ml.project_key, 'project_simple_name', ml.project_simple_name,
              'work_item_type_key', ml.work_item_type_key, 'work_item_id', ml.work_item_id,
              'state_key', ml.state_key, 'created_at', ml.meego_created_at, 'updated_at', ml.meego_updated_at) END AS meego_source
       FROM weacon_requirements r
       LEFT JOIN weacon_users u ON u.sso_id = r.owner_sso_id
       LEFT JOIN weacon_requirement_meego_links ml ON ml.requirement_id = r.id
      WHERE r.id = ? AND r.team_id = ? AND r.deleted_at IS NULL`,
    [requirementId, teamId],
  );
  if (!requirement) throw teamErrors.notFound();
  return requirement;
}

export async function softDeleteTeamRequirement(
  teamId: number,
  requirementId: number,
  requesterId: TeamActorId,
): Promise<void> {
  await ensureTeamSchema();
  const role = await requireActiveTeamMember(teamId, requesterId);
  if (role === 'observer') throw teamErrors.requirementReadOnly();
  await withTransaction(async (connection) => {
    const result = await txExecute(
      connection,
      'UPDATE weacon_requirements SET deleted_at = CURRENT_TIMESTAMP(3), feishu_chat_id = NULL WHERE id = ? AND team_id = ? AND deleted_at IS NULL',
      [requirementId, teamId],
    );
    if (result.affectedRows === 0) throw teamErrors.notFound();
    await txExecute(
      connection,
      'DELETE FROM weacon_user_bot_group_worktrees WHERE requirement_id = ? AND team_id = ?',
      [requirementId, teamId],
    );
    // The requirement remains soft-deleted so linked task history does not become
    // orphaned, but its external source identity is released for a future import.
    await txExecute(
      connection,
      'DELETE FROM weacon_requirement_meego_links WHERE requirement_id = ? AND team_id = ?',
      [requirementId, teamId],
    );
  });
}

export async function resolveRequirementForTask(requirementId: number, requesterId: TeamActorId): Promise<RequirementSummary> {
  await ensureTeamSchema();
  const actor = actorPlaceholders(requesterId);
  const requirement = await queryOne<RequirementSummary>(
    `SELECT r.*, NULL AS owner_name, NULL AS owner_email, NULL AS owner_username, NULL AS owner_avatar,
            NULL AS meego_source
       FROM weacon_requirements r
       JOIN weacon_teams t ON t.id = r.team_id AND t.archived_at IS NULL
       JOIN weacon_team_members tm ON tm.team_id = r.team_id AND tm.user_id IN (${actor.sql})
      WHERE r.id = ? AND r.deleted_at IS NULL`,
    [...actor.ids, requirementId],
  );
  if (!requirement) throw teamErrors.notFound();
  return requirement;
}

export async function resolveWritableRequirementForTask(
  requirementId: number,
  requesterId: TeamActorId,
): Promise<RequirementSummary> {
  const requirement = await resolveRequirementForTask(requirementId, requesterId);
  const role = await requireActiveTeamMember(requirement.team_id, requesterId);
  if (role === 'observer') throw teamErrors.requirementReadOnly();
  return requirement;
}

export async function listRequirementTasks(
  teamId: number,
  requirementId: number,
  requesterId: TeamActorId,
): Promise<RequirementTaskSummary[]> {
  await ensureTaskRequirementSchema();
  await ensureAgentRuntimeSnapshotSchema();
  const role = await requireActiveTeamMember(teamId, requesterId);
  const requirement = await queryOne<{ id: number }>('SELECT id FROM weacon_requirements WHERE id = ? AND team_id = ? AND deleted_at IS NULL', [requirementId, teamId]);
  if (!requirement) throw teamErrors.notFound();
  const tasks = await query<Omit<RequirementTaskSummary, 'chats'>>(
    `SELECT t.task_id, t.requirement_id, t.agent_id, t.owner_sso_id, t.name, t.description, t.repos, t.status, t.workspace_kind, t.created_at,
            u.name AS owner_name, u.email AS owner_email, u.username AS owner_username, u.avatar AS owner_avatar
       FROM weacon_tasks t
       LEFT JOIN weacon_users u ON u.sso_id = t.owner_sso_id
      WHERE t.requirement_id = ?
      ORDER BY t.created_at DESC, t.id DESC`,
    [requirementId],
  );
  if (tasks.length === 0) return [];
  const taskIds = tasks.map((task) => task.task_id);
  const placeholders = taskIds.map(() => '?').join(',');
  // The drawer is owner-only even when the viewer can operate other chats via
  // a shared link or as the machine owner. The send API rechecks access.
  await ensureDevboxSharingSchema();
  const actor = actorPlaceholders(requesterId);
  const devbox = buildDevboxSearchVisibility(actor.ids);
  const chats = await query<Omit<RequirementChatSummary, 'can_continue'> & { can_continue: number | boolean }>(
    `SELECT tc.chat_id, tc.task_id, tc.status, tc.title, tc.provider, tc.chat_kind, tc.session_id, tc.settings_json, tc.created_at,
            CASE WHEN ? = 1 AND tc.chat_kind IN ('task-chat', 'agent-chat')
              AND (tc.owner_sso_id IN (${actor.sql}) OR chat_owner.email IN (${actor.sql}))
              AND chat_task.archived_at IS NULL AND chat_task.archive_job_id IS NULL
              AND chat_task.status IN ('ready', 'ready_with_warnings')
              AND ${devbox.sql} THEN 1 ELSE 0 END AS can_continue,
            CASE
              WHEN JSON_CONTAINS(COALESCE(agent.active_chats, JSON_ARRAY()), JSON_QUOTE(tc.chat_id))
                AND (agent.runtime_report_at IS NULL OR agent.runtime_report_at < CURRENT_TIMESTAMP - INTERVAL 30 SECOND) THEN 'stale'
              WHEN JSON_CONTAINS(COALESCE(agent.active_chats, JSON_ARRAY()), JSON_QUOTE(tc.chat_id)) THEN 'running'
              ELSE 'idle'
            END AS run_state,
            (JSON_CONTAINS(COALESCE(agent.active_chats, JSON_ARRAY()), JSON_QUOTE(tc.chat_id))
              AND COALESCE(agent.runtime_report_at >= CURRENT_TIMESTAMP - INTERVAL 30 SECOND, FALSE)) AS running,
            collaboration.source_owner_sso_id AS inquiry_source_sso_id,
            source_user.name AS inquiry_source_name,
            source_user.email AS inquiry_source_email,
            source_user.avatar AS inquiry_source_avatar,
            collaboration.target_owner_sso_id AS inquiry_target_sso_id,
            target_user.name AS inquiry_target_name,
            target_user.email AS inquiry_target_email,
            target_user.avatar AS inquiry_target_avatar
       FROM weacon_task_chats tc
       JOIN weacon_tasks chat_task ON chat_task.task_id = tc.task_id
       LEFT JOIN weacon_agents agent ON agent.agent_id = chat_task.agent_id
       LEFT JOIN weacon_users chat_owner ON chat_owner.sso_id = tc.owner_sso_id
       LEFT JOIN weacon_chat_collaborations collaboration ON collaboration.chat_id = tc.chat_id
       LEFT JOIN weacon_users source_user ON source_user.sso_id = collaboration.source_owner_sso_id
       LEFT JOIN weacon_users target_user ON target_user.sso_id = collaboration.target_owner_sso_id
      WHERE tc.chat_kind NOT IN ('temporary-chat', 'local-chat') AND tc.task_id IN (${placeholders})
        AND ${taskChatListParentExistsSql()}
      ORDER BY tc.created_at DESC, tc.id DESC`,
    [role === 'observer' ? 0 : 1, ...actor.ids, ...actor.ids, ...devbox.params, ...taskIds],
  );
  const chatsByTask = new Map<string, RequirementChatSummary[]>();
  for (const chat of chats) {
    const group = chatsByTask.get(chat.task_id) ?? [];
    group.push({ ...chat, can_continue: chat.can_continue === 1 || chat.can_continue === true });
    chatsByTask.set(chat.task_id, group);
  }
  return tasks.map((task) => ({ ...task, chats: chatsByTask.get(task.task_id) ?? [] }));
}

export async function updateTeam(
  teamId: number,
  requesterId: TeamActorId,
  patch: { name?: string; description?: string | null },
): Promise<TeamSummary> {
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
  await withTransaction(async (connection) => {
    const members = await lockActiveTeamMembers(connection, teamId);
    requireAdmin(members, requesterId);
    if (fields.length) {
      await txExecute(connection, `UPDATE weacon_teams SET ${fields.join(', ')}, updated_at = CURRENT_TIMESTAMP(3) WHERE id = ?`, [
        ...params,
        teamId,
      ]);
    }
  });
  return (await getTeamDetail(teamId, requesterId)).team;
}

export async function archiveTeam(teamId: number, requesterId: TeamActorId): Promise<void> {
  await ensureTeamSchema();
  await withTransaction(async (connection) => {
    const members = await lockActiveTeamMembers(connection, teamId);
    requireAdmin(members, requesterId);
    await txExecute(
      connection,
      'UPDATE weacon_teams SET archived_at = CURRENT_TIMESTAMP(3), updated_at = CURRENT_TIMESTAMP(3) WHERE id = ?',
      [teamId],
    );
  });
}

export async function addTeamMembers(
  teamId: number,
  requesterId: TeamActorId,
  rawUserIds: string[],
  rawRole?: string,
): Promise<string[]> {
  await ensureTeamSchema();
  const userIds = normalizeUserIds(rawUserIds);
  if (!userIds.length) throw teamErrors.noUsers();
  const role = normalizeRole(rawRole);
  return withTransaction(async (connection) => {
    const members = await lockActiveTeamMembers(connection, teamId);
    requireAdmin(members, requesterId);
    const placeholders = userIds.map(() => '?').join(',');
    const known = await txRows<{ sso_id: string; email: string | null }>(
      connection,
      `SELECT sso_id, email FROM weacon_users
        WHERE sso_id IN (${placeholders}) OR email IN (${placeholders})`,
      [...userIds, ...userIds],
    );
    const resolvedIds = new Map<string, string>();
    for (const user of known) {
      const preferredId = user.email?.trim() || user.sso_id;
      resolvedIds.set(user.sso_id, preferredId);
      if (user.email) resolvedIds.set(user.email, preferredId);
    }
    const missing = userIds.filter((userId) => !resolvedIds.has(userId));
    if (missing.length) throw teamErrors.usersNotFound(missing);
    for (const userId of userIds) {
      const memberId = resolvedIds.get(userId);
      if (!memberId) continue;
      await txExecute(
        connection,
        'INSERT IGNORE INTO weacon_team_members (team_id, user_id, role) VALUES (?, ?, ?)',
        [teamId, memberId, role],
      );
    }
    return userIds.map((userId) => resolvedIds.get(userId) ?? userId);
  });
}

export async function setTeamMemberRole(
  teamId: number,
  requesterId: TeamActorId,
  targetUserId: string,
  rawRole: string,
): Promise<void> {
  await ensureTeamSchema();
  const role = normalizeRole(rawRole);
  await withTransaction(async (connection) => {
    const members = await lockActiveTeamMembers(connection, teamId);
    requireAdmin(members, requesterId);
    const target = members.find((member) => member.user_id === targetUserId);
    if (!target) throw teamErrors.targetNotMember();
    if (target.role === role) return;
    if (target.role === 'admin' && role !== 'admin' && members.filter((member) => member.role === 'admin').length <= 1) {
      throw teamErrors.lastAdmin();
    }
    await txExecute(connection, 'UPDATE weacon_team_members SET role = ? WHERE team_id = ? AND user_id = ?', [
      role,
      teamId,
      targetUserId,
    ]);
  });
}

export async function removeTeamMember(
  teamId: number,
  requesterId: TeamActorId,
  targetUserId: string,
): Promise<void> {
  await ensureTeamSchema();
  await withTransaction(async (connection) => {
    const members = await lockActiveTeamMembers(connection, teamId);
    const requester = findActorMember(members, requesterId);
    if (!requester) throw teamErrors.notMember();
    if (targetUserId !== requester.user_id && requester.role !== 'admin') throw teamErrors.notAdmin();
    const target = members.find((member) => member.user_id === targetUserId);
    if (!target) throw teamErrors.targetNotMember();
    if (members.length <= 1) throw teamErrors.lastMember();
    if (target.role === 'admin' && members.filter((member) => member.role === 'admin').length <= 1) {
      throw teamErrors.lastAdmin();
    }
    await txExecute(connection, 'DELETE FROM weacon_team_members WHERE team_id = ? AND user_id = ?', [teamId, targetUserId]);
  });
}

export async function searchTeamUsers(search: string, limit = 20): Promise<TeamUserOption[]> {
  const q = search.trim();
  if (q.length < 2) return [];
  const pattern = `%${q.replaceAll('\\', '\\\\').replaceAll('%', '\\%').replaceAll('_', '\\_')}%`;
  return query<TeamUserOption>(
    `SELECT COALESCE(NULLIF(email, ''), sso_id) AS sso_id, name, email, username, avatar
       FROM weacon_users
      WHERE sso_id LIKE ? ESCAPE '\\\\'
         OR name LIKE ? ESCAPE '\\\\'
         OR email LIKE ? ESCAPE '\\\\'
         OR username LIKE ? ESCAPE '\\\\'
      ORDER BY name IS NULL, name, username, sso_id
      LIMIT ${Math.max(1, Math.min(50, Math.trunc(limit)))}`,
    [pattern, pattern, pattern, pattern],
  );
}
