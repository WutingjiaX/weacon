import 'server-only';
import { randomUUID } from 'node:crypto';
import { listDispatchDevboxes, requireAgentTaskDispatchSchema, dispatchDevboxId, requireBoundDispatchTask } from '../agent-configs/dispatch-settings';
import { dispatchReceiptGrant, teamDispatchAccess } from '../agent-configs/devbox-grants';
import { UserAgentConfigError } from '../agent-configs/files';
import { dispatchAction } from '../agents/registry';
import { canUseDevbox, DevboxAccessError, devboxUsePredicate } from '../agents/access';
import type { SessionIdentity } from '../auth';
import { getUserBySsoId } from '../auth/users';
import { executeWeacon, queryWeaconRows, queryOneWeaconRow, withWeaconTransaction, type WeaconTransaction } from '../rds';
import { agentBoundWorkspaceSchemaAvailable, agentDevboxGrantsSchemaAvailable, agentTaskDispatchSchemaAvailable, chatCreationLinksSchemaAvailable, ensureChatMessageQueueSchema } from '../rds/schema';
import { resolveRepositoryTemplateRepos } from '../repository-templates';
import { materializeTeamRepositoryConfigs } from '../team-repositories';
import { teamActorIds } from '../teams/http';
import { TeamError } from '../teams/errors';
import type { OrchestratorAgentGrant } from '../team-digital-employees/orchestrator-agent-access';
import { hashAgentChatInput, insertDirectAgentChat, requireAgentChatSchema, resolveAgentChatTargetMetadata, type AgentChatTarget } from './agent-chats';
import { matchDispatchRepositories, orderedDispatchDevboxes } from './agent-task-dispatch-policy.mjs';
import { drainChatMessageQueue, enqueueChatMessageInTransaction, retryChatMessage } from './chat-message-queue';
import { parseAgentChatRef } from './chat-cli-creation';
import { executeChatCliOperation } from './chat-cli-operations';
import { orchestratorQueueReady } from './orchestrator-queue-compat.mjs';
import type { ChatProvider } from './providers';
import { createTask, rejectTaskCreateRetry, updateTaskSetupLifecycle, type TaskRow, type TaskChatRow, type TaskRepoSpec } from './registry';
import { blockingSetupFailure } from './setup-readiness';
import { sameBoundWorkspace } from '../agent-configs/types';
import { insertChatCreationLink, isChatTreeDeletionActive } from './chat-creation-links';
import type { QueuedChatPayload } from './chat-message-queue';

const operation = 'agent-task-dispatch';
const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
const maxPromptBytes = 1024 * 1024;
const maxParts = 100;
type Command = 'start' | 'append' | 'receipt' | 'retry' | 'continue' | 'list';
type Status = 'selecting' | 'creating' | 'initializing' | 'waiting_input' | 'queued' | 'failed';
type DispatchInput = { agentId: string; command: Command; requestId: string; target?: AgentChatTarget; text?: string; partId?: string };
type Part = { id: string; text: string };
export type WebAgentDispatchSource = {
  chatId: string; messageId: string; ownerSsoId: string; prompt: string; name: string; provider: ChatProvider; createdAt: string;
  sharedContinue: boolean; resourceIds: string[]; mentions: QueuedChatPayload['mentions']; plan: boolean; fullAccess: boolean; hasFiles: boolean;
};
type TaskPayload = { taskId: string; templateId: number; teamId: number; provider: ChatProvider; repos: TaskRepoSpec[]; recovery?: true; retry?: true;
  managedConfigs: Awaited<ReturnType<typeof materializeTeamRepositoryConfigs>> };
type DispatchRow = {
  id: string; actor_sso_id: string; request_id: string; input_hash: string; source_agent_id: string; agent_config_id: number;
  target_json: AgentChatTarget | string; parts_json: Part[] | string | null; part_hashes: Record<string, string> | string;
  status: Status; devbox_id: string | null; task_id: string | null; task_action_id: string | null; task_payload: TaskPayload | string | null;
  bound_task_id?: string | null;
  orchestrator_agent_grant?: OrchestratorAgentGrant | string | null;
  source_chat_id?: string | null; source_message_id?: string | null; web_input?: WebAgentDispatchSource | string | null;
  chat_id: string | null; first_message_id: string | null; error: string | null; lease_id: string | null;
};

export function validateAgentTaskDispatchInput(value: Record<string, unknown>): DispatchInput {
  const { agentId, command, requestId, target, text, partId } = value;
  if (value.operation === operation && command === 'list' && typeof agentId === 'string' && dispatchDevboxId.test(agentId)
    && Object.keys(value).length === 3) return { agentId, command, requestId: '' };
  const fields = command === 'start' ? ['target', 'text'] : command === 'append' || command === 'continue' ? ['text', 'partId'] : [];
  if (value.operation !== operation || typeof agentId !== 'string' || !dispatchDevboxId.test(agentId)
    || typeof requestId !== 'string' || !uuid.test(requestId) || typeof command !== 'string'
    || !['start', 'append', 'receipt', 'retry', 'continue'].includes(command)
    || Object.keys(value).some((key) => !['operation', 'agentId', 'command', 'requestId', ...fields].includes(key))) {
    throw new UserAgentConfigError('无效的 Agent 派发请求');
  }
  if (text !== undefined && (typeof text !== 'string' || Buffer.byteLength(text) > maxPromptBytes)) {
    throw new UserAgentConfigError('用户输入最多 1 MiB');
  }
  if ((command === 'append' || command === 'continue') && (typeof text !== 'string' || !text.trim()
    || typeof partId !== 'string' || !uuid.test(partId) || partId.toLowerCase() === requestId.toLowerCase())) {
    throw new UserAgentConfigError('请输入正文并提供唯一的消息 ID');
  }
  return { agentId, command: command as Command, requestId: requestId.toLowerCase(),
    ...(command === 'start' ? { target: parseAgentChatRef(target) } : {}), text: text as string | undefined,
    partId: typeof partId === 'string' ? partId.toLowerCase() : undefined };
}

const json = <T>(value: T | string): T => typeof value === 'string' ? JSON.parse(value) as T : value;
const fail = (message: string, status = 409) => new UserAgentConfigError(message, status, 'AGENT_TASK_DISPATCH');

export async function resolveDispatchConfig(actor: SessionIdentity, target: AgentChatTarget, tx?: WeaconTransaction) {
  const config = await resolveAgentChatTargetMetadata(actor, target, false, tx, true);
  if (config.scope === 'personal' && config.readonly) throw fail('请使用你拥有的个人 Agent 或独立副本', 403);
  return config;
}

type DispatchConfig = Awaited<ReturnType<typeof resolveDispatchConfig>>;

export function newWorkspaceConfig(config: DispatchConfig) {
  if (config.boundWorkspace) throw fail('Agent 工作区配置已变更，请重新派发');
  if (!config.repositoryTemplate || !config.devboxIds?.length) throw fail('请先在 Agent 管理中配置 Repo 模板和 DevBox 列表');
  return { ...config, repositoryTemplate: config.repositoryTemplate, devboxIds: config.devboxIds };
}

