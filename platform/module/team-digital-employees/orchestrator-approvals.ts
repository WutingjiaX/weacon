import 'server-only';

import { createHash, randomUUID } from 'node:crypto';
import { createTrackedBotLink } from '../analytics/bot-links';
import { requireLarkCallbackConfig } from '../lark/config';
import { buildCardMessageRequest } from '../lark/message-request';
import { buildPlatformLink } from '../user-bot-gateway/card-elements';
import { executeWeacon, queryWeaconRows, queryOneWeaconRow, withWeaconTransaction, type WeaconTransaction } from '../rds';
import { orchestratorApprovalSchemaAvailable, personalApprovalsSchemaAvailable } from '../rds/schema';
import {
  chatOperationInputHash, chatOperationReceipt, chatOperationRequestKey, ChatOperationRequestConflict, getChatOperationRequest,
  isUnstartedApprovedSend,
  type ChatOperationResult,
} from '../tasks/chat-operation-requests';
import {
  OrchestratorAccessError, OrchestratorTargetUnavailable, resolveOrchestratorChat, validateOrchestratorChatGrant,
  type OrchestratorChatGrant, type OrchestratorSource,
} from './orchestrator-access';

import type { AgentDispatchSelection, OrchestratorAgentGrant } from './orchestrator-agent-access';
import { buildAgentApprovalCard, type AgentCardContext } from './orchestrator-agent-card';

import { approvalDisplay, type TaskRequirement } from './approval-display';
import { orcaDisplay, prepareOrcaInput, readOrcaReceipt, validateOrcaApproval, type OrcaApprovalInput } from '../orca/dispatch';
import type { ApprovalDisplay, ApprovalStatus, Decision, Failure } from './approval-types';

type Target = Awaited<ReturnType<typeof resolveOrchestratorChat>>;
interface ChatApprovalInput {
  kind?: 'chat';
  taskRequirement?: TaskRequirement | null;
  grant: OrchestratorChatGrant;
  text: string;
  devboxId: string;
  taskId: string;
  deviceName?: string;
  taskName?: string;
  chatTitle?: string;
  targetLabel: string;
}
export interface AgentApprovalInput {
  kind: 'agent';
  taskRequirement?: TaskRequirement | null;
  grant: OrchestratorAgentGrant;
  text: string;
  targetLabel: string;
  cardContext?: AgentCardContext;
}
export type ApprovalInput = ChatApprovalInput | AgentApprovalInput | OrcaApprovalInput;

export interface DispatchApproval {
  id: string;
  request_id: string;
  actor_sso_id: string;
  team_id: number;
  source_agent_id: string;
  chat_id: string;
  agent_config_id?: number | null;
  target_owner_sso_id: string;
  input_hash: string;
  input_json: string | ApprovalInput | null;
  display_json?: ApprovalDisplay | string | null;
  status: ApprovalStatus;
  decision: Decision | null;
  operator_open_id: string | null;
  message_id: string | null;
  failure_code: Failure | null;
  lease_id: string | null;
  expired: number;
  expires_at_ms: number | string;
  notification_expired: number;
}

const TABLE = 'weacon_orchestrator_dispatch_approvals';
const COLUMNS = `*, UNIX_TIMESTAMP(expires_at) * 1000 AS expires_at_ms,
  expires_at <= CURRENT_TIMESTAMP(3) AS expired,
  created_at <= DATE_SUB(CURRENT_TIMESTAMP(3), INTERVAL 10 MINUTE) AS notification_expired`;

export function readApprovalInput(row: DispatchApproval): ApprovalInput {
  if (!row.input_json) throw new Error('Orchestrator approval input is unavailable');
  return typeof row.input_json === 'string' ? JSON.parse(row.input_json) as ApprovalInput : row.input_json;
}

export function approvedChatSend(grant: OrchestratorChatGrant, requestId: string, text: string) {
  const { source } = grant;
  return {
    agentId: source.agentId, chatId: grant.chatId, operation: 'send' as const, text, requestId,
    ...(source.kind !== 'host' ? { sourceContext: { taskId: source.taskId, chatId: source.chatId, provider: source.provider } } : {}),
  };
}

export async function getApprovedChatOperation(row: DispatchApproval) {
  if (row.agent_config_id != null) return null;
  const operation = await getChatOperationRequest(row.actor_sso_id, row.request_id);
  if (!operation || operation.input_hash !== row.input_hash || operation.chat_id !== row.chat_id
    || Number(operation.orchestrator_team_id) !== Number(row.team_id) || operation.agent_id !== row.source_agent_id
    || operation.operation !== 'send' || isUnstartedApprovedSend(operation)) return null;
  return operation;
}

