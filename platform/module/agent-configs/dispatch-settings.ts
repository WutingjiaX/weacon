import 'server-only';
import type { SessionIdentity } from '../auth';
import { getSelectedTeamId } from '../auth/user-settings';
import { queryWeaconRows, queryOneWeaconRow, type WeaconTransaction } from '../rds';
import { agentBoundWorkspaceSchemaAvailable, agentDevboxGrantsSchemaAvailable, agentTaskDispatchSchemaAvailable } from '../rds/schema';
import { listRepositoryTemplates } from '../repository-templates';
import { requireTeamAgentAccess } from './access';
import { readAgentDevboxGrants, teamDispatchAccess, writeTeamDevboxGrants } from './devbox-grants';
import { UserAgentConfigError } from './files';
import type { ConfigOwner } from './store';
import type { AgentBoundWorkspace, AgentConfigInput, AgentRepositoryTemplate } from './types';
import type { TaskRow } from '../tasks/registry';
import { positiveConfigId } from './version';

const maxDevboxes = 20;
export const dispatchDevboxId = /^[A-Za-z0-9_-]{1,64}$/;

export async function requireAgentTaskDispatchSchema(tx?: WeaconTransaction) {
  if (!await agentTaskDispatchSchemaAvailable(tx)) {
    throw new UserAgentConfigError('Agent 派发需要数据库迁移 081', 503, 'SCHEMA_REQUIRED');
  }
}

export function parseDispatchSettings(input: AgentConfigInput) {
  let boundWorkspace: AgentBoundWorkspace | null | undefined;
  if (input.boundWorkspace === null) boundWorkspace = null;
  else if (input.boundWorkspace !== undefined) {
    const workspace = input.boundWorkspace as Partial<AgentBoundWorkspace>;
    if (typeof workspace?.devboxId !== 'string' || !dispatchDevboxId.test(workspace.devboxId)
      || typeof workspace.taskId !== 'string' || !dispatchDevboxId.test(workspace.taskId)) {
      throw new UserAgentConfigError('请选择绑定工作区的 DevBox 和 Task');
    }
    boundWorkspace = { devboxId: workspace.devboxId, taskId: workspace.taskId };
  }
  let repositoryTemplate: AgentRepositoryTemplate | null | undefined;
  if (input.repositoryTemplate === null) repositoryTemplate = null;
  else if (input.repositoryTemplate !== undefined) {
    const value = input.repositoryTemplate as Partial<AgentRepositoryTemplate>;
    repositoryTemplate = { id: positiveConfigId(value?.id, '模板 ID'), teamId: positiveConfigId(value?.teamId, '模板团队 ID') };
  }
  const ids = input.devboxIds;
  if (ids !== undefined && (!Array.isArray(ids) || ids.length > maxDevboxes
    || ids.some((id) => typeof id !== 'string' || !dispatchDevboxId.test(id)) || new Set(ids).size !== ids.length)) {
    throw new UserAgentConfigError(`请选择最多 ${maxDevboxes} 台不同的 DevBox`);
  }
  return { repositoryTemplate, devboxIds: ids as string[] | undefined, boundWorkspace };
}

export async function readDispatchSettings(configId: number, templateId: number | null, owner: ConfigOwner, tx?: WeaconTransaction) {
  if (!await agentTaskDispatchSchemaAvailable(tx)) return {};
  const query = tx ? tx.query.bind(tx) : queryWeaconRows;
  const one = tx ? tx.queryOne.bind(tx) : queryOneWeaconRow;
  const template = templateId == null ? null : await one<{ id: number; teamId: number; name: string }>(
    'SELECT id, team_id AS teamId, name FROM weacon_requirement_templates WHERE id = ?', [templateId],
  );
  const boxes = await query<{ agent_id: string }>(
    'SELECT agent_id FROM weacon_agent_config_devboxes WHERE agent_config_id = ? ORDER BY position', [configId],
  );
  const grants = owner.type === 'team' ? await readAgentDevboxGrants(configId, tx) : [];
  return {
    repositoryTemplate: template ? { ...template, id: Number(template.id), teamId: Number(template.teamId) } : null,
    devboxIds: boxes.map(({ agent_id }) => agent_id),
    ...(grants.length ? { agentOnlyDevboxes: grants } : {}),
  };
}