async function startDispatch(input: DispatchInput, actor: SessionIdentity) {
  const text = input.text ?? '';
  const hash = hashAgentChatInput([input.target, text]);
  const prior = await findDispatch(actor.ssoId, input.requestId);
  if (prior) {
    if (prior.input_hash !== hash) throw fail('requestId 已用于其他派发内容');
    return prior;
  }
  if (!orchestratorQueueReady()) throw fail('Platform 队列升级期间暂缓受理，请稍后再试', 503);
  await requireAgentChatSchema();
  const config = await resolveDispatchConfig(actor, input.target!);
  const result = await reserveAgentTaskDispatch(input, actor, config, hash);
  if (result.created) wakeAgentTaskDispatch(result.row.id);
  return result.row;
}

export async function reserveAgentTaskDispatch(input: Pick<DispatchInput, 'agentId' | 'requestId' | 'target' | 'text'>,
  actor: SessionIdentity, config: DispatchConfig, hash: string, tx?: WeaconTransaction, source?: WebAgentDispatchSource, orchestratorGrant?: OrchestratorAgentGrant) {
  const text = input.text ?? '';
  const workspace = orchestratorGrant?.workspace ?? config.boundWorkspace;
  if (!workspace) newWorkspaceConfig(config);
  const part: Part = { id: input.requestId, text };
  // The approval UUID is stable even after the instruction is cleared. The
  // dispatch account may differ from the DevBox owner who signed the approval.
  const id = orchestratorGrant ? input.requestId : randomUUID();
  const write = tx ? tx.execute.bind(tx) : executeWeacon;
  const inserted = await write(`INSERT INTO weacon_agent_task_dispatches
    (id, actor_sso_id, request_id, input_hash, source_agent_id, agent_config_id, target_json, parts_json, part_hashes, status
      ${workspace ? ', devbox_id, bound_task_id' : ''}${source ? ', source_chat_id, source_message_id, web_input' : ''}${orchestratorGrant ? ', orchestrator_agent_grant' : ''})
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?${workspace ? ', ?, ?' : ''}${source ? ', ?, ?, ?' : ''}${orchestratorGrant ? ', ?' : ''}) ON DUPLICATE KEY UPDATE id = id`,
  [id, actor.ssoId, input.requestId, hash, input.agentId, config.globalId, JSON.stringify(input.target),
    JSON.stringify(text.trim() ? [part] : []), JSON.stringify({}), workspace ? 'initializing' : 'selecting',
    ...(workspace ? [workspace.devboxId, workspace.taskId] : []),
    ...(source ? [source.chatId, source.messageId, JSON.stringify(source)] : []),
    ...(orchestratorGrant ? [JSON.stringify(orchestratorGrant)] : [])]);
  const row = await findDispatch(actor.ssoId, input.requestId, tx);
  if (!row || row.input_hash !== hash) throw fail('requestId 已用于其他派发内容');
  return { row, created: row.id === id && inserted.affectedRows === 1 };
}

function findDispatch(actorId: string, requestId: string, tx?: WeaconTransaction) {
  const query = tx ? tx.queryOne.bind(tx) : queryOneWeaconRow;
  return query<DispatchRow>(`SELECT * FROM weacon_agent_task_dispatches WHERE actor_sso_id = ? AND request_id = ?${tx ? ' FOR UPDATE' : ''}`,
    [actorId, requestId]);
}

async function appendDispatchInput(input: DispatchInput, actor: SessionIdentity) {
  const row = await withWeaconTransaction(async (tx) => {
    const current = await findDispatch(actor.ssoId, input.requestId, tx);
    if (!current) throw fail('派发请求不存在', 404);
    if (current.orchestrator_agent_grant) throw fail('数字员工派单沿用已审批的任务输入', 403);
    const hashes = json<Record<string, string>>(current.part_hashes);
    const partId = input.partId!;
    const hash = hashAgentChatInput(input.text);
    if (hashes[partId]) {
      if (hashes[partId] !== hash) throw fail('消息 ID 已用于其他输入');
      return current;
    }
    if (current.first_message_id || !current.parts_json) {
      throw new UserAgentConfigError('首轮输入已提交，请在该 Chat 中续聊', 409, 'FIRST_INPUT_CLOSED');
    }
    const parts = json<Part[]>(current.parts_json).concat({ id: partId, text: input.text! });
    if (parts.length > maxParts || Buffer.byteLength(parts.map(({ text }) => text).join('\n\n')) > maxPromptBytes) {
      throw fail('首轮输入已达到 100 段或 1 MiB 上限', 400);
    }
    hashes[partId] = hash;
    await tx.execute('UPDATE weacon_agent_task_dispatches SET parts_json = ?, part_hashes = ?, next_attempt_at = CURRENT_TIMESTAMP(3) WHERE id = ?',
      [JSON.stringify(parts), JSON.stringify(hashes), current.id]);
    return current;
  });
  wakeAgentTaskDispatch(row.id);
  return row;
}

async function dispatchView(row: DispatchRow, actor: SessionIdentity) {
  const agentOnly = row.devbox_id && !await canUseDevbox(row.devbox_id, actor);
  if (agentOnly) {
    if (!await agentDevboxGrantsSchemaAvailable()) throw new DevboxAccessError();
    const grant = dispatchReceiptGrant(teamActorIds(actor));
    const permitted = await queryOneWeaconRow(`SELECT 1 FROM weacon_agent_task_dispatches d
      WHERE d.id = ? AND d.actor_sso_id = ? AND ${grant.sql}`, [row.id, actor.ssoId, ...grant.params]);
    if (!permitted) throw new DevboxAccessError();
  }
  const taskId = row.bound_task_id ?? row.task_id;
  const [task, chat, queue] = await Promise.all([
    row.bound_task_id ? queryOneWeaconRow<TaskRow>('SELECT * FROM weacon_tasks WHERE task_id = ? AND agent_id = ?', [row.bound_task_id, row.devbox_id])
      : row.task_id ? queryOneWeaconRow<TaskRow>('SELECT * FROM weacon_tasks WHERE task_id = ? AND owner_sso_id = ?', [row.task_id, actor.ssoId]) : null,
    row.chat_id ? queryOneWeaconRow<{ session_id: string | null }>('SELECT session_id FROM weacon_task_chats WHERE chat_id = ? AND owner_sso_id = ?', [row.chat_id, actor.ssoId]) : null,
    row.first_message_id ? queryOneWeaconRow<{ status: string; last_error: string | null; completed_at: string | null }>(
      'SELECT status, last_error, completed_at FROM weacon_chat_message_queue WHERE chat_id = ? AND message_id = ?', [row.chat_id, row.first_message_id]) : null,
  ]);
  const taskError = task && (task.worktree_status === 'failed' || task.setup_status === 'failed') ? task.setup_error || row.error || '任务初始化失败' : null;
  const reconciling = row.status === 'initializing' && task?.status === 'creating' && Boolean(row.error);
  const status = taskError ? 'failed' : reconciling ? 'reconciling' : queue?.status ?? row.status;
  return { ok: true, requestId: row.request_id, status, error: taskError ?? queue?.last_error ?? (reconciling || row.status === 'failed' ? row.error : null),
    workspaceMode: row.bound_task_id ? 'bound' : 'new',
    taskId: task?.task_id, chatId: chat ? row.chat_id : undefined, canAppend: !row.first_message_id && Boolean(row.parts_json)
    && (!taskId || Boolean(task && !task.archived_at)), canContinue: !agentOnly && Boolean(chat?.session_id && queue
      && (queue.status === 'running' || queue.status === 'succeeded' || queue.status === 'failed' && queue.completed_at)),
    canRetry: row.status === 'failed' && !row.task_id || Boolean(row.task_id) && task?.status === 'failed' && task.worktree_status === 'failed' && !task.archived_at
      || queue?.status === 'failed' && !queue.completed_at };
}