const plain = (content: string) => ({ tag: 'plain_text', content });
const section = (content: string) => ({ tag: 'div', text: plain(content) });
const decisionText = (decision: Decision) => decision === 'approve' ? '已同意' : '已拒绝';

export function fitsCard(id: string, card: Record<string, unknown>) {
  // The Lark limit applies to the JSON request, which contains a serialized card.
  const request = buildCardMessageRequest('x'.repeat(128), 'open_id', card, id);
  return Buffer.byteLength(JSON.stringify(request.body)) <= 30_000;
}

export function buildOrchestratorApprovalCard(id: string, input: ApprovalInput, decision?: Decision, expiresAtMs?: number) {
  if (input.kind === 'agent') {
    const card = buildAgentApprovalCard(id, input, decision, expiresAtMs);
    if (fitsCard(id, card)) return { card, link: undefined };
    // Preserve the old payload budget for large and already queued approvals. Never cut the actual instruction.
  }
  const link = input.kind === 'agent' || input.kind === 'orca' ? undefined : createTrackedBotLink({
    idempotencyKey: id, cardType: 'orchestrator_approval_requested', buttonKey: 'open_chat',
    taskId: input.taskId, chatId: input.grant.chatId,
  });
  const visibility = input.kind === 'orca' && input.taskRequirement
    ? `\n关联需求 #${input.taskRequirement.id} ${input.taskRequirement.name}\n团队成员可只读查看本次派单指令和匹配回信。`
    : input.taskRequirement
    ? (input.taskRequirement.name !== undefined
      ? `\n关联需求 #${input.taskRequirement.id} ${input.taskRequirement.name}\n团队成员可只读查看该 Task 的对话历史。`
      : '\n该 Task 已关联其他团队的需求，对应团队成员可只读查看对话历史。')
    : '';
  const openChat = link ? [{ ...buildPlatformLink(link.url, '查看对话'), type: 'default' }] : [];
  const card = {
    schema: '2.0',
    config: { wide_screen_mode: true, update_multi: true, enable_forward: false },
    header: { template: 'blue', title: plain(input.kind === 'orca' ? '数字员工 Orca Bot 派单审批' : input.kind === 'agent' ? '数字员工 Agent 派单审批' : '数字员工派单审批') },
    body: { direction: 'vertical', elements: [
      section(`团队 ID ${input.grant.source.teamId}\n${input.kind === 'agent' ? '派单账号' : '发起人'} ${input.grant.source.actorSsoId}\n目标 ${input.targetLabel}${visibility}`),
      ...(input.kind === 'agent' && !decision ? [section(input.grant.workspace || input.cardContext?.boundWorkspace
        ? '同意后在已有 Task 中新建独立对话，使用现有工作区及其未提交改动。'
        : '同意后将在此 Agent 配置的工作区创建对话并执行以下任务。')] : []),
      ...(input.kind === 'orca' && !decision ? [section(input.grant.previous
        ? '同意后将使用你的 Orca Bot 权限在原对话继续执行。'
        : '同意后将使用你的 Orca Bot 权限新建独立对话并执行任务。')] : []),
      section('任务输入'),
      section(input.text),
      ...(decision ? [section(decisionText(decision)), ...openChat] : [section('请在派单提交后 24 小时内审批'), {
        tag: 'column_set',
        flex_mode: 'flow',
        columns: [
          ...openChat,
          ...(['approve', 'reject'] as const).map((value) => ({
            tag: 'button',
            text: plain(value === 'approve' ? '同意' : '拒绝'),
            type: value === 'approve' ? 'primary' : 'danger',
            behaviors: [{ type: 'callback', value: { orchestratorApprovalId: id, decision: value } }],
          })),
        ].map((button) => ({ tag: 'column', width: 'auto', elements: [button] })),
      }]),
    ] },
  };
  return { card, link };
}

function assertCardSize(id: string, input: ApprovalInput) {
  // Account for the actual deadline format, including when a worker sends the card later.
  const { card } = buildOrchestratorApprovalCard(id, input, undefined, Date.now() + 86_400_000);
  if (!fitsCard(id, card)) {
    throw new OrchestratorAccessError('任务输入超出飞书审批卡片容量，请缩短后再提交', 413);
  }
}