export async function listDispatchDevboxes(actor: SessionIdentity, owner: ConfigOwner, privateIds: 'owned' | string[] = []) {
  const { listAccessibleAgents } = await import('../agents/access');
  return (await listAccessibleAgents(actor)).filter((agent) => {
    if (owner.type === 'personal') return agent.access_role === 'owner';
    if (agent.shared_teams.some(team => Number(team.id) === owner.teamId)) return true;
    return agent.access_role === 'owner' && (privateIds === 'owned' || privateIds.includes(agent.agent_id));
  });
}

export async function requireBoundDispatchTask(actor: SessionIdentity, owner: ConfigOwner, workspace: AgentBoundWorkspace,
  tx?: WeaconTransaction, configId?: number, grantScope: 'bound' | 'created' = 'bound') {
  const { teamActorIds } = await import('../teams/http');
  const ids = teamActorIds(actor);
  const query = tx ? tx.queryOne.bind(tx) : queryOneWeaconRow;
  const scope = owner.type === 'team'
    ? teamDispatchAccess(owner.teamId!, configId, grantScope === 'created' ? '' : workspace.taskId)
    : { sql: `a.owner_sso_id IN (${ids.map(() => '?').join(',')})`, params: ids };
  if (owner.type === 'team' && await requireTeamAgentAccess(actor, owner.teamId!, false, tx, false) === 'observer') {
    throw new UserAgentConfigError('团队观察者无法使用此工作区', 403);
  }
  const created = grantScope === 'created' && configId !== undefined;
  const task = await query<TaskRow>(`SELECT t.* FROM weacon_tasks t JOIN weacon_agents a ON a.agent_id = t.agent_id
    WHERE t.task_id = ? AND t.agent_id = ? AND ${scope.sql}
      ${created ? `AND EXISTS (SELECT 1 FROM weacon_agent_task_dispatches origin
        WHERE origin.task_id = t.task_id AND origin.devbox_id = t.agent_id AND origin.agent_config_id = ?)` : ''}
      ${tx ? 'FOR UPDATE' : ''}`,
  [workspace.taskId, workspace.devboxId, ...scope.params, ...(created ? [configId] : [])]);
  if (!task) throw new UserAgentConfigError('指定的工作区不存在或当前无权使用', 403);
  const { canCreateTaskChat } = await import('../tasks/create-task-chat');
  if (!canCreateTaskChat(task)) throw new UserAgentConfigError('指定的 Task 尚未就绪或已经归档、删除', 409);
  return task;
}

export async function getDispatchSettingsOptions(actor: SessionIdentity, owner: ConfigOwner, devboxId?: string) {
  if (!await agentTaskDispatchSchemaAvailable()) return { available: false, templates: [], devboxes: [] };
  const role = owner.type === 'team' ? await requireTeamAgentAccess(actor, owner.teamId!) : null;
  if (role === 'observer') {
    return { available: true, templates: [], devboxes: [] };
  }
  const privateIds = role === 'admin' && await agentDevboxGrantsSchemaAvailable() ? 'owned' : undefined;
  const bindingAvailable = await agentBoundWorkspaceSchemaAvailable()
    && (await import('../tasks/orchestrator-queue-compat.mjs')).orchestratorQueueReady();
  if (devboxId) {
    if (!bindingAvailable) throw new UserAgentConfigError('Platform 尚未就绪，暂时无法绑定工作区', 503);
    if (!(await listDispatchDevboxes(actor, owner, privateIds)).some((device) => device.agent_id === devboxId)) {
      throw new UserAgentConfigError('DevBox 不在当前 Agent 的可选范围', 403);
    }
    const { listChatCreationTasks } = await import('../tasks/chat-creation-targets');
    return { tasks: await listChatCreationTasks(actor, [devboxId]) };
  }
  const teamId = owner.type === 'team' ? owner.teamId : await getSelectedTeamId(actor.ssoId);
  const { teamActorIds } = await import('../teams/http');
  const [templates, devices] = await Promise.all([
    teamId ? listRepositoryTemplates(teamId, teamActorIds(actor)) : [],
    listDispatchDevboxes(actor, owner, privateIds),
  ]);
  return { available: true, bindingAvailable, templates: templates.map((template) => ({ id: Number(template.id), teamId: Number(template.team_id), name: template.name })),
    devboxes: devices.map((device) => ({ id: device.agent_id, name: device.name || device.hostname || device.agent_id,
      owner: device.owner_name, status: device.status,
      ...(owner.type === 'team' && !device.shared_teams.some(team => Number(team.id) === owner.teamId) ? { private: true } : {}) })) };
}