async function listDispatches(actor: SessionIdentity) {
  const ids = teamActorIds(actor);
  const access = devboxUsePredicate(ids);
  const grant = await agentDevboxGrantsSchemaAvailable() ? dispatchReceiptGrant(ids) : { sql: 'FALSE', params: [] };
  const taskTarget = await agentBoundWorkspaceSchemaAvailable() ? 'COALESCE(d.task_id, d.bound_task_id)' : 'd.task_id';
  const items = await queryWeaconRows<{ requestId: string; name: string | null; status: string }>(
    `SELECT d.request_id AS requestId, config.name, COALESCE(q.status, CASE
      WHEN t.status IN ('failed','setup_failed') THEN 'failed'
      WHEN d.status = 'initializing' AND t.status = 'creating' AND d.error IS NOT NULL THEN 'reconciling'
      ELSE d.status END) AS status
      FROM weacon_agent_task_dispatches d
      LEFT JOIN weacon_agent_configs config ON config.id = d.agent_config_id
      LEFT JOIN weacon_tasks t ON t.task_id = ${taskTarget}
      LEFT JOIN weacon_chat_message_queue q ON q.message_id = d.first_message_id
      WHERE d.actor_sso_id = ? AND (${taskTarget} IS NULL OR (t.task_id IS NOT NULL AND t.archived_at IS NULL))
        AND (d.devbox_id IS NULL OR EXISTS (SELECT 1 FROM weacon_agents a WHERE a.agent_id = d.devbox_id AND ${access.sql}) OR ${grant.sql})
      ORDER BY (d.first_message_id IS NULL AND d.status <> 'failed') DESC, d.next_attempt_at DESC, d.id LIMIT 30`,
    [actor.ssoId, ...access.params, ...grant.params],
  );
  return { statusCode: 200, body: { ok: true, items } };
}

export async function executeAgentTaskDispatch(input: DispatchInput, actor: SessionIdentity) {
  await requireAgentTaskDispatchSchema();
  if (input.command === 'list') return listDispatches(actor);
  if (input.command === 'start') return { statusCode: 202, body: await dispatchView(await startDispatch(input, actor), actor) };
  if (input.command === 'append') return { statusCode: 202, body: await dispatchView(await appendDispatchInput(input, actor), actor) };
  const row = await findDispatch(actor.ssoId, input.requestId);
  if (!row) throw fail('派发请求不存在', 404);
  if (row.orchestrator_agent_grant && input.command === 'retry') throw fail('请从原 Orchestrator 入口提交新派单', 403);
  if (input.command === 'retry') {
    if (!orchestratorQueueReady()) throw fail('Platform 队列升级期间暂缓受理，请稍后再试', 503);
    if (row.chat_id && row.first_message_id) {
      const view = await dispatchView(row, actor);
      if (view.canRetry) {
        await validateAgentTaskFirstTurn(row.id, row.chat_id, row.first_message_id);
        await retryChatMessage(actor.ssoId, row.chat_id, row.first_message_id);
      }
      return { statusCode: 202, body: await dispatchView(row, actor) };
    }
    if (row.status === 'selecting') return { statusCode: 202, body: await dispatchView(row, actor) };
    if (row.task_id && row.task_payload && json<TaskPayload>(row.task_payload).recovery) {
      await retryDispatchTask(row, actor);
      wakeAgentTaskDispatch(row.id);
      return { statusCode: 202, body: await dispatchView((await findDispatch(actor.ssoId, input.requestId))!, actor) };
    }
    const next = row.bound_task_id ? 'initializing' : 'selecting';
    const updated = await executeWeacon(`UPDATE weacon_agent_task_dispatches SET status = ?, error = NULL,
      next_attempt_at = CURRENT_TIMESTAMP(3) WHERE id = ? AND status = 'failed' AND task_id IS NULL`, [next, row.id]);
    if (!updated.affectedRows) throw fail('请选择原 Task 的创建或初始化重试入口');
    wakeAgentTaskDispatch(row.id);
    return { statusCode: 202, body: await dispatchView({ ...row, status: next, error: null }, actor) };
  }
  const view = await dispatchView(row, actor);
  if (input.command !== 'continue') return { statusCode: 200, body: view };
  if (!view.canContinue || !view.chatId) throw fail('首次输入还在准备中');
  const result = await executeChatCliOperation({ operation: 'send', agentId: input.agentId,
    chatId: view.chatId, requestId: input.partId, text: input.text }, actor);
  return { ...result, body: { ...result.body, dispatchRequestId: row.request_id, taskId: view.taskId } };
}

async function validateDispatchGrant(row: DispatchRow, tx?: WeaconTransaction) {
  if (!row.orchestrator_agent_grant) return;
  const grant = json(row.orchestrator_agent_grant);
  if (grant.ownerSsoId !== row.actor_sso_id || grant.configId !== Number(row.agent_config_id)
    || !grant.approvalDevice || (row.devbox_id && grant.approvalDevice.devboxId !== row.devbox_id)
    || (grant.device && grant.device.devboxId !== grant.approvalDevice.devboxId)
    || (grant.workspace && (row.task_id || row.bound_task_id !== grant.workspace.taskId || row.devbox_id !== grant.workspace.devboxId))) {
    throw fail('数字员工派单授权已失效', 403);
  }
  const { validateOrchestratorAgentGrant } = await import('../team-digital-employees/orchestrator-agent-access');
  const { OrchestratorAccessError } = await import('../team-digital-employees/orchestrator-access');
  try {
    await validateOrchestratorAgentGrant(grant, tx);
    const taskId = row.bound_task_id ?? row.task_id;
    if (taskId) {
      const read = tx ? tx.queryOne.bind(tx) : queryOneWeaconRow;
      const current = await read<{ agent_id: string; requirement_id: number | null }>(
        `SELECT agent_id, requirement_id FROM weacon_tasks WHERE task_id = ?${tx ? ' FOR UPDATE' : ''}`, [taskId]);
      if (!current || current.agent_id !== grant.approvalDevice.devboxId) throw fail('派单 Task 的执行机器已变化', 409);
      if (grant.requirementId && Number(current.requirement_id) !== grant.requirementId) throw fail('派单 Task 的需求关联已变化', 409);
    }
  } catch (error) {
    if (error instanceof OrchestratorAccessError && error.status < 500) throw fail(error.message, error.status);
    throw error;
  }
}