export async function readOrchestratorApproval(source: OrchestratorSource, requestId: string, chatId?: unknown) {
  if (!await orchestratorApprovalSchemaAvailable()) return null;
  const row = await queryOneWeaconRow<DispatchApproval>(
    `SELECT ${COLUMNS} FROM ${TABLE} WHERE request_key = ?`,
    [chatOperationRequestKey(source.actorSsoId, requestId)],
  );
  if (row && (row.actor_sso_id !== source.actorSsoId || Number(row.team_id) !== source.teamId
    || row.source_agent_id !== source.agentId || (chatId !== undefined && chatId !== row.chat_id)
    || ((row.agent_config_id != null || orcaDisplay(row)) && row.chat_id !== (source.chatId ?? '')))) {
    throw new OrchestratorAccessError('找不到请求回执', 404);
  }
  return row;
}

function approverFields(grant?: OrchestratorAgentGrant) {
  const device = grant?.approvalDevice;
  return device ? { approverName: device.ownerName, approverMemberId: device.memberId } : {};
}

export function orchestratorApprovalReceipt(row: DispatchApproval): ChatOperationResult {
  const agent = row.agent_config_id != null;
  const input = agent && row.input_json ? readApprovalInput(row) : null;
  const base = { requestId: row.request_id, ...(agent ? { agentConfigId: Number(row.agent_config_id),
    ...approverFields(input?.kind === 'agent' ? input.grant : undefined) } : { chatId: row.chat_id }) };
  if (!row.expired && (row.status === 'notifying' || row.status === 'pending')) {
    return { statusCode: 202, body: { ...base, ok: true, status: 'pending_approval' } };
  }
  if (row.status === 'approved') {
    return { statusCode: 202, body: { ...base, ok: true, status: 'approved_pending_dispatch' } };
  }
  if (row.status === 'rejected') {
    return { statusCode: 409, body: { ...base, ok: false, status: 'rejected', error: '目标 DevBox 所有者已拒绝派单' } };
  }
  if (row.status === 'failed') {
    const errors: Record<Failure, string> = {
      notification_failed: '平台 Bot 未能送达审批卡片',
      dispatch_failed: agent ? '已同意的派单未能提交到目标 Agent' : '已同意的派单未能提交到目标 Chat',
      authorization_changed: agent ? 'Agent 派单授权、目标 DevBox 或机主已变更，请重新提交' : '派单授权或设备所有者身份已变更，请重新提交',
    };
    return { statusCode: 409, body: { ...base, ok: false, status: 'approval_failed',
      error: errors[row.failure_code ?? 'dispatch_failed'] } };
  }
  return { statusCode: 409, body: { ...base, ok: false, status: 'approval_expired', error: '派单审批已过期' } };
}

// Keep an implicit Task link separate from grant.requirementId. The latter also
// authorizes discovery by the dispatching account and participates in idempotency.
async function taskRequirement(input: ApprovalInput, owner: string, tx?: WeaconTransaction): Promise<TaskRequirement | null | undefined> {
  if (input.kind === 'orca') return input.taskRequirement;
  if (input.kind === 'agent' && input.grant.requirementId) return;
  const one = tx ? tx.queryOne.bind(tx) : queryOneWeaconRow;
  let workspace = input.kind === 'agent' ? input.cardContext?.boundWorkspace : input;
  if (input.kind === 'agent' && !input.cardContext) {
    // Legacy approvals only stored a free-form label. Resolve the original
    // binding from the validated config revision, never by parsing that label.
    workspace = await one<{ taskId: string; devboxId: string }>(
      `SELECT JSON_UNQUOTE(JSON_EXTRACT(bound_workspace, '$.taskId')) AS taskId,
              JSON_UNQUOTE(JSON_EXTRACT(bound_workspace, '$.devboxId')) AS devboxId
         FROM weacon_agent_configs WHERE id = ? AND revision = ? AND bound_workspace IS NOT NULL`,
      [input.grant.configId, input.grant.configRevision]) ?? undefined;
  }
  if (!workspace) return;
  const row = await one<{ id: number | null; name: string | null }>(
    `SELECT r.id, CASE WHEN r.team_id = ? AND EXISTS (
       SELECT 1 FROM weacon_users viewer JOIN weacon_team_members member ON member.user_id IN (viewer.sso_id, viewer.email)
       WHERE viewer.sso_id = ? AND member.team_id = r.team_id
     ) THEN r.name END AS name
       FROM weacon_tasks t
       LEFT JOIN weacon_requirements r ON r.id = t.requirement_id AND r.deleted_at IS NULL
      WHERE t.task_id = ? AND t.agent_id = ?${tx ? ' FOR UPDATE' : ''}`,
    [input.grant.source.teamId, owner, workspace.taskId, workspace.devboxId]);
  if (!row) throw new OrchestratorAccessError('目标工作区已变更，请重新提交');
  return row.id == null ? null : { id: Number(row.id), name: row.name ?? undefined };
}

