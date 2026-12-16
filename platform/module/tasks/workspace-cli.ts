import 'server-only';
import { createHash, randomUUID } from 'node:crypto';
import { devboxUsePredicate, DevboxAccessError, requireDevboxUse } from '../agents/access';
import { dispatchAction } from '../agents/registry';
import type { SessionIdentity } from '../auth';
import { requireManualMeegoWriter } from '../meego/manual-release';
import { getMeegoWorkItem, MeegoError, parseMeegoLink, resolveMeegoUser } from '../meego';
import { queryWeaconRows, queryOneWeaconRow, withWeaconTransaction, type WeaconTransaction } from '../rds';
import { ensureMeegoLinkSourceSchema, ensureWorkspaceCreateSchema } from '../rds/schema';
import { materializeTeamRepositoryConfigs } from '../team-repositories';
import { TeamError, teamErrors } from '../teams/errors';
import { teamActorIds } from '../teams/http';
import {
  createTeamRequirement, requireActiveTeamMember, lockActiveTeamMember,
  lockTeamRequirement, requireTeamRequirementWriteAccess, saveMeegoRequirement, requirementAssociationFields,
} from '../teams/service';
import { dispatchWorktreeCreation } from './dispatch-worktree';
import { createTask } from './registry';
import { parseWorkspaceInput } from './workspace-input';

type Write = Exclude<ReturnType<typeof parseWorkspaceInput>, { operation: 'requirement-list' }>;
type Task = Extract<Write, { operation: 'task-create' }>;
type Receipt = { input_hash: string; requirement_id: number | null; task_id: string | null; action_id: string | null };
type VerifySource = (tx: WeaconTransaction) => Promise<void>;
type Result = { requirementId?: number; taskId?: string; actionId?: string; existing?: boolean; replayed?: boolean };

async function prepareRepositories(input: Task, ids: string[]) {
  if (!input.repos.length) return [];
  const response = await dispatchAction(input.devboxId, { type: 'repo-list' },
    { persist: false, affectsCircuitBreaker: false, timeoutMs: 8_000 });
  type Repo = { name: string; status: string; path: string; remoteUrl: string | null };
  const details = (response.body as { result?: { repoDetails?: Repo[] } } | null)?.result?.repoDetails;
  if (!response.ok || !Array.isArray(details)) throw new TeamError('无法核验目标开发机仓库', 409, 'REPO_LIST_UNAVAILABLE');
  const targets = input.repos.map(({ name }) => {
    const repo = details.find(item => item.name === name && item.status === 'ready');
    if (!repo) throw new TeamError(`目标开发机仓库不可用：${name}`, 409, 'REPO_UNAVAILABLE');
    return { name, gitPath: repo.remoteUrl ?? repo.path };
  });
  return input.teamId ? materializeTeamRepositoryConfigs(input.teamId, ids, targets) : [];
}

async function prepareMeego(actor: SessionIdentity, teamId: number, url: string, manual: Write['manual']) {
  const link = parseMeegoLink(url);
  if (!Number.isSafeInteger(Number(link.workItemId)) || Number(link.workItemId) <= 0 || link.workItemId !== String(Number(link.workItemId))) {
    throw new MeegoError('工作项 ID 无效', 400, 'MEEGO_LINK_INVALID');
  }
  if (manual) {
    if (new URL(link.url).port) throw new MeegoError('Meego 链接不能包含自定义端口', 400, 'MEEGO_LINK_INVALID');
    return { link, manual };
  }
  // Legacy clients used URL-only operations to fetch the work item. Never fall back here for direct writes.
  const existing = await queryOneWeaconRow<{ id: number }>(
    `SELECT r.id FROM weacon_requirement_meego_links ml
       JOIN weacon_requirements r ON r.id = ml.requirement_id AND r.team_id = ml.team_id AND r.deleted_at IS NULL
      WHERE ml.team_id = ? AND ml.project_key = ? AND ml.work_item_type_key = ? AND ml.work_item_id = ?`,
    [teamId, link.projectKey, link.workItemTypeKey, link.workItemId]);
  if (existing) return { link, existingId: Number(existing.id) };
  const user = await resolveMeegoUser(actor);
  const item = await getMeegoWorkItem(link, user.userKey);
  if (item.id !== link.workItemId) throw new MeegoError('Meego 返回的工作项 ID 不匹配', 502, 'MEEGO_ITEM_MISMATCH');
  return { link, item };
}