export async function readOrchestratorAgentDispatch(approver: string, approvalId: string, inputHash: string) {
  // Previous releases generated a separate dispatch ID, and always used the
  // approver as the actor. Keep that indexed lookup for historical receipts.
  const row = await queryOneWeaconRow<DispatchRow>(
    'SELECT * FROM weacon_agent_task_dispatches WHERE id = ? AND request_id = ?', [approvalId, approvalId])
    ?? await findDispatch(approver, approvalId);
  if (!row?.orchestrator_agent_grant || row.input_hash !== inputHash) return null;
  const grant = json(row.orchestrator_agent_grant);
  if (grant.ownerSsoId !== row.actor_sso_id || (grant.approvalDevice?.ownerSsoId ?? grant.ownerSsoId) !== approver) return null;
  const taskId = row.bound_task_id ?? row.task_id;
  const [task, queue] = await Promise.all([
    taskId ? queryOneWeaconRow<Pick<TaskRow, 'worktree_status' | 'setup_status' | 'archived_at' | 'status'>>(
      'SELECT worktree_status, setup_status, archived_at, status FROM weacon_tasks WHERE task_id = ?', [taskId]) : null,
    row.first_message_id ? queryOneWeaconRow<{ status: string; dispatched_at: string | null; completed_at: string | null }>(
      'SELECT status, dispatched_at, completed_at FROM weacon_chat_message_queue WHERE chat_id = ? AND message_id = ?',
      [row.chat_id, row.first_message_id]) : null,
  ]);
  const workspaceUnavailable = Boolean(taskId && (!task || task.archived_at || ['deleting', 'delete_failed'].includes(task.status)));
  const failed = row.status === 'failed' || workspaceUnavailable
    || task?.worktree_status === 'failed' || task?.setup_status === 'failed' || queue?.status === 'failed';
  // The approval's input_json is cleared on delivery. Keep the dispatch grant internal for receipt authorization.
  return { status: failed ? 'failed' : queue?.status ?? row.status, taskId, chatId: row.chat_id, devboxId: row.devbox_id,
    // The CLI keeps its existing combined status. Approval history needs the original queue outcome independently.
    queue, workspaceUnavailable, grant };
}

// Read-only selection is shared by the approval preview and the worker. Never
// materialize repository settings or reserve a Task until the owner approves.
export async function chooseNewDispatchWorkspace(actor: SessionIdentity, target: AgentChatTarget,
  config: ReturnType<typeof newWorkspaceConfig>, grant?: OrchestratorAgentGrant) {
  const template = config.repositoryTemplate;
  const resolved = await resolveRepositoryTemplateRepos(template.teamId, template.id, teamActorIds(actor));
  if (!resolved.repos.length) throw fail('Repo 模板尚未配置仓库');
  // A team Agent may probe its privately granted pool without publishing it
  // in the Orchestrator directory. An approval still pins the exact machine.
  const allowPrivatePool = !grant?.approvalDevice || grant.approvalDevice.agentOnly;
  const privateBoxes = target.scope === 'team' && allowPrivatePool
    ? config.agentOnlyDevboxes?.filter(box => !box.taskId) ?? [] : [];
  const accessible = await listDispatchDevboxes(actor, { type: target.scope, teamId: target.teamId }, privateBoxes.map(box => box.id));
  const ownOrShared = [
    ...accessible,
    ...privateBoxes.filter(box => !accessible.some(device => device.agent_id === box.id))
      .map(box => ({ agent_id: box.id, status: box.status, access_role: 'agent', name: null, hostname: null })),
  ];
  if (grant?.requirementId && template.teamId !== grant.source.teamId) throw fail('仓库模板与需求团队不匹配', 409);
  const selected = grant?.approvalDevice ?? grant?.device;
  const candidates = orderedDispatchDevboxes(config.devboxIds, ownOrShared)
    .filter((agent) => agent.status === 'online' && (!selected || agent.agent_id === selected.devboxId));
  if (!candidates.length) throw fail('配置列表中没有在线且仍有权使用的 DevBox');
  const failures: string[] = [];
  for (const agent of candidates) {
    const opts = { persist: false, affectsCircuitBreaker: false, timeoutMs: 5_000 };
    const [capabilityResult, repositoriesResult] = await Promise.allSettled([
      dispatchAction(agent.agent_id, { type: 'aiagent-capabilities' }, opts),
      dispatchAction(agent.agent_id, { type: 'repo-list' }, opts),
    ]);
    const capability = capabilityResult.status === 'fulfilled' ? capabilityResult.value : null;
    const repositories = repositoriesResult.status === 'fulfilled' ? repositoriesResult.value : null;
    const cap = (capability?.body as { result?: { agentChat?: number; agentAssets?: number; taskCreateReconcile?: number; providers?: Record<string, { available?: boolean }> } } | null)?.result;
    const details = (repositories?.body as { result?: { repoDetails?: Array<{ name: string; status: string; remoteUrl: string | null }> } } | null)?.result?.repoDetails;
    const label = agent.name || agent.hostname || agent.agent_id;
    if (capability?.ok && cap?.taskCreateReconcile !== 1) {
      failures.push(`${label} 需要升级 weacon-agent 以支持任务创建恢复`);
      continue;
    }
    if (!capability?.ok || !repositories?.ok || !details || cap?.agentChat !== 1 || cap.agentAssets !== 1
      || cap.providers?.[config.defaultProvider]?.available !== true) {
      failures.push(`${label} 无法确认仓库或运行 ${config.defaultProvider}`);
      continue;
    }
    const matches = matchDispatchRepositories(resolved.repos, details);
    const missing = matches.flatMap((item) => 'missing' in item ? [item.missing] : []);
    if (missing.length) {
      failures.push(`${label} 缺少已登记仓库 ${missing.join('、')}`);
      continue;
    }
    const repos = matches.filter((item) => 'gitPath' in item);
    return { devboxId: agent.agent_id, repos, templateName: resolved.templateName };
  }
  // An Orchestrator cannot use this check to enumerate private hosts or repos.
  throw fail(grant ? '配置中没有满足仓库和运行要求的可用 DevBox' : failures.join('。') || '没有可用的 DevBox');
}