async function reserveOrchestratorApproval(source: OrchestratorSource, requestId: string, hash: string,
  prepare: () => Promise<(tx: WeaconTransaction) => Promise<{ input: ApprovalInput; chatId: string; ownerSsoId: string }>>,
) {
  if (!await orchestratorApprovalSchemaAvailable()) throw new OrchestratorAccessError('派单审批需要数据库迁移 080', 503);
  const key = chatOperationRequestKey(source.actorSsoId, requestId);
  const conflict = () => new ChatOperationRequestConflict('requestId 已用于不同操作、内容或目标，请先查询原请求');
  let row = await readOrchestratorApproval(source, requestId);
  if (!row) {
    if (await getChatOperationRequest(source.actorSsoId, requestId)) throw conflict();
    try { requireLarkCallbackConfig(); }
    catch { throw new OrchestratorAccessError('平台 Bot 审批回调尚未配置', 503); }
    const id = randomUUID();
    const withDisplay = await personalApprovalsSchemaAvailable();
    const resolve = await prepare();
    row = await withWeaconTransaction(async (tx) => {
      const { input, chatId, ownerSsoId } = await resolve(tx);
      const configId = input.kind === 'agent' ? input.grant.configId : undefined;
      input.taskRequirement = await taskRequirement(input, ownerSsoId, tx);
      assertCardSize(id, input);
      await tx.execute(
        `INSERT INTO ${TABLE}
          (id, request_key, request_id, actor_sso_id, team_id, source_agent_id, chat_id, target_owner_sso_id,
           input_hash, input_json${configId === undefined ? '' : ', agent_config_id'}${withDisplay ? ', display_json' : ''}, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?${configId === undefined ? '' : ', ?'}${withDisplay ? ', ?' : ''}, DATE_ADD(CURRENT_TIMESTAMP(3), INTERVAL 24 HOUR))
         ON DUPLICATE KEY UPDATE request_key = request_key`,
        [id, key, requestId, source.actorSsoId, source.teamId, source.agentId, chatId, ownerSsoId, hash, JSON.stringify(input),
          ...(configId === undefined ? [] : [configId]), ...(withDisplay ? [JSON.stringify(approvalDisplay(input))] : [])],
      );
      return tx.queryOne<DispatchApproval>(`SELECT ${COLUMNS} FROM ${TABLE} WHERE request_key = ? FOR UPDATE`, [key]);
    });
  }
  if (!row || row.input_hash !== hash) throw conflict();
  return row;
}

export async function submitOrcaApproval(source: OrchestratorSource, requestId: string, botId: string,
  text: string, requirementId?: number, previousId?: string) {
  if (!await personalApprovalsSchemaAvailable()) throw new OrchestratorAccessError('Orca 审批需要迁移 087', 503);
  const hash = createHash('sha256').update(JSON.stringify(['orca', source.teamId, source.agentId, source.chatId,
    botId, text, requirementId, previousId])).digest('hex');
  const row = await reserveOrchestratorApproval(source, requestId, hash, async () => async tx => {
    const input = await prepareOrcaInput(source, botId, text, requirementId, previousId, tx);
    return { input, chatId: source.chatId ?? '', ownerSsoId: input.grant.owner };
  });
  return readOrcaReceipt(row);
}

export async function submitOrchestratorApproval(target: Target, requestId: string, text: string): Promise<ChatOperationResult> {
  const { grant, device, task, chat } = target;
  const { source } = grant;
  const hash = chatOperationInputHash(approvedChatSend(grant, requestId, text), source.teamId);
  const row = await reserveOrchestratorApproval(source, requestId, hash, async () => async () => ({
    chatId: chat.chat_id, ownerSsoId: device.owner,
    input: { grant, text, devboxId: device.agentId, taskId: task.task_id,
      deviceName: device.name, taskName: task.name, chatTitle: chat.title || undefined,
      targetLabel: `${device.name} / ${task.name} / ${chat.title || chat.chat_id}` },
  }));
  if (row.status === 'sent') {
    const receipt = await getApprovedChatOperation(row);
    if (!receipt) throw new OrchestratorAccessError('派单回执暂不可用，请查询原请求', 503);
    return chatOperationReceipt(receipt);
  }
  return orchestratorApprovalReceipt(row);
}