async function resolveRequirement(tx: WeaconTransaction, input: Write, ids: string[], source?: Awaited<ReturnType<typeof prepareMeego>>): Promise<Result> {
  const { teamId } = input;
  if (!teamId) return {};
  if (input.operation === 'requirement-create' && input.name !== undefined) {
    const row = await createTeamRequirement(teamId, ids, input, tx);
    return { requirementId: Number(row.id), existing: false };
  }
  const targetId = input.requirementId;
  if (source?.manual) return saveMeegoRequirement(tx, teamId, ids, source.link, { kind: 'manual', fields: source.manual }, targetId);
  if (source?.item) return saveMeegoRequirement(tx, teamId, ids, source.link, { kind: 'api', item: source.item }, targetId);
  if ((await lockActiveTeamMember(tx, teamId, ids)).role === 'observer') throw teamErrors.requirementReadOnly();
  const requirementId = source?.existingId ?? targetId;
  if (requirementId) await lockTeamRequirement(tx, teamId, requirementId);
  if (source) {
    const { link } = source;
    if (targetId && targetId !== requirementId) throw new TeamError('Meego 工作项已关联其他需求', 409, 'MEEGO_REQUIREMENT_ALREADY_LINKED');
    // The link may have changed between the preflight and the transaction.
    const current = await tx.queryOne(`SELECT id FROM weacon_requirement_meego_links WHERE team_id = ? AND requirement_id = ?
      AND project_key = ? AND work_item_type_key = ? AND work_item_id = ? FOR UPDATE`,
    [teamId, requirementId, link.projectKey, link.workItemTypeKey, link.workItemId]);
    if (!current) throw new TeamError('Meego 关联已变化，请重新确认', 409, 'MEEGO_LINK_CHANGED');
  }
  return { requirementId, existing: Boolean(requirementId) };
}

function replay(row: Receipt, hash: string): Result {
  if (row.input_hash !== hash) throw new TeamError('requestId 已用于不同请求', 409, 'REQUEST_CONFLICT');
  return { requirementId: row.requirement_id == null ? undefined : Number(row.requirement_id),
    taskId: row.task_id ?? undefined, actionId: row.action_id ?? undefined, replayed: true };
}

const receiptSql = 'SELECT input_hash, requirement_id, task_id, action_id FROM weacon_workspace_create_requests WHERE actor_sso_id = ? AND request_id = ?';

async function createWorkspace(actor: SessionIdentity, input: Write, verifySource?: VerifySource) {
  const ids = teamActorIds(actor);
  const task = input.operation === 'task-create' ? input : undefined;
  if (input.teamId) await requireTeamRequirementWriteAccess(input.teamId, ids);
  if (task) await requireDevboxUse(task.devboxId, actor);
  const key = [actor.ssoId, input.requestId];
  const hash = createHash('sha256').update(JSON.stringify(input)).digest('hex');
  const prior = await queryOneWeaconRow<Receipt>(receiptSql, key);
  if (prior) return replay(prior, hash);

  // External calls run before taking any SQL locks. Never accept git paths, scripts or Meego credentials from the caller.
  const managedConfigs = task ? await prepareRepositories(task, ids) : [];
  const source = 'meegoUrl' in input && input.meegoUrl ? await prepareMeego(actor, input.teamId!, input.meegoUrl, input.manual) : undefined;
  const result = await withWeaconTransaction<Result>(async tx => {
    await tx.execute(`INSERT INTO weacon_workspace_create_requests (actor_sso_id, request_id, input_hash)
      VALUES (?, ?, ?) ON DUPLICATE KEY UPDATE request_id = request_id`, [...key, hash]);
    const row = await tx.queryOne<Receipt>(receiptSql + ' FOR UPDATE', key);
    if (!row) throw new Error('workspace receipt missing');
    if (row.task_id || row.requirement_id || row.input_hash !== hash) return replay(row, hash);
    if (source?.manual) await requireManualMeegoWriter(tx);
    await verifySource?.(tx);
    const created = await resolveRequirement(tx, input, ids, source);
    if (task) {
      const access = devboxUsePredicate(ids);
      if (!await tx.queryOne(`SELECT a.agent_id FROM weacon_agents a WHERE a.agent_id = ? AND ${access.sql} FOR UPDATE`,
        [task.devboxId, ...access.params])) throw new DevboxAccessError();
      created.taskId = randomUUID();
      created.actionId = randomUUID();
      await createTask({ taskId: created.taskId, ownerSsoId: actor.ssoId, agentId: task.devboxId,
        name: task.name, description: task.description, repos: task.repos, featureId: task.featureId,
        requirementId: created.requirementId, taskCreateActionId: created.actionId }, tx);
    }
    await tx.execute(`UPDATE weacon_workspace_create_requests SET requirement_id = ?, task_id = ?, action_id = ?
      WHERE actor_sso_id = ? AND request_id = ?`, [created.requirementId ?? null, created.taskId ?? null, created.actionId ?? null, ...key]);
    return created;
  });
  if (!task || result.replayed) return result;
  const dispatch = await dispatchWorktreeCreation({
    taskId: result.taskId!, agentId: task.devboxId, actionId: result.actionId!, actorSsoId: actor.ssoId,
    analyticsId: result.actionId!, teamId: task.teamId, requirementId: result.requirementId,
    featureId: task.featureId, repos: task.repos, managedConfigs,
  });
  if (dispatch.ok) return { ...result, status: 'accepted' };
  const unknown = dispatch.status === 504;
  return { ...result, ok: false, status: unknown ? 'unknown' : 'failed',
    error: unknown ? '派发超时，请用原请求查询，不要重复建任务' : '工作区创建被拒绝，请查看原 Task 的执行记录' };
}