async function selectWorkspace(row: DispatchRow, actor: SessionIdentity) {
  const target = json<AgentChatTarget>(row.target_json);
  const config = newWorkspaceConfig(await resolveDispatchConfig(actor, target));
  if (row.web_input) await requireWebDispatchSource(json(row.web_input));
  if (config.globalId !== Number(row.agent_config_id)) throw fail('Agent 配置已失效');
  const grant = row.orchestrator_agent_grant ? json(row.orchestrator_agent_grant) : undefined;
  const { devboxId, repos, templateName } = await chooseNewDispatchWorkspace(actor, target, config, grant);
  const template = config.repositoryTemplate;
  const managedConfigs = await materializeTeamRepositoryConfigs(template.teamId, teamActorIds(actor), repos);
  const taskId = randomUUID();
  const taskActionId = randomUUID();
  const payload: TaskPayload = { taskId, templateId: template.id, teamId: template.teamId, provider: config.defaultProvider, recovery: true,
    repos: repos.map(({ gitPath: _gitPath, ...repo }) => repo), managedConfigs };
  await withWeaconTransaction(async (tx) => {
    const current = await findDispatch(row.actor_sso_id, row.request_id, tx);
    if (current?.lease_id !== row.lease_id || current?.status !== 'selecting') return;
    if (current.web_input) await requireWebDispatchSource(json(current.web_input), tx);
    await validateDispatchGrant({ ...current, devbox_id: devboxId }, tx);
    const latest = await resolveDispatchConfig(actor, target, tx);
    if (latest.revision !== config.revision) throw fail('Agent 配置已变更，请重新派发');
    await validateWorkspaceAccess({ ...row, devbox_id: devboxId, task_payload: payload }, actor, latest, tx);
    await createTask({ taskId, taskCreateActionId: taskActionId, ownerSsoId: actor.ssoId, agentId: devboxId,
      requirementId: grant?.requirementId,
      name: `${config.name} · ${templateName}`.slice(0, 128), repos: payload.repos }, tx);
    await tx.execute(`UPDATE weacon_agent_task_dispatches SET status = 'creating', devbox_id = ?, task_id = ?,
      task_action_id = ?, task_payload = ? WHERE id = ?`, [devboxId, taskId, taskActionId, JSON.stringify(payload), row.id]);
  });
}

async function validateWorkspaceAccess(row: DispatchRow, actor: SessionIdentity,
  config: Awaited<ReturnType<typeof resolveDispatchConfig>>, tx?: WeaconTransaction) {
  const target = json<AgentChatTarget>(row.target_json);
  if (config.globalId !== Number(row.agent_config_id)) throw fail('Agent 配置已失效');
  const grant = row.orchestrator_agent_grant ? json(row.orchestrator_agent_grant) : undefined;
  // A follow-up in a Task created by this Agent uses the original pool
  // grant. validateDispatchGrant separately verifies provenance and ownership.
  const reuseCreatedTask = Boolean(grant?.workspace && !config.boundWorkspace);
  const grantTaskId = reuseCreatedTask ? '' : row.bound_task_id ?? '';
  const grantedConfigId = (!grant || grant.approvalDevice?.agentOnly) && config.agentOnlyDevboxes?.some(
    box => box.id === row.devbox_id && box.taskId === grantTaskId) ? config.globalId : undefined;
  if (grant?.approvalDevice?.agentOnly && !grantedConfigId) throw fail('目标 DevBox 的 Agent 专属授权已失效', 409);
  if (row.bound_task_id) {
    const workspace = { taskId: row.bound_task_id, devboxId: row.devbox_id! };
    const reuse = grant?.workspace;
    if (reuse && !config.boundWorkspace) {
      if (!sameBoundWorkspace(workspace, reuse) || !config.devboxIds?.includes(workspace.devboxId)) {
        throw fail('原 Task 与本次派单或 Agent 设备配置不符');
      }
    } else if (!sameBoundWorkspace(workspace, config.boundWorkspace)) throw fail('Agent 绑定的工作区已变更，请重新派发');
    return requireBoundDispatchTask(actor, { type: target.scope, teamId: target.teamId }, workspace, tx, grantedConfigId,
      reuseCreatedTask ? 'created' : 'bound');
  }
  const payload = json<TaskPayload>(row.task_payload!);
  const settings = newWorkspaceConfig(config);
  if ((target.scope === 'team' && payload.teamId !== target.teamId) || settings.repositoryTemplate.id !== payload.templateId
    || settings.repositoryTemplate.teamId !== payload.teamId || !settings.devboxIds.includes(row.devbox_id!)) {
    throw fail('绑定的 Repo 模板或 DevBox 已变更');
  }
  const one = tx ? tx.queryOne.bind(tx) : queryOneWeaconRow;
  const ids = teamActorIds(actor);
  const slots = ids.map(() => '?').join(',');
  const scope = target.scope === 'team' ? teamDispatchAccess(target.teamId!, grantedConfigId)
    : { sql: `a.owner_sso_id IN (${slots})`, params: ids };
  const allowed = await one(`SELECT a.agent_id FROM weacon_agents a
    JOIN weacon_requirement_templates template ON template.id = ? AND template.team_id = ?
    JOIN weacon_teams team ON team.id = template.team_id AND team.archived_at IS NULL
    JOIN weacon_team_members member ON member.team_id = team.id AND member.user_id IN (${slots})
    WHERE a.agent_id = ? AND ${target.scope === 'team' ? "member.role IN ('admin', 'member') AND" : ''}
      ${scope.sql} LIMIT 1${tx ? ' FOR UPDATE' : ''}`,
  [payload.templateId, payload.teamId, ...ids, row.devbox_id, ...scope.params]);
  if (!allowed) throw fail('已失去团队模板或 DevBox 使用权限', 403);
}

async function sendTaskCreate(row: DispatchRow, actor: SessionIdentity) {
  const config = await resolveDispatchConfig(actor, json(row.target_json));
  await validateWorkspaceAccess(row, actor, config);
  const web = row.web_input && json(row.web_input);
  if (web || row.orchestrator_agent_grant) {
    const claimed = await withWeaconTransaction(async (tx) => {
      const current = await tx.queryOne<{ id: string }>(`SELECT id FROM weacon_agent_task_dispatches
        WHERE id = ? AND lease_id = ? AND status = 'creating' FOR UPDATE`, [row.id, row.lease_id]);
      if (!current) return false;
      if (web) await requireWebDispatchSource(web, tx);
      await validateDispatchGrant(row, tx);
      // A worker resuming after this commit must reconcile the original action ID.
      await tx.execute("UPDATE weacon_agent_task_dispatches SET status = 'initializing' WHERE id = ?", [current.id]);
      return true;
    });
    if (!claimed) return;
  }
  const payload = json<TaskPayload>(row.task_payload!);
  const { taskId, repos, managedConfigs } = payload;
  const result = await dispatchAction(row.devbox_id!, { type: 'task-create', payload: { taskId, repos, managedConfigs,
    recoverable: payload.recovery === true, retry: payload.retry === true } },
    { actionId: row.task_action_id! });
  const error = (result.body as { error?: string } | null)?.error;
  const uncertain = !result.ok && (result.status === 504 || /outcome is unknown/i.test(error ?? ''));
  if (!result.ok && !uncertain) {
    await executeWeacon(`UPDATE weacon_tasks SET status = 'failed', worktree_status = 'failed', setup_error = ?
      WHERE task_id = ? AND task_create_action_id = ? AND worktree_status = 'creating'`,
    [(error ?? '任务创建派发失败').slice(0, 1000), taskId, row.task_action_id]);
  }
  await executeWeacon("UPDATE weacon_agent_task_dispatches SET status = 'initializing', error = ? WHERE id = ? AND lease_id = ?",
    [uncertain ? '等待 DevBox 可连接后核对原 Task 创建请求' : null, row.id, row.lease_id]);
}