export async function orchestratorAgentApprovalReceipt(row: DispatchApproval): Promise<ChatOperationResult> {
  if (row.status !== 'sent' && row.status !== 'approved') return orchestratorApprovalReceipt(row);
  const { readOrchestratorAgentDispatch } = await import('../tasks/agent-task-dispatch');
  const dispatch = await readOrchestratorAgentDispatch(row.target_owner_sso_id, row.id, row.input_hash);
  if (!dispatch && row.status === 'approved') return orchestratorApprovalReceipt(row);
  if (!dispatch) throw new OrchestratorAccessError('派单回执暂不可用，请查询原请求', 503);
  const failed = dispatch.status === 'failed';
  const { taskId, chatId, grant } = dispatch;
  const sameOwner = grant.ownerSsoId === row.actor_sso_id;
  const body: Record<string, unknown> = {
    ok: !failed, status: dispatch.status, ...approverFields(grant), requestId: row.request_id, agentConfigId: Number(row.agent_config_id),
    ...(failed ? { error: 'Agent 工作区或对话派发失败，请联系 Agent 负责人查看详情' } : {}),
  };
  const result = { statusCode: failed ? 409 : 200, body };
  if (!taskId || !chatId) return result;
  if (!sameOwner) {
    const { canReadAgentReceiptChat } = await import('./orchestrator-agent-access');
    if (row.decision !== 'approve' || !matchesAgentApproval(row, grant) || !await canReadAgentReceiptChat(grant, taskId, chatId)) {
      body.chatLinkError = { code: 'CHAT_LINK_RESTRICTED', message: '请联系 Agent 负责人核对已审批任务，索取可分享的对话链接。' };
      return result;
    }
  }
  Object.assign(body, { taskId, chatId, chatUrl: `/tasks?task=${taskId}&chat=${chatId}` });
  if (sameOwner && (!grant.approvalDevice?.agentOnly || grant.approvalDevice.ownerSsoId === row.actor_sso_id)) {
    body.devboxId = dispatch.devboxId;
  }
  return result;
}

export async function submitOrchestratorAgentApproval(source: OrchestratorSource, requestId: string, configId: number, text: string,
  selection: AgentDispatchSelection = {}, account?: string, approvalVersion?: string) {
  const { device, parentChatId, requirementId, taskId, fromRequestId } = selection;
  const extra = device || parentChatId ? [device?.devboxId, device?.targetVersion, parentChatId] : [];
  const binding = requirementId === undefined ? [] : [{ requirementId }];
  const reuse = taskId || fromRequestId ? [{ taskId, fromRequestId }] : [];
  const version = approvalVersion ? [{ approvalVersion }] : [];
  const hash = createHash('sha256').update(JSON.stringify(['agent', source.teamId, source.chatId, configId, text,
    ...extra, ...binding, ...reuse, ...version])).digest('hex');
  const row = await reserveOrchestratorApproval(source, requestId, hash, async () => {
    const { planAgentApproval, validateOrchestratorAgentGrant } = await import('./orchestrator-agent-access');
    const plan = await planAgentApproval(source, configId, selection);
    if (approvalVersion && approvalVersion !== plan.preview.approvalVersion) {
      throw new OrchestratorAccessError('目标 DevBox、机主或 Agent 配置已变化，请重新确认派单计划', 409);
    }
    return async (tx) => {
      const { grant, name, target, deviceName, requirementName, approver } = await validateOrchestratorAgentGrant(plan.grant, tx);
      const boundWorkspace = approver.boundTaskId ? { devboxId: approver.devboxId, taskId: approver.boundTaskId } : undefined;
      const workspace = grant.workspace ?? boundWorkspace;
      // The machine owner may differ from the Task owner. Do not disclose a
      // private Task name simply because the recipient owns its DevBox.
      const task = workspace && await tx.queryOne<{ name: string }>(
        'SELECT name FROM weacon_tasks WHERE task_id = ? AND agent_id = ? AND owner_sso_id = ?',
        [workspace.taskId, workspace.devboxId, approver.ownerSsoId]);
      const deviceLabel = deviceName === approver.devboxId ? deviceName : `${deviceName} (${approver.devboxId})`;
      const label = `${name} / ${deviceLabel}` + (workspace ? ` / Task ${workspace.taskId}` : '');
      const targetLabel = requirementId
        ? `${label}\n关联需求 #${requirementId} ${requirementName}\n团队成员可只读查看该 Task 的对话历史。` : label;
      const cardContext: AgentCardContext = {
        agentName: name, agentScope: target.scope, account: account || source.actorSsoId, ownerName: approver.ownerName,
        requirementName, boundWorkspace, taskName: task?.name, deviceName,
      };
      return { input: { kind: 'agent', grant, text, targetLabel, cardContext }, chatId: source.chatId ?? '', ownerSsoId: approver.ownerSsoId };
    };
  });
  return orchestratorAgentApprovalReceipt(row);
}

