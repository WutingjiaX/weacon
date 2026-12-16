import 'server-only';

import { queryWeaconRows, queryOneWeaconRow } from '../rds';
import { orchestratorApprovalSchemaAvailable, orchestratorAgentSchemaAvailable, personalApprovalsSchemaAvailable } from '../rds/schema';
import { agentProgress, chatProgress } from './approval-progress';
import { getChatForOperator } from '../tasks/registry';
import { OrchestratorAccessError, OrchestratorTargetUnavailable } from './orchestrator-access';
import {
  APPROVAL_ID, APPROVAL_OWNER_SCOPE, decideWebApproval, getApprovedChatOperation,
  matchesAgentApproval, readApprovalInput, validateApproval,
  type DispatchApproval,
} from './orchestrator-approvals';
import { approvalDisplay } from './approval-display';
import type { ApprovalDetail, ApprovalDisplay, ApprovalItem, ApprovalList, Decision } from './approval-types';

const TABLE = 'weacon_orchestrator_dispatch_approvals';
const PENDING = "p.status = 'pending' AND p.decision IS NULL AND p.expires_at > CURRENT_TIMESTAMP(3)";
const EXPIRED = "p.status IN ('pending','notifying') AND p.expires_at <= CURRENT_TIMESTAMP(3)";
const HISTORY = `(p.status NOT IN ('pending','notifying') OR (${EXPIRED}))`;
const RECORDED = `IF(${EXPIRED}, p.expires_at, p.recorded_at)`;
const META = `team.name AS team, COALESCE(NULLIF(actor.name, ''), NULLIF(actor.username, ''), p.actor_sso_id) AS account,
  UNIX_TIMESTAMP(p.created_at) * 1000 AS created_ms, UNIX_TIMESTAMP(p.expires_at) * 1000 AS expires_at_ms,
  UNIX_TIMESTAMP(${RECORDED}) * 1000 AS recorded_ms, (${EXPIRED}) AS expired`;
const FROM = `FROM ${TABLE} p JOIN weacon_teams team ON team.id = p.team_id
  LEFT JOIN weacon_users actor ON actor.sso_id = p.actor_sso_id WHERE ${APPROVAL_OWNER_SCOPE}`;
const PAGE_SIZE = 30;

interface SummaryRow extends Pick<DispatchApproval, 'id' | 'agent_config_id' | 'status' | 'decision' | 'failure_code' | 'expired' | 'expires_at_ms'> {
  display_json: ApprovalDisplay | string | null;
  team: string;
  account: string;
  created_ms: number | string;
  recorded_ms: number | string | null;
  decision_channel: 'web' | 'lark' | null;
}

function summary(row: SummaryRow): ApprovalItem {
  const display = typeof row.display_json === 'string' ? JSON.parse(row.display_json) as ApprovalDisplay : row.display_json;
  return {
    id: row.id, team: row.team, account: row.account,
    agentId: row.agent_config_id == null ? null : Number(row.agent_config_id),
    display: display ?? { workspace: row.agent_config_id == null ? 'chat' : 'unknown' },
    status: row.expired ? 'expired' : row.status, decision: row.decision, channel: row.decision_channel,
    failure: row.failure_code, createdAt: Number(row.created_ms), expiresAt: Number(row.expires_at_ms),
    recordedAt: row.recorded_ms == null ? null : Number(row.recorded_ms),
  };
}

export async function requireApprovalCenter() {
  if (!await personalApprovalsSchemaAvailable() || !await orchestratorApprovalSchemaAvailable() || !await orchestratorAgentSchemaAvailable()) {
    throw new OrchestratorAccessError('审批中心需要数据库迁移 080、083 和 087', 503);
  }
}

export async function approvalCount(owner: string): Promise<number> {
  const row = await queryOneWeaconRow<{ total: number }>(
    `SELECT COUNT(*) AS total FROM ${TABLE} p WHERE ${APPROVAL_OWNER_SCOPE} AND ${PENDING}`, [owner, owner]);
  return Number(row?.total ?? 0);
}