async function retryDispatchTask(row: DispatchRow, actor: SessionIdentity) {
  await withWeaconTransaction(async (tx) => {
    const current = await findDispatch(actor.ssoId, row.request_id, tx);
    if (!current?.task_id || !current.task_payload) throw fail('原 Task 不存在');
    if (current.status === 'creating') return;
    if (current.web_input) await requireWebDispatchSource(json(current.web_input), tx);
    const config = await resolveDispatchConfig(actor, json(current.target_json), tx);
    const task = await tx.queryOne<TaskRow>('SELECT * FROM weacon_tasks WHERE task_id = ? AND owner_sso_id = ? FOR UPDATE', [current.task_id, actor.ssoId]);
    if (!task || task.archived_at || task.status !== 'failed' || task.worktree_status !== 'failed') throw fail('仅 worktree 创建失败的 Task 可以重试');
    await validateWorkspaceAccess(current, actor, config, tx);
    const actionId = randomUUID();
    await tx.execute(`UPDATE weacon_tasks SET status = 'creating', worktree_status = 'creating', setup_status = 'pending',
      setup_error = NULL, task_create_action_id = ? WHERE task_id = ?`, [actionId, task.task_id]);
    await tx.execute(`UPDATE weacon_agent_task_dispatches SET status = 'creating', task_action_id = ?, error = NULL,
      task_payload = ?, next_attempt_at = CURRENT_TIMESTAMP(3) WHERE id = ?`,
    [actionId, JSON.stringify({ ...json<TaskPayload>(current.task_payload), retry: true }), current.id]);
  });
}

type SetupEvent = { stage: string; payload: Record<string, unknown> };
type CreationReceipt = { state: 'running' | 'unreceived' | 'interrupted' | 'terminal'; worktree?: SetupEvent; blocking?: SetupEvent; terminal?: SetupEvent };

async function reconcileTaskWorkspace(row: DispatchRow, actor: SessionIdentity) {
  if (!row.task_id || !row.task_action_id || !row.task_payload || !json<TaskPayload>(row.task_payload).recovery) return;
  const task = await queryOneWeaconRow<TaskRow>('SELECT * FROM weacon_tasks WHERE task_id = ? AND owner_sso_id = ?', [row.task_id, actor.ssoId]);
  if (!task || task.archived_at || task.task_create_action_id !== row.task_action_id || !['creating', 'preparing'].includes(task.status)) return;
  await validateWorkspaceAccess(row, actor, await resolveDispatchConfig(actor, json(row.target_json)));
  const opts = { persist: false, affectsCircuitBreaker: false, timeoutMs: 5_000 };
  const cap = await dispatchAction(row.devbox_id!, { type: 'aiagent-capabilities' }, opts);
  if (!cap.ok || (cap.body as { result?: { taskCreateReconcile?: number } } | null)?.result?.taskCreateReconcile !== 1) return;
  const reply = await dispatchAction(row.devbox_id!, { type: 'task-create', payload: {
    operation: 'reconcile', taskId: row.task_id, originalActionId: row.task_action_id,
  } }, opts);
  const receipt = reply.ok ? (reply.body as { result?: CreationReceipt } | null)?.result : undefined;
  if (!receipt || !['running', 'unreceived', 'interrupted', 'terminal'].includes(receipt.state)) return;
  await withWeaconTransaction(async (tx) => {
    const current = await findDispatch(actor.ssoId, row.request_id, tx);
    if (current?.lease_id !== row.lease_id || current?.task_action_id !== row.task_action_id) return;
    const locked = await tx.queryOne<TaskRow>('SELECT * FROM weacon_tasks WHERE task_id = ? FOR UPDATE', [row.task_id]);
    if (!locked || locked.archived_at || locked.task_create_action_id !== row.task_action_id || !['creating', 'preparing'].includes(locked.status)) return;
    const write = tx.execute.bind(tx);
    if (receipt.worktree?.stage === 'worktree-done' && locked.worktree_status !== 'ready') {
      await updateTaskSetupLifecycle(locked.task_id, 'worktree-done', receipt.worktree.payload, write);
    }
    if (receipt.blocking?.stage === 'setup-blocking-done') {
      await updateTaskSetupLifecycle(locked.task_id, 'setup-blocking-done', receipt.blocking.payload, write);
    }
    if (receipt.terminal && ['done', 'failed', 'cancelled'].includes(receipt.terminal.stage)) {
      await updateTaskSetupLifecycle(locked.task_id, receipt.terminal.stage, receipt.terminal.payload, write);
    } else if (receipt.state === 'unreceived' && locked.worktree_status === 'creating') {
      await updateTaskSetupLifecycle(locked.task_id, 'failed', { error: 'DevBox 未接收原 Task 创建请求，可重试同一 Task' }, write);
    } else if (receipt.state === 'interrupted' && receipt.blocking?.stage !== 'setup-blocking-done') {
      await updateTaskSetupLifecycle(locked.task_id, 'failed', { error: 'DevBox 在初始化结束前中断，请重试原 Task 的创建或 setup' }, write);
    }
  });
}