export function matchesAgentApproval(row: DispatchApproval, grant: OrchestratorAgentGrant) {
  return (grant.approvalDevice?.ownerSsoId ?? grant.ownerSsoId) === row.target_owner_sso_id && grant.configId === Number(row.agent_config_id)
    && (grant.source.chatId ?? '') === row.chat_id && grant.source.teamId === Number(row.team_id)
    && grant.source.actorSsoId === row.actor_sso_id && grant.source.agentId === row.source_agent_id;
}

export async function validateAgentApprovalTarget(row: DispatchApproval, input: AgentApprovalInput, tx?: WeaconTransaction) {
  const { grant } = input;
  if (!matchesAgentApproval(row, grant)) {
    throw new OrchestratorAccessError('Agent 派单审批关联已失效');
  }
  const { validateOrchestratorAgentGrant } = await import('./orchestrator-agent-access');
  const target = await validateOrchestratorAgentGrant(grant, tx);
  await validateTaskRequirement(row, input, tx);
  return target;
}

export async function validateApprovalTarget(row: DispatchApproval, input: ChatApprovalInput, tx?: WeaconTransaction) {
  const { source } = input.grant;
  if (!row.chat_id || row.agent_config_id != null || source.teamId !== Number(row.team_id)
    || source.actorSsoId !== row.actor_sso_id || source.agentId !== row.source_agent_id) throw new OrchestratorAccessError('派单审批关联已失效');
  const target = await validateOrchestratorChatGrant(input.grant, row.chat_id, tx);
  if (target.device.owner !== row.target_owner_sso_id || target.device.agentId !== input.devboxId
    || target.task.task_id !== input.taskId) {
    throw new OrchestratorAccessError('派单授权或设备所有者身份已变更，请重新提交');
  }
  await validateTaskRequirement(row, input, tx);
  return target;
}

async function validateTaskRequirement(row: DispatchApproval, input: ApprovalInput, tx?: WeaconTransaction) {
  const current = await taskRequirement(input, row.target_owner_sso_id, tx);
  if (input.taskRequirement !== undefined && input.taskRequirement?.id !== current?.id) {
    throw new OrchestratorAccessError('目标 Task 的关联需求已变更，请重新提交', 409);
  }
  // Older in-flight approvals did not have an audience snapshot.
  input.taskRequirement = current;
}

export function validateApproval(row: DispatchApproval, input: ApprovalInput, tx?: WeaconTransaction) {
  if (input.kind === 'orca') return validateOrcaApproval(row, input, tx);
  return input.kind === 'agent'
    ? validateAgentApprovalTarget(row, input, tx)
    : validateApprovalTarget(row, input, tx);
}

// Session identity is matched to the recorded approver, never to the dispatch account.
// Check active membership through the current user row, including legacy email memberships.
export const APPROVAL_OWNER_SCOPE = `p.target_owner_sso_id = ? AND BINARY p.target_owner_sso_id = BINARY ?
  AND EXISTS (SELECT 1 FROM weacon_users viewer
    JOIN weacon_team_members m ON m.user_id IN (viewer.sso_id, viewer.email)
    JOIN weacon_teams team ON team.id = m.team_id AND team.archived_at IS NULL
    WHERE viewer.sso_id = p.target_owner_sso_id AND m.team_id = p.team_id)`;

export const APPROVAL_ID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;