export async function listApprovals(owner: string, search: URLSearchParams): Promise<ApprovalList> {
  const view = search.get('view') ?? 'pending';
  const team = search.get('teamId');
  const kind = search.get('kind');
  const q = search.get('q')?.trim();
  const cursor = search.get('cursor');
  if (!['pending', 'history'].includes(view) || (kind && !['agent', 'chat', 'orca'].includes(kind)) ||
    (team && (!Number.isSafeInteger(Number(team)) || Number(team) < 1)) || (q && q.length > 120)) {
    throw new OrchestratorAccessError('审批筛选条件无效', 400);
  }
  const pending = view === 'pending';
  const order = pending ? 'p.expires_at' : `COALESCE(${RECORDED}, p.created_at)`;
  const direction = pending ? 'ASC' : 'DESC';
  const filters = [pending ? PENDING : HISTORY];
  const args: unknown[] = [owner, owner];
  if (team) { filters.push('p.team_id = ?'); args.push(Number(team)); }
  if (kind === 'agent') filters.push('p.agent_config_id IS NOT NULL');
  if (kind === 'chat' || kind === 'orca') {
    filters.push(`p.agent_config_id IS NULL AND COALESCE(JSON_UNQUOTE(JSON_EXTRACT(p.display_json, '$.workspace')), 'chat') = ?`);
    args.push(kind);
  }
  if (q) {
    filters.push(`INSTR(LOWER(CONCAT_WS(' ', p.id, team.name, actor.name, actor.username, p.actor_sso_id,
      CONCAT('#', p.agent_config_id), CONCAT('#', JSON_UNQUOTE(JSON_EXTRACT(p.display_json, '$.requirementId'))),
      JSON_UNQUOTE(JSON_EXTRACT(p.display_json, '$.requirementName')),
      JSON_UNQUOTE(JSON_EXTRACT(p.display_json, '$.agentName')), JSON_UNQUOTE(JSON_EXTRACT(p.display_json, '$.chatTitle')),
      JSON_UNQUOTE(JSON_EXTRACT(p.display_json, '$.taskName')), JSON_UNQUOTE(JSON_EXTRACT(p.display_json, '$.deviceName')))), LOWER(?)) > 0`);
    args.push(q);
  }
  if (cursor) {
    const [ms, id, ...rest] = cursor.split('.');
    if (rest.length || !/^\d{1,13}$/.test(ms) || !APPROVAL_ID.test(id)) throw new OrchestratorAccessError('分页游标无效', 400);
    filters.push(`(${order}, p.id) ${pending ? '>' : '<'} (FROM_UNIXTIME(? / 1000), ?)`);
    args.push(Number(ms), id);
  }
  const rows = await queryWeaconRows<SummaryRow>(
    `SELECT p.id, p.status, p.agent_config_id, p.decision, p.failure_code, p.display_json, p.decision_channel, ${META}
     ${FROM} AND ${filters.join(' AND ')} ORDER BY ${order} ${direction}, p.id ${direction} LIMIT ${PAGE_SIZE + 1}`, args);
  const items = rows.slice(0, PAGE_SIZE).map(summary);
  const last = items.at(-1);
  return { items, nextCursor: rows.length > PAGE_SIZE && last
    ? `${pending ? last.expiresAt : last.recordedAt ?? last.createdAt}.${last.id}` : null };
}

const missing = () => new OrchestratorAccessError('审批单不存在或你无权查看', 404);

async function readRow(owner: string, id: string) {
  if (!APPROVAL_ID.test(id)) throw missing();
  const row = await queryOneWeaconRow<DispatchApproval & SummaryRow>(
    `SELECT p.*, ${META} ${FROM} AND p.id = ?`, [owner, owner, id]);
  if (!row) throw missing();
  return row;
}

async function attachChat(detail: ApprovalDetail, owner: string, chatId: string, taskId?: string) {
  const chat = await getChatForOperator(owner, chatId);
  if (chat && (!taskId || taskId === chat.task_id)) {
    detail.chatId = chatId;
    detail.taskId = chat.task_id;
  }
}