async function advanceChat(row: DispatchRow, actor: SessionIdentity) {
  let checkedProvider: ChatProvider | undefined;
  if (row.bound_task_id && !row.chat_id) {
    const config = await resolveDispatchConfig(actor, json(row.target_json));
    await validateWorkspaceAccess(row, actor, config);
    const capability = await dispatchAction(row.devbox_id!, { type: 'aiagent-capabilities' }, { persist: false, affectsCircuitBreaker: false, timeoutMs: 5_000 });
    const cap = (capability.body as { result?: { agentChat?: number; agentAssets?: number; providers?: Record<string, { available?: boolean }> } } | null)?.result;
    if (!capability.ok || cap?.agentChat !== 1 || cap.agentAssets !== 1 || cap.providers?.[config.defaultProvider]?.available !== true) {
      throw fail(`绑定的 DevBox 当前无法运行 ${config.defaultProvider} 的 Agent 对话`);
    }
    checkedProvider = config.defaultProvider;
  }
  const result = await withWeaconTransaction(async (tx) => {
    const current = await findDispatch(row.actor_sso_id, row.request_id, tx);
    if (current?.lease_id !== row.lease_id || !(current.bound_task_id || current.task_id) || current.first_message_id) return null;
    await validateDispatchGrant(current, tx);
    const config = await resolveDispatchConfig(actor, json(current.target_json), tx);
    const createdTask = current.task_id ? await tx.queryOne<TaskRow>(
      'SELECT * FROM weacon_tasks WHERE task_id = ? AND owner_sso_id = ? FOR UPDATE', [current.task_id, actor.ssoId],
    ) : null;
    if (current.task_id && (!createdTask || createdTask.archived_at || createdTask.agent_id !== current.devbox_id
      || ['deleting', 'delete_failed'].includes(createdTask.status))) throw fail('Task 已归档、删除或不可用');
    if (createdTask && createdTask.worktree_status !== 'ready') return null;
    const boundTask = await validateWorkspaceAccess(current, actor, config, tx);
    const task = boundTask ?? createdTask;
    if (!task) throw fail('Task 已归档、删除或不可用');
    const chatId = current.chat_id ?? randomUUID();
    const web = current.web_input ? json<WebAgentDispatchSource>(current.web_input) : null;
    const dispatchGrant = current.orchestrator_agent_grant ? json(current.orchestrator_agent_grant) : null;
    let created: { chatId: string; taskId: string; provider: ChatProvider } | undefined;
    if (!current.chat_id) {
      if (boundTask && checkedProvider !== config.defaultProvider) return null;
      const provider = boundTask ? config.defaultProvider : json<TaskPayload>(current.task_payload!).provider;
      if (web) {
        await requireWebDispatchSource(web, tx);
        validateWebDispatchContent(web, provider);
      }
      const sourceChatId = web?.chatId ?? dispatchGrant?.parentChatId ?? dispatchGrant?.source.chatId;
      if (sourceChatId && !await chatCreationLinksSchemaAvailable(tx)) throw fail('调用链暂不可用', 503);
      const requestKey = hashAgentChatInput(['agent-task-dispatch', current.id]);
      await insertDirectAgentChat(tx, { chatId, taskId: task.task_id, actorSsoId: actor.ssoId,
        config: { ...config, defaultProvider: provider },
        requestKey, inputHash: current.input_hash,
        ...(web ? { settings: { ...(web.plan ? { collaborationMode: 'plan' as const } : {}),
          ...(provider === 'claude-code' ? { claudePermissionMode: web.plan ? 'plan' as const : web.fullAccess ? 'fullAccess' as const : 'manual' as const } : {}) } } : {}) });
      // Workspace dispatch links belong to lineage, including when both Chats share a Task.
      if (sourceChatId) await insertChatCreationLink(tx, { sourceChatId, targetChatId: chatId,
        creationKind: 'agent_workspace_mention', sourceMessageId: web?.messageId,
        requestKey: dispatchGrant ? requestKey : undefined });
      if (web) created = { chatId, taskId: task.task_id, provider };
      await tx.execute('UPDATE weacon_agent_task_dispatches SET chat_id = ? WHERE id = ?', [chatId, current.id]);
    }
    if (blockingSetupFailure(task)) return { created };
    const text = current.parts_json ? json<Part[]>(current.parts_json).map((part) => part.text).join('\n\n') : '';
    if (!text.trim()) {
      await tx.execute("UPDATE weacon_agent_task_dispatches SET status = 'waiting_input' WHERE id = ?", [current.id]);
      return { created };
    }
    const chat = await tx.queryOne<TaskChatRow>('SELECT * FROM weacon_task_chats WHERE chat_id = ? AND owner_sso_id = ? FOR UPDATE', [chatId, actor.ssoId]);
    if (!chat || chat.session_id || chat.task_id !== task.task_id) throw fail('预留的 Agent Chat 已被使用或删除');
    const messageId = randomUUID();
    await enqueueChatMessageInTransaction(tx, { ownerSsoId: actor.ssoId, chat, messageId, actionId: `agent-mention-${messageId}`,
      payload: { text, resourceIds: [], mentions: web?.mentions ?? [], submittedBySsoId: dispatchGrant?.source.actorSsoId ?? actor.ssoId,
        messageSource: web ? 'web' : 'cli', agentTaskDispatchId: current.id,
        ...(web ? { fullAccess: web.fullAccess, subagentAllowed: false } : {}),
        ...(dispatchGrant ? { subagentAllowed: false } : {}) } });
    await tx.execute(`UPDATE weacon_agent_task_dispatches SET status = 'queued', first_message_id = ?, parts_json = NULL,
      task_payload = JSON_REMOVE(task_payload, '$.managedConfigs') WHERE id = ?`, [messageId, current.id]);
    return { created, queuedChatId: chatId };
  });
  if (result?.queuedChatId) void drainChatMessageQueue(result.queuedChatId);
  if (result?.created) {
    const { chatId, taskId, provider } = result.created;
    const { recordTaskChatCreation } = await import('./create-task-chat');
    await recordTaskChatCreation(actor.ssoId, chatId, taskId, provider);
  }
}

export async function requireWebDispatchSource(source: Pick<WebAgentDispatchSource, 'chatId' | 'ownerSsoId' | 'sharedContinue'>, tx?: WeaconTransaction) {
  const query = tx ? tx.queryOne.bind(tx) : queryOneWeaconRow;
  const live = await query<TaskChatRow>(`SELECT * FROM weacon_task_chats WHERE chat_id = ?${tx ? ' FOR UPDATE' : ''}`, [source.chatId]);
  if (!live || live.owner_sso_id !== source.ownerSsoId || (source.sharedContinue && !live.allow_shared_continue)
    || isChatTreeDeletionActive(live.settings_json)) throw fail('来源对话已删除或当前无权发起派发', 403);
  return live;
}

export function validateWebDispatchContent(source: Pick<WebAgentDispatchSource, 'fullAccess' | 'mentions' | 'hasFiles'>, provider: ChatProvider) {
  if (provider === 'antigravity' && (!source.fullAccess || source.mentions.some((item) => item.kind === 'chat'))) {
    throw fail('Antigravity 需要全部权限且不支持此 Chat 资料引用');
  }
  if (source.hasFiles && !['codex', 'claude-code', 'traex', 'antigravity'].includes(provider)) {
    throw fail('目标 AI Agent 当前无法接收文件附件');
  }
}

export async function readWebDispatchSource(id: string, chatId: string) {
  const row = await queryOneWeaconRow<Pick<DispatchRow, 'web_input'>>('SELECT web_input FROM weacon_agent_task_dispatches WHERE id = ? AND chat_id = ?', [id, chatId]);
  return row?.web_input ? json<WebAgentDispatchSource>(row.web_input) : null;
}

export async function validateAgentTaskFirstTurn(dispatchId: string, chatId: string, messageId: string) {
  const row = await queryOneWeaconRow<DispatchRow>('SELECT * FROM weacon_agent_task_dispatches WHERE id = ? AND chat_id = ? AND first_message_id = ?', [dispatchId, chatId, messageId]);
  if (!row || row.status !== 'queued') throw fail('Agent 首轮派发已失效');
  await validateDispatchGrant(row);
  const actor = await dispatchActor(row.actor_sso_id);
  await validateWorkspaceAccess(row, actor, await resolveDispatchConfig(actor, json(row.target_json)));
}