export async function answerOrchestratorApproval(value: Record<string, unknown>, openId: string, messageId: string): Promise<{
  type: 'success' | 'warning' | 'error';
  content: string;
  card?: Record<string, unknown>;
}> {
  const { orchestratorApprovalId: id, decision } = value;
  if (typeof id !== 'string' || !APPROVAL_ID.test(id)
    || (decision !== 'approve' && decision !== 'reject')
    || typeof messageId !== 'string' || !messageId || messageId.length > 128
    || typeof openId !== 'string' || !openId || openId.length > 128
    || !await orchestratorApprovalSchemaAvailable()) return { type: 'error' as const, content: '该派单审批已失效' };

  return decideApproval(id, decision, { channel: 'lark', openId, messageId });
}

export async function decideWebApproval(id: string, decision: Decision, owner: string) {
  if (!APPROVAL_ID.test(id) || !['approve', 'reject'].includes(decision)) throw new OrchestratorAccessError('无效的审批请求', 400);
  return decideApproval(id, decision, { channel: 'web', owner });
}

type Approver = { channel: 'web'; owner: string } | { channel: 'lark'; openId: string; messageId: string };

async function decideApproval(id: string, decision: Decision, actor: Approver) {
  const center = await personalApprovalsSchemaAvailable();
  const web = actor.channel === 'web';
  if (web && !center) throw new OrchestratorAccessError('审批中心暂不可用', 503);

  return withWeaconTransaction(async (tx) => {
    const row = await tx.queryOne<DispatchApproval>(
      `SELECT ${COLUMNS} FROM ${TABLE} p WHERE p.id = ?${web ? ` AND ${APPROVAL_OWNER_SCOPE}` : ''} FOR UPDATE`,
      web ? [id, actor.owner, actor.owner] : [id]);
    if (web && !row) throw new OrchestratorAccessError('审批单不存在或你无权查看', 404);
    if (!row || (!web && row.message_id && row.message_id !== actor.messageId)) {
      return { type: 'error' as const, content: '该派单审批已失效' };
    }
    if (!web && row.operator_open_id !== actor.openId) {
      return { type: 'error' as const, content: orcaDisplay(row) ? '仅 Orca Bot 注册人可以审批' : '仅目标 DevBox 所有者可以审批' };
    }
    if (row.decision) {
      return { type: row.decision === decision ? 'success' as const : 'warning' as const, content: decisionText(row.decision) };
    }
    if (row.expired || (row.status !== 'pending' && (web || row.status !== 'notifying'))) {
      return { type: 'error' as const, content: '该派单审批已失效' };
    }

    const input = readApprovalInput(row);
    try {
      await validateApproval(row, input, tx);
    }
    catch (error) {
      if (error instanceof OrchestratorTargetUnavailable) return { type: 'warning' as const, content: error.message };
      if (!(error instanceof OrchestratorAccessError) || error.status >= 500) throw error;
      await tx.execute(
        `UPDATE ${TABLE} SET status = 'failed', failure_code = 'authorization_changed', input_json = NULL, lease_id = NULL
         ${center ? ', recorded_at = CURRENT_TIMESTAMP(3)' : ''} WHERE id = ?`, [id]);
      return { type: 'error' as const, content: input.kind === 'orca' ? 'Orca 接单授权、注册人或关联需求已变更' : input.kind === 'agent' ? 'Agent 派单授权或执行机主已变更' : '派单授权或设备所有者身份已变更' };
    }

    // Check the deadline again after any lock wait and target validation.
    const result = await tx.execute(
      `UPDATE ${TABLE} SET status = ?, decision = ?, message_id = ?, input_json = IF(?, input_json, NULL),
         lease_id = NULL, next_attempt_at = CURRENT_TIMESTAMP(3)
         ${center ? `, decision_channel = ?, decided_at = CURRENT_TIMESTAMP(3), recorded_at = CURRENT_TIMESTAMP(3),
           display_json = COALESCE(display_json, ?), card_sync_at = IF(?, CURRENT_TIMESTAMP(3), NULL)` : ''}
       WHERE id = ? AND decision IS NULL AND expires_at > CURRENT_TIMESTAMP(3)`,
      [decision === 'approve' ? 'approved' : 'rejected', decision, web ? row.message_id : actor.messageId,
        decision === 'approve', ...(center ? [actor.channel, JSON.stringify(approvalDisplay(input)), web] : []), id],
    );
    if (!result.affectedRows) return { type: 'error' as const, content: '该派单审批已过期' };
    if (web) return { type: 'success' as const, content: decisionText(decision) };
    return {
      type: 'success' as const, content: decisionText(decision),
      card: buildOrchestratorApprovalCard(id, input, decision).card,
    };
  });
}