async function attachReceipt(detail: ApprovalDetail, row: DispatchApproval) {
  if (row.status !== 'sent' && row.status !== 'approved') return;
  const owner = row.target_owner_sso_id;
  if (row.status === 'sent') detail.dispatch = 'unknown';
  if (detail.display.workspace === 'orca') {
    const { readOrcaReceipt } = await import('../orca/dispatch');
    const { body } = await readOrcaReceipt(row);
    detail.dispatch = body.status === 'queued' ? 'queued' : body.status === 'failed' ? 'failed'
      : body.status === 'unknown' ? 'unknown' : body.status === 'running' || body.status === 'approved_pending_dispatch'
      ? 'preparing' : 'accepted';
    detail.orcaStatus = String(body.status);
    return;
  }
  if (row.agent_config_id != null) {
    // For Agent approvals row.chat_id is the source, never the dispatched Chat.
    const { readOrchestratorAgentDispatch } = await import('../tasks/agent-task-dispatch');
    const dispatch = await readOrchestratorAgentDispatch(owner, row.id, row.input_hash);
    if (!dispatch || !matchesAgentApproval(row, dispatch.grant)) return;
    Object.assign(detail, agentProgress(dispatch.status, dispatch.queue));
    if (dispatch.workspaceUnavailable) detail.workspaceUnavailable = true;
    else if (dispatch.taskId && dispatch.chatId) await attachChat(detail, owner, dispatch.chatId, dispatch.taskId);
  } else {
    const op = await getApprovedChatOperation(row);
    if (!op) return;
    const queue = op.message_id ? await queryOneWeaconRow<{ status: string; dispatched_at: string | null }>(
      'SELECT status, dispatched_at FROM weacon_chat_message_queue WHERE chat_id = ? AND message_id = ?',
      [op.chat_id, op.message_id]) : null;
    Object.assign(detail, chatProgress(op, queue));
    await attachChat(detail, owner, row.chat_id);
  }
}

export async function approvalDetail(owner: string, id: string): Promise<ApprovalDetail> {
  const row = await readRow(owner, id);
  const detail: ApprovalDetail = summary(row);
  if (detail.status === 'pending') {
    const input = readApprovalInput(row);
    try {
      await validateApproval(row, input);
    } catch (error) {
      if (!(error instanceof OrchestratorAccessError) || error.status >= 500) throw error;
      // Reads never consume an approval. A concurrent decision takes precedence.
      const current = summary(await readRow(owner, id));
      if (current.status !== 'pending') return current;
      if (error instanceof OrchestratorTargetUnavailable) return { ...current, unavailable: error.message };
      return { ...current, status: 'failed', failure: 'authorization_changed' };
    }
    detail.display = approvalDisplay(input);
    detail.text = input.text;
    if (input.kind === 'agent') {
      const workspace = input.grant.workspace ?? input.cardContext?.boundWorkspace;
      detail.devboxId = input.grant.approvalDevice?.devboxId ?? workspace?.devboxId ?? input.grant.device?.devboxId;
      detail.taskId = workspace?.taskId;
      if (!input.cardContext) detail.legacyTarget = input.targetLabel;
    } else if (input.kind !== 'orca') {
      detail.devboxId = input.devboxId;
      detail.taskId = input.taskId;
      if (!input.deviceName) detail.legacyTarget = input.targetLabel;
      await attachChat(detail, owner, row.chat_id, input.taskId);
    }
  } else if (row.decision === 'approve') {
    try { await attachReceipt(detail, row); }
    catch { detail.dispatch ??= 'unknown'; }
  }
  const requirementId = detail.display.requirementId;
  if (requirementId && await queryOneWeaconRow(
    'SELECT id FROM weacon_requirements WHERE id = ? AND team_id = ? AND deleted_at IS NULL', [requirementId, row.team_id])) {
    detail.linkedRequirementId = requirementId;
  }
  if (detail.status === 'pending' && !await queryOneWeaconRow(
    `SELECT p.id FROM ${TABLE} p WHERE ${APPROVAL_OWNER_SCOPE} AND p.id = ? AND ${PENDING}`, [owner, owner, id])) {
    return summary(await readRow(owner, id));
  }
  return detail;
}

export async function submitDecision(owner: string, id: string, decision: Decision) {
  if (!APPROVAL_ID.test(id)) throw missing();
  const result = await decideWebApproval(id, decision, owner);
  const approval = await approvalDetail(owner, id);
  return { ok: result.type === 'success', approval, error: result.type === 'success' ? undefined : result.content };
}