export async function isAgentTaskFirstTurnPending(chatId: string): Promise<boolean> {
  if (!await agentTaskDispatchSchemaAvailable()) return false;
  return Boolean(await queryOneWeaconRow(`SELECT 1 FROM weacon_agent_task_dispatches d
    LEFT JOIN weacon_chat_message_queue q ON q.message_id = d.first_message_id
    WHERE d.chat_id = ? AND d.status <> 'failed' AND (d.first_message_id IS NULL
      OR q.status IN ('queued','dispatching','dispatch_unknown') OR (q.status = 'failed' AND q.completed_at IS NULL)) LIMIT 1`, [chatId]));
}

async function dispatchActor(ssoId: string): Promise<SessionIdentity> {
  const user = await getUserBySsoId(ssoId);
  if (!user) throw fail('派发发起人已失效', 403);
  return { ssoId, email: user.email ?? '', username: user.username ?? '' };
}

const workerStatuses = "'selecting','creating','initializing','waiting_input'";

async function failAgentTaskDispatch(id: string, lease: string, error: string) {
  await withWeaconTransaction(async (tx) => {
    const row = await tx.queryOne<DispatchRow>('SELECT * FROM weacon_agent_task_dispatches WHERE id = ? AND lease_id = ? FOR UPDATE', [id, lease]);
    if (!row) return;
    if (row.status === 'creating' && row.task_id && row.task_action_id) {
      // Older workers can leave a creating job after handing off its action.
      const issued = await tx.queryOne('SELECT action_id FROM weacon_action_dispatches WHERE action_id = ?', [row.task_action_id]);
      if (issued) {
        await tx.execute("UPDATE weacon_agent_task_dispatches SET status = 'initializing', error = ? WHERE id = ?", [error, id]);
        return;
      }
      await rejectTaskCreateRetry(row.task_id, row.task_action_id, error, tx.execute.bind(tx));
    }
    await tx.execute("UPDATE weacon_agent_task_dispatches SET status = 'failed', error = ? WHERE id = ?", [error, id]);
  });
}

export async function runAgentTaskDispatch(id: string): Promise<void> {
  if (!orchestratorQueueReady()) return;
  const lease = randomUUID();
  const result = await executeWeacon(`UPDATE weacon_agent_task_dispatches SET lease_id = ?, lease_until = DATE_ADD(CURRENT_TIMESTAMP(3), INTERVAL 3 MINUTE)
    WHERE id = ? AND status IN (${workerStatuses}) AND next_attempt_at <= CURRENT_TIMESTAMP(3)
      AND (lease_until IS NULL OR lease_until < CURRENT_TIMESTAMP(3))`, [lease, id]);
  if (!result.affectedRows) return;
  try {
    const row = await queryOneWeaconRow<DispatchRow>('SELECT * FROM weacon_agent_task_dispatches WHERE id = ? AND lease_id = ?', [id, lease]);
    if (!row) return;
    await validateDispatchGrant(row);
    const actor = await dispatchActor(row.actor_sso_id);
    if (row.status === 'selecting') await selectWorkspace(row, actor);
    else if (row.status === 'creating') await sendTaskCreate(row, actor);
    else {
      await ensureChatMessageQueueSchema();
      if (row.status === 'initializing') await reconcileTaskWorkspace(row, actor);
      await advanceChat(row, actor);
    }
  } catch (error) {
    if (error instanceof UserAgentConfigError || error instanceof TeamError) {
      await failAgentTaskDispatch(id, lease, error.message.slice(0, 1000));
    } else throw error;
  } finally {
    await executeWeacon(`UPDATE weacon_agent_task_dispatches SET lease_id = NULL, lease_until = NULL,
      next_attempt_at = CASE WHEN status = 'creating' THEN CURRENT_TIMESTAMP(3)
        WHEN status = 'initializing' THEN DATE_ADD(CURRENT_TIMESTAMP(3), INTERVAL 20 SECOND)
        ELSE DATE_ADD(CURRENT_TIMESTAMP(3), INTERVAL 3 SECOND) END
      WHERE id = ? AND lease_id = ?`, [id, lease]);
  }
}

export function wakeAgentTaskDispatch(id: string) {
  void runAgentTaskDispatch(id).catch((error: unknown) => console.warn('[weacon-agent-task-dispatch] worker failed', id, error instanceof Error ? error.name : 'unknown'));
}

export async function wakeAgentTaskDispatchForTask(taskId: string) {
  if (!await agentTaskDispatchSchemaAvailable()) return;
  const bindingAvailable = await agentBoundWorkspaceSchemaAvailable();
  const target = bindingAvailable ? '(task_id = ? OR bound_task_id = ?)' : 'task_id = ?';
  const rows = await queryWeaconRows<{ id: string }>(`SELECT id FROM weacon_agent_task_dispatches WHERE ${target} AND status IN (${workerStatuses})`,
    bindingAvailable ? [taskId, taskId] : [taskId]);
  if (!rows.length) return;
  await executeWeacon(`UPDATE weacon_agent_task_dispatches SET next_attempt_at = CURRENT_TIMESTAMP(3) WHERE id IN (${rows.map(() => '?').join(',')})`,
    rows.map(({ id }) => id));
  for (const row of rows) wakeAgentTaskDispatch(row.id);
}

export async function recoverAgentTaskDispatches() {
  if (!orchestratorQueueReady() || !await agentTaskDispatchSchemaAvailable()) return;
  const taskTarget = await agentBoundWorkspaceSchemaAvailable() ? 'COALESCE(d.task_id, d.bound_task_id)' : 'd.task_id';
  const rows = await queryWeaconRows<{ id: string }>(`SELECT d.id FROM weacon_agent_task_dispatches d
    LEFT JOIN weacon_tasks t ON t.task_id = ${taskTarget}
    WHERE d.status IN (${workerStatuses}) AND d.next_attempt_at <= CURRENT_TIMESTAMP(3)
      AND (d.lease_until IS NULL OR d.lease_until < CURRENT_TIMESTAMP(3))
      AND (d.status IN ('selecting','creating') OR t.task_id IS NULL OR t.archived_at IS NOT NULL
        OR (d.status = 'initializing' AND t.status IN ('creating','preparing'))
        OR (t.worktree_status = 'ready' AND (d.chat_id IS NULL OR
          (d.parts_json IS NOT NULL AND JSON_LENGTH(d.parts_json) > 0 AND (t.setup_blocking = 0
            OR t.setup_status IN ('blocking_succeeded','succeeded','warning'))))))
    ORDER BY d.next_attempt_at, d.id LIMIT 12`);
  for (const row of rows) wakeAgentTaskDispatch(row.id);
}