export async function writeDispatchSettings(tx: WeaconTransaction, actor: SessionIdentity, owner: ConfigOwner, configId: number,
  { repositoryTemplate, devboxIds, boundWorkspace }: ReturnType<typeof parseDispatchSettings>) {
  if (repositoryTemplate === undefined && devboxIds === undefined && boundWorkspace === undefined) return;
  await requireAgentTaskDispatchSchema(tx);
  if (repositoryTemplate) {
    const teamId = owner.type === 'team' ? owner.teamId : await getSelectedTeamId(actor.ssoId, tx);
    if (teamId !== repositoryTemplate.teamId) throw new UserAgentConfigError('请选择当前团队的仓库模板');
    if (owner.type === 'personal') await requireTeamAgentAccess(actor, repositoryTemplate.teamId, false, tx, false);
    const template = await tx.queryOne('SELECT id FROM weacon_requirement_templates WHERE id = ? AND team_id = ? FOR UPDATE',
      [repositoryTemplate.id, repositoryTemplate.teamId]);
    if (!template) throw new UserAgentConfigError('仓库模板不存在或已失效', 409);
  }
  const grantsAvailable = owner.type === 'team' && await agentDevboxGrantsSchemaAvailable(tx);
  if (grantsAvailable && devboxIds !== undefined) {
    await writeTeamDevboxGrants(tx, actor, owner.teamId!, configId, devboxIds);
  } else if (devboxIds?.length) {
    const slots = devboxIds.map(() => '?').join(',');
    const ids = owner.type === 'personal' ? (await import('../teams/http')).teamActorIds(actor) : [];
    const boxes = owner.type === 'team'
      ? await tx.query(`SELECT a.agent_id FROM weacon_agents a JOIN weacon_devbox_team_shares s ON s.agent_id = a.agent_id
          WHERE s.team_id = ? AND a.agent_id IN (${slots}) FOR UPDATE`, [owner.teamId, ...devboxIds])
      : await tx.query(`SELECT agent_id FROM weacon_agents WHERE owner_sso_id IN (${ids.map(() => '?').join(',')})
          AND agent_id IN (${slots}) FOR UPDATE`, [...ids, ...devboxIds]);
    if (boxes.length !== devboxIds.length) throw new UserAgentConfigError('部分 DevBox 已不在可选范围，请刷新后重试', 409);
  }
  if (repositoryTemplate !== undefined) {
    await tx.execute('UPDATE weacon_agent_configs SET repository_template_id = ?, updated_at = updated_at WHERE id = ?', [repositoryTemplate?.id ?? null, configId]);
  }
  if (devboxIds !== undefined) {
    await tx.execute('DELETE FROM weacon_agent_config_devboxes WHERE agent_config_id = ?', [configId]);
    if (devboxIds.length) await tx.execute(`INSERT INTO weacon_agent_config_devboxes (agent_config_id, agent_id, position)
      VALUES ${devboxIds.map(() => '(?, ?, ?)').join(',')}`, devboxIds.flatMap((id, position) => [configId, id, position]));
  }
  if (boundWorkspace !== undefined) {
    if (!await agentBoundWorkspaceSchemaAvailable(tx)) throw new UserAgentConfigError('绑定工作区需要数据库迁移 081', 503, 'SCHEMA_REQUIRED');
    if (grantsAvailable) {
      await writeTeamDevboxGrants(tx, actor, owner.teamId!, configId, boundWorkspace);
    }
    if (boundWorkspace) {
      if (!(await import('../tasks/orchestrator-queue-compat.mjs')).orchestratorQueueReady()) {
        throw new UserAgentConfigError('Platform 队列升级期间暂缓绑定工作区，请稍后再试', 503);
      }
      await requireBoundDispatchTask(actor, owner, boundWorkspace, tx, grantsAvailable ? configId : undefined);
    }
    await tx.execute('UPDATE weacon_agent_configs SET bound_workspace = ?, updated_at = updated_at WHERE id = ?',
      [boundWorkspace ? JSON.stringify(boundWorkspace) : null, configId]);
  }
}
