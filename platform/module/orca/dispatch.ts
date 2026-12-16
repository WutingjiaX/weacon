import 'server-only';

import { outcomeSql } from './outcome';
import { queryWeaconRows, queryOneWeaconRow, withWeaconTransaction, type WeaconTransaction } from '../rds';
import { orcaDispatchSchemaAvailable } from '../rds/schema';
import { OrchestratorAccessError, requireCurrentOrchestrator, type OrchestratorSource } from '../team-digital-employees/orchestrator-access';
import type { DispatchApproval } from '../team-digital-employees/orchestrator-approvals';
import type { ApprovalDisplay } from '../team-digital-employees/approval-types';
import type { ChatOperationResult } from '../tasks/chat-operation-requests';

interface Target {
  id: string;
  name: string;
  device: string;
  ownerName: string;
  owner: string | null;
  grantId: string | null;
  online: number;
  ready: number;
}

export interface OrcaGrant {
  source: OrchestratorSource;
  botId: string;
  grantId: string;
  owner: string;
  requirementId?: number;
  previous?: { conversationId: string; sessionId: string };
}

export interface OrcaApprovalInput {
  kind: 'orca';
  grant: OrcaGrant;
  text: string;
  targetLabel: string;
  deviceName: string;
  botName: string;
  taskRequirement?: { id: number; name: string };
}

// Membership may have been stored under the email or the SSO ID. Never guess
// between multiple account rows when there is no exact SSO match.
const directory = `SELECT c.id, c.bot_name AS name, c.device, u.sso_id AS owner,
    COALESCE(NULLIF(u.name,''), NULLIF(u.username,''), m.user_id) AS ownerName,
    r.grant_id AS grantId, c.last_seen_at >= UTC_TIMESTAMP(3) - INTERVAL 60 SECOND AS online,
    r.last_poll_at >= UTC_TIMESTAMP(3) - INTERVAL 60 SECOND AS ready
  FROM weacon_orca_connectors c
  JOIN weacon_team_members m ON m.id = c.owner_member_id AND m.team_id = c.team_id
  JOIN weacon_teams t ON t.id = c.team_id AND t.archived_at IS NULL
  LEFT JOIN weacon_users u ON u.id = (
    SELECT COALESCE(MAX(IF(v.sso_id = m.user_id, v.id, NULL)), IF(COUNT(*) = 1, MAX(v.id), NULL))
    FROM weacon_users v WHERE v.sso_id = m.user_id OR v.email = m.user_id)
  LEFT JOIN weacon_orca_receivers r ON r.connector_id = c.id
  WHERE c.team_id = ? AND c.worker_hash IS NOT NULL AND m.role IN ('member','admin')`;

export async function listOrcaTargets(source: OrchestratorSource) {
  if (!await orcaDispatchSchemaAvailable()) return [];
  const rows = await queryWeaconRows<Target>(`${directory} ORDER BY c.bot_name, c.device, c.id`, [source.teamId]);
  await requireCurrentOrchestrator(source);
  return rows.map(row => ({
    id: row.id, name: row.name, device: row.device, ownerName: row.ownerName,
    online: !!row.online, dispatchEnabled: !!row.grantId, canDispatch: !!(row.owner && row.ready && row.online),
  }));
}

async function target(source: OrchestratorSource, botId: string, requirementId?: number, tx?: WeaconTransaction) {
  if (!await orcaDispatchSchemaAvailable(tx)) throw new OrchestratorAccessError('Orca 派单需要数据库迁移 089', 503);
  const one = tx ? tx.queryOne.bind(tx) : queryOneWeaconRow;
  await requireCurrentOrchestrator(source, tx);
  const lock = tx ? ' FOR UPDATE' : '';
  const actor = await one<{ role: string }>(`SELECT m.role FROM weacon_users u JOIN weacon_team_members m
    ON m.user_id IN (u.email,u.sso_id) AND m.team_id = ? WHERE u.sso_id = ?
    ORDER BY FIELD(m.user_id, u.email, u.sso_id) LIMIT 1${lock}`, [source.teamId, source.actorSsoId]);
  if (actor?.role !== 'member' && actor?.role !== 'admin') throw new OrchestratorAccessError('需要团队成员派单权限');
  const bot = await one<Target>(`${directory} AND c.id = ?${lock}`, [source.teamId, botId]);
  if (!bot?.owner || !bot.grantId) throw new OrchestratorAccessError('Orca Bot 不可用或注册人未启用接单', 409);
  const requirement = requirementId && await one<{ name: string }>(
    `SELECT name FROM weacon_requirements WHERE id = ? AND team_id = ? AND deleted_at IS NULL${lock}`,
    [requirementId, source.teamId]);
  if (requirementId && !requirement) throw new OrchestratorAccessError('关联需求已删除或不属于当前团队', 404);
  return { ...bot, owner: bot.owner, grantId: bot.grantId, requirement };
}