export async function operateWorkspace(actor: SessionIdentity, sourceId: string, body: Record<string, unknown>,
  verifySource?: VerifySource) {
  const input = parseWorkspaceInput(sourceId, body);
  const { teamId } = input;
  await Promise.all([ensureWorkspaceCreateSchema(), ensureMeegoLinkSourceSchema()]);
  if (input.operation === 'requirement-list') {
    await requireActiveTeamMember(input.teamId, teamActorIds(actor));
    const associationFields = await requirementAssociationFields(input.teamId);
    const requirements = await queryWeaconRows<{ id: number; name: string; meegoUrl: string | null; meegoSource: string | null }>(
      `SELECT r.id, r.name, ml.url AS meegoUrl, ml.source_kind AS meegoSource FROM weacon_requirements r
       LEFT JOIN weacon_requirement_meego_links ml ON ml.requirement_id = r.id AND ml.team_id = r.team_id
       WHERE r.team_id = ? AND r.deleted_at IS NULL ORDER BY r.id DESC`, [teamId]);
    return { ok: true, teamId, requirements, associationFields };
  }
  const result = await createWorkspace(actor, input, verifySource);
  const { requirementId, taskId } = result;
  const base = { ok: true, teamId, ...result, ...(requirementId && { requirementUrl: `/requirements?requirement=${requirementId}&view=work` }) };
  if (!taskId) {
    const row = await queryOneWeaconRow<{ name: string; meegoUrl: string | null; meegoSource: string | null }>(
      `SELECT r.name, ml.url AS meegoUrl, ml.source_kind AS meegoSource FROM weacon_requirements r
         LEFT JOIN weacon_requirement_meego_links ml ON ml.requirement_id = r.id AND ml.team_id = r.team_id
        WHERE r.id = ? AND r.team_id = ? AND r.deleted_at IS NULL`, [requirementId, teamId]);
    if (!row) throw teamErrors.notFound();
    return { ...base, requirement: { id: requirementId, ...row } };
  }
  const taskUrl = `/tasks?task=${taskId}`;
  if (!result.replayed) return { ...base, taskUrl };
  const task = await queryOneWeaconRow<{
    status: string; worktree_status: string; setup_status: string; requirement_id: number | null; dispatch_status: string | null;
  }>(
    `SELECT t.status, t.worktree_status, t.setup_status, t.requirement_id, d.status AS dispatch_status
       FROM weacon_tasks t LEFT JOIN weacon_action_dispatches d ON d.action_id = t.task_create_action_id
      WHERE t.task_id = ? AND t.owner_sso_id = ?`, [taskId, actor.ssoId]);
  if (!task || Number(task.requirement_id) !== Number(requirementId ?? 0)) {
    throw new TeamError('原 Task 已删除或需求已变化，未重新创建', 409, 'TASK_CHANGED');
  }
  const current = { ...base, taskUrl, worktreeStatus: task.worktree_status, setupStatus: task.setup_status };
  if (task.status === 'creating' && task.worktree_status === 'creating') {
    const accepted = ['accepted', 'running', 'done'].includes(task.dispatch_status ?? '');
    return { ...current, ok: accepted, status: accepted ? 'accepted' : 'unknown',
      ...(!accepted && { error: '尚未确认开发机接收，请核对原 Task 和执行记录' }) };
  }
  const ok = ['ready', 'preparing'].includes(task.status) && task.worktree_status === 'ready' && task.setup_status !== 'failed';
  return { ...current, ok, status: task.status };
}