// Pending rows otherwise receive no worker attention until expiry. Bound both the
// scan and the number of grant checks, leaving the dispatch lease untouched.
export async function revalidatePendingApprovals() {
  const due = await queryWeaconRows<DispatchApproval>(
    `SELECT ${COLUMNS} FROM ${TABLE}
     WHERE status = 'pending' AND next_attempt_at <= CURRENT_TIMESTAMP(3)
       AND decision IS NULL AND expires_at > CURRENT_TIMESTAMP(3)
     ORDER BY next_attempt_at, id LIMIT 8`);
  for (const row of due) {
    const claimed = await executeWeacon(
      `UPDATE ${TABLE} SET next_attempt_at = DATE_ADD(CURRENT_TIMESTAMP(3), INTERVAL 1 MINUTE)
       WHERE id = ? AND status = 'pending' AND decision IS NULL AND next_attempt_at <= CURRENT_TIMESTAMP(3)`, [row.id]);
    if (!claimed.affectedRows) continue;
    try {
      await validateApproval(row, readApprovalInput(row));
    } catch (error) {
      if (error instanceof OrchestratorTargetUnavailable) continue;
      if (!(error instanceof OrchestratorAccessError) || error.status >= 500) {
        console.error('[orchestrator-approval] could not revalidate pending grant', row.id);
        continue;
      }
      await executeWeacon(
        `UPDATE ${TABLE} SET status = 'failed', failure_code = 'authorization_changed',
           recorded_at = CURRENT_TIMESTAMP(3), input_json = NULL
         WHERE id = ? AND status = 'pending' AND decision IS NULL AND expires_at > CURRENT_TIMESTAMP(3)`, [row.id]);
    }
  }
}

export async function claimOrchestratorApprovalWork() {
  const center = await personalApprovalsSchemaAvailable();
  await executeWeacon(
    `UPDATE ${TABLE} SET status = 'expired', input_json = NULL, lease_id = NULL${center ? ', recorded_at = expires_at' : ''}
     WHERE status IN ('notifying', 'pending') AND expires_at <= CURRENT_TIMESTAMP(3) LIMIT 100`,
  );
  const due = await queryWeaconRows<DispatchApproval>(
    `SELECT ${COLUMNS} FROM ${TABLE} WHERE status IN ('notifying', 'approved')
       AND next_attempt_at <= CURRENT_TIMESTAMP(3) ORDER BY next_attempt_at, id LIMIT 8`,
  );
  return (await Promise.all(due.map(async (row) => {
    const leaseId = randomUUID();
    const claimed = await executeWeacon(
      `UPDATE ${TABLE} SET lease_id = ?, next_attempt_at = DATE_ADD(CURRENT_TIMESTAMP(3), INTERVAL 2 MINUTE)
       WHERE id = ? AND status = ? AND next_attempt_at <= CURRENT_TIMESTAMP(3)`,
      [leaseId, row.id, row.status],
    );
    return claimed.affectedRows === 1 ? { ...row, lease_id: leaseId } : null;
  }))).filter(row => row !== null);
}

export async function setApprovalOperator(row: DispatchApproval, openId: string) {
  const result = await executeWeacon(
    `UPDATE ${TABLE} SET operator_open_id = ? WHERE id = ? AND status = 'notifying' AND lease_id = ?
       AND operator_open_id IS NULL`,
    [openId, row.id, row.lease_id],
  );
  return result.affectedRows === 1;
}

export async function settleOrchestratorApprovalWork(
  row: DispatchApproval,
  result: { status: 'pending'; messageId: string } | { status: 'sent' } | { status: 'failed'; code: Failure } | { status: 'retry' },
) {
  const closed = result.status === 'failed' && await personalApprovalsSchemaAvailable();
  await executeWeacon(
    `UPDATE ${TABLE} SET status = ?, failure_code = ?, message_id = COALESCE(?, message_id),
         input_json = IF(?, NULL, input_json), lease_id = NULL,
         next_attempt_at = DATE_ADD(CURRENT_TIMESTAMP(3), INTERVAL 15 SECOND)
         ${closed ? ', recorded_at = COALESCE(recorded_at, CURRENT_TIMESTAMP(3))' : ''}
       WHERE id = ? AND status = ? AND lease_id = ?`,
    [result.status === 'retry' ? row.status : result.status, result.status === 'failed' ? result.code : null,
      result.status === 'pending' ? result.messageId : null, result.status === 'sent' || result.status === 'failed',
      row.id, row.status, row.lease_id],
  );
}