export async function prepareOrcaInput(source: OrchestratorSource, botId: string, text: string, requirementId: number | undefined,
  previousId: string | undefined, tx: WeaconTransaction): Promise<OrcaApprovalInput> {
  const bot = await target(source, botId, requirementId, tx);
  if (!bot.ready || !bot.online) throw new OrchestratorAccessError('Orca Bot 接单插件离线，请恢复连接后重试', 409);
  const grant: OrcaGrant = { source, botId, requirementId, owner: bot.owner, grantId: bot.grantId };
  if (previousId) {
    const prior = await tx.queryOne<{ conversationId: string; sessionId: string; source_json: string | OrchestratorSource }>(
      `SELECT j.conversation_id AS conversationId, j.session_id AS sessionId, j.source_json
         FROM weacon_orca_jobs j JOIN weacon_orchestrator_dispatch_approvals p ON p.id = j.approval_id
        WHERE p.request_id = ? AND j.actor_sso_id = ? AND j.team_id = ? AND j.connector_id = ? AND j.grant_id = ?
          AND j.owner_sso_id = ? AND j.requirement_id <=> ? AND j.status = 'replied' AND j.session_id IS NOT NULL`,
      [previousId, source.actorSsoId, source.teamId, botId, bot.grantId, bot.owner, requirementId ?? null]);
    const origin = prior && parseSource(prior.source_json);
    if (!prior || !origin || origin.agentId !== source.agentId || origin.chatId !== source.chatId || origin.revision !== source.revision) {
      throw new OrchestratorAccessError('无法续接，请核对原派单、来源、需求和 Orca 会话', 409);
    }
    grant.previous = { conversationId: prior.conversationId, sessionId: prior.sessionId };
  }
  return { kind: 'orca', grant, text, botName: bot.name, deviceName: bot.device,
    targetLabel: `Orca Bot · ${bot.name} / ${bot.device}`,
    taskRequirement: requirementId && bot.requirement ? { id: requirementId, name: bot.requirement.name } : undefined };
}

export function parseSource(value: OrchestratorSource | string): OrchestratorSource {
  return typeof value === 'string' ? JSON.parse(value) : value;
}

export async function validateOrcaGrant(grant: OrcaGrant, tx?: WeaconTransaction) {
  const bot = await target(grant.source, grant.botId, grant.requirementId, tx);
  if (bot.owner !== grant.owner || bot.grantId !== grant.grantId) throw new OrchestratorAccessError('Orca Bot 授权已变更');
  return bot;
}

export async function validateOrcaApproval(row: DispatchApproval, input: OrcaApprovalInput, tx?: WeaconTransaction) {
  const { source, owner } = input.grant;
  if (row.agent_config_id != null || row.actor_sso_id !== source.actorSsoId || row.source_agent_id !== source.agentId
    || row.chat_id !== (source.chatId ?? '') || Number(row.team_id) !== source.teamId || row.target_owner_sso_id !== owner) {
    throw new OrchestratorAccessError('Orca 派单审批关联已失效');
  }
  return validateOrcaGrant(input.grant, tx);
}

export async function enqueueOrcaJob(row: DispatchApproval, input: OrcaApprovalInput) {
  await withWeaconTransaction(async tx => {
    const current = await tx.queryOne<DispatchApproval>(
      'SELECT * FROM weacon_orchestrator_dispatch_approvals WHERE id = ? FOR UPDATE', [row.id]);
    if (!current || current.status !== 'approved' || current.decision !== 'approve' || current.lease_id !== row.lease_id) return;
    if (await tx.queryOne('SELECT id FROM weacon_orca_jobs WHERE approval_id = ?', [row.id])) return;
    const bot = await validateOrcaApproval(current, input, tx);
    const { grant } = input;
    await tx.execute(`INSERT INTO weacon_orca_jobs
        (approval_id, conversation_id, team_id, requirement_id, connector_id, grant_id, owner_sso_id, actor_sso_id,
         source_json, bot_name, device, instruction, session_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, UTC_TIMESTAMP(3))`,
    [row.id, grant.previous?.conversationId ?? row.id, row.team_id, grant.requirementId ?? null, bot.id, grant.grantId,
      grant.owner, row.actor_sso_id, JSON.stringify(grant.source), bot.name, bot.device, input.text, grant.previous?.sessionId ?? null]);
  });
}

export function orcaDisplay(row: DispatchApproval) {
  const raw = row.display_json;
  const display: ApprovalDisplay | null | undefined = typeof raw === 'string' ? JSON.parse(raw) : raw;
  return display?.workspace === 'orca' ? display : undefined;
}

export async function readOrcaReceipt(row: DispatchApproval): Promise<ChatOperationResult> {
  const job = await queryOneWeaconRow<{ status: string; conversation: string; requirementId: number | null; reply: string | null;
    botId: string; messageId: string | null; sessionId: string | null; code: string | null }>(
    `SELECT ${outcomeSql} AS status, j.conversation_id AS conversation, j.requirement_id AS requirementId,
        j.connector_id AS botId, j.session_id AS sessionId, j.message_id AS messageId, j.reply, j.result_code AS code
       FROM weacon_orca_jobs j LEFT JOIN weacon_orca_receivers r ON r.connector_id = j.connector_id
      WHERE j.approval_id = ? AND j.team_id = ? AND j.actor_sso_id = ? AND j.owner_sso_id = ?`,
    [row.id, row.team_id, row.actor_sso_id, row.target_owner_sso_id]);
  const base = { requestId: row.request_id, kind: 'orca', approvalId: row.id };
  if (!job) {
    const pending = row.status === 'approved' ? 'approved_pending_dispatch' : 'pending_approval';
    const status = row.status === 'rejected' ? 'rejected' : row.status === 'failed' ? 'approval_failed'
      : row.status === 'sent' ? 'unknown' : row.status === 'expired' || (row.expired && row.status !== 'approved') ? 'approval_expired' : pending;
    const ok = status === pending;
    return { statusCode: ok ? 202 : 409, body: { ...base, ok, status, code: row.failure_code } };
  }
  const ok = !['failed', 'unknown'].includes(job.status);
  return { statusCode: ok ? 200 : 409, body: {
    ...base, ...job, ok,
    ...(job.requirementId && { requirementUrl: `/requirements?requirement=${job.requirementId}&view=work&resourceChat=orca-${job.conversation}` }),
  } };
}
