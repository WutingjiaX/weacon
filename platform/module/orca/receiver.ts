import 'server-only';

import { createHash, randomUUID } from 'node:crypto';
import { type WeaconTransaction, withWeaconTransaction } from '../rds';
import { orcaDispatchSchemaAvailable } from '../rds/schema';
import { OrchestratorAccessError, type OrchestratorSource } from '../team-digital-employees/orchestrator-access';
import { orchestratorQueueReady } from '../tasks/orchestrator-queue-compat.mjs';
import { parseSource, validateOrcaGrant } from './dispatch';
import { OrcaError } from './errors';

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const session = /^orca_session_id:[a-zA-Z0-9_-]{1,200}$/;
const invalid = () => new OrcaError('无效的 Orca 任务请求', 400);
const lost = () => new OrcaError('任务租约已失效，请勿重复发送', 409);
const lease = 'UTC_TIMESTAMP(3) + INTERVAL 90 SECOND';

interface Job {
  approval_id: string;
  status: string;
  connector_id: string;
  grant_id: string;
  owner_sso_id: string;
  source_json: string | OrchestratorSource;
  requirement_id: number | null;
  instruction: string;
  lease_id: string | null;
  expired: number;
  message_id: string | null;
  session_id: string | null;
  reply: string | null;
  result_code: string | null;
  finished_at: Date | null;
}

async function authorized(job: Job, tx: WeaconTransaction) {
  try {
    await validateOrcaGrant({
      source: parseSource(job.source_json), owner: job.owner_sso_id, botId: job.connector_id,
      grantId: job.grant_id, requirementId: job.requirement_id ?? undefined,
    }, tx);
    return true;
  } catch (error) {
    if (error instanceof OrchestratorAccessError && error.status < 500) return false;
    throw error;
  }
}

// The connector row is locked by the caller, serializing claims across processes.
// A lost claim may already have executed in Orca. Never return it to the queue.
async function poll(tx: WeaconTransaction, id: string, grantId: string) {
  if (!orchestratorQueueReady()) return { job: null };
  const job = await tx.queryOne<Job>(
    `SELECT *, IF(status = 'queued', created_at < UTC_TIMESTAMP(3) - INTERVAL 24 HOUR,
       lease_until <= UTC_TIMESTAMP(3)) AS expired FROM weacon_orca_jobs
      WHERE connector_id = ? AND finished_at IS NULL ORDER BY id LIMIT 1 FOR UPDATE`, [id]);
  if (!job) return { job: null };
  const queued = job.status === 'queued';
  if (job.expired || job.grant_id !== grantId || (queued && !await authorized(job, tx))) {
    await tx.execute(`UPDATE weacon_orca_jobs SET status = ?, result_code = ?, finished_at = UTC_TIMESTAMP(3)
      WHERE approval_id = ?`, [queued ? 'failed' : job.message_id ? 'no_reply' : 'unknown',
      job.expired ? 'expired' : 'authorization_changed', job.approval_id]);
    return { job: null };
  }
  if (!queued) return { job: null };
  const leaseId = randomUUID();
  await tx.execute(`UPDATE weacon_orca_jobs SET status = 'running', lease_id = ?, lease_until = ${lease}
    WHERE approval_id = ?`, [leaseId, job.approval_id]);
  return { job: { id: job.approval_id, leaseId, text: job.instruction, sessionId: job.session_id } };
}

function resultFor(job: Job, data: Record<string, unknown>) {
  const { status, messageId, sessionId, reply, code } = data;
  if (status !== 'accepted' && status !== 'replied' && status !== 'no_reply' && status !== 'failed' && status !== 'unknown') throw invalid();
  const accepted = status === 'accepted' || status === 'replied' || status === 'no_reply';
  if (accepted ? typeof messageId !== 'string' || !messageId.trim() || messageId.length > 512 : messageId != null) throw invalid();
  if (job.message_id && messageId !== job.message_id) throw invalid();
  if (sessionId != null && (typeof sessionId !== 'string' || !session.test(sessionId)
    || (job.session_id && job.session_id !== sessionId))) throw invalid();
  if (status === 'replied' ? typeof reply !== 'string' || !reply.trim() || reply.includes('\0') || Buffer.byteLength(reply) > 32768
    : reply != null) throw invalid();
  if (code != null && (typeof code !== 'string' || !/^[a-z_]{1,64}$/.test(code))) throw invalid();
  return { status, messageId: messageId ?? null, sessionId: sessionId ?? job.session_id, reply: reply ?? null, code: code ?? null };
}

async function update(tx: WeaconTransaction, id: string, grantId: string, data: Record<string, unknown>) {
  if (typeof data.id !== 'string' || !uuid.test(data.id) || typeof data.leaseId !== 'string' || !uuid.test(data.leaseId)) throw invalid();
  const job = await tx.queryOne<Job>(`SELECT *, lease_until <= UTC_TIMESTAMP(3) AS expired
    FROM weacon_orca_jobs WHERE connector_id = ? AND grant_id = ? AND approval_id = ? AND lease_id = ? FOR UPDATE`,
  [id, grantId, data.id, data.leaseId]);
  if (!job) throw lost();
  if (data.operation === 'renew') {
    if (job.finished_at || job.expired || !orchestratorQueueReady() || !await authorized(job, tx)) throw lost();
    const result = await tx.execute(`UPDATE weacon_orca_jobs SET lease_until = ${lease}
      WHERE approval_id = ? AND lease_until > UTC_TIMESTAMP(3)`, [data.id]);
    if (!result.affectedRows) throw lost();
    return {};
  }
  const report = resultFor(job, data);
  if (job.finished_at) {
    if (job.status !== report.status || job.reply !== report.reply || job.message_id !== report.messageId
      || job.session_id !== report.sessionId || job.result_code !== report.code) throw lost();
    return {};
  }
  if (job.expired || !await authorized(job, tx)) throw lost();
  const result = await tx.execute(`UPDATE weacon_orca_jobs SET status = ?, message_id = ?, session_id = ?,
      reply = ?, result_code = ?, lease_until = ${lease}, finished_at = IF(?, NULL, UTC_TIMESTAMP(3))
    WHERE approval_id = ? AND lease_until > UTC_TIMESTAMP(3)`,
  [report.status, report.messageId, report.sessionId, report.reply, report.code, report.status === 'accepted', data.id]);
  if (!result.affectedRows) throw lost();
  return {};
}

export async function receiveOrcaOperation(token: string, data: Record<string, unknown>) {
  if (!data || typeof data !== 'object') throw invalid();
  const { operation, grantId } = data;
  if (!await orcaDispatchSchemaAvailable()) throw new OrcaError('请先升级 Weacon 平台', 503);
  return withWeaconTransaction(async tx => {
    const bot = await tx.queryOne<{ id: string; grantId: string | null }>(
      `SELECT c.id, r.grant_id AS grantId FROM weacon_orca_connectors c
         JOIN weacon_team_members m ON m.id = c.owner_member_id AND m.team_id = c.team_id
         JOIN weacon_teams t ON t.id = c.team_id
         LEFT JOIN weacon_orca_receivers r ON r.connector_id = c.id
        WHERE c.worker_hash = ? AND t.archived_at IS NULL AND m.role IN ('admin','member') FOR UPDATE`,
      [createHash('sha256').update(token).digest('hex')]);
    if (!bot) throw new OrcaError('连接已失效', 401);
    if (operation === 'enable') {
      // Only Platform issues generations. Re-enabling must never revive an
      // approved instruction from a previously revoked workspace.
      const fresh = randomUUID();
      await tx.execute(`INSERT INTO weacon_orca_receivers (connector_id, grant_id, last_poll_at)
        VALUES (?, ?, UTC_TIMESTAMP(3))
        ON DUPLICATE KEY UPDATE grant_id = ?, last_poll_at = UTC_TIMESTAMP(3)`, [bot.id, fresh, fresh]);
      return { grantId: fresh };
    }
    if (typeof grantId !== 'string' || !uuid.test(grantId)) throw invalid();
    if (operation === 'disable' && !bot.grantId) return {};
    if (bot.grantId !== grantId) throw new OrcaError('接单授权已变更，请检查此连接', 403);
    if (operation === 'disable') {
      await tx.execute('DELETE FROM weacon_orca_receivers WHERE connector_id = ?', [bot.id]);
      return {};
    }
    if (operation === 'renew' || operation === 'poll') {
      await tx.execute('UPDATE weacon_orca_receivers SET last_poll_at = UTC_TIMESTAMP(3) WHERE connector_id = ?', [bot.id]);
    }
    if (operation === 'poll') return poll(tx, bot.id, grantId);
    if (operation === 'renew' || operation === 'report') return update(tx, bot.id, grantId, data);
    throw invalid();
  }, { isolationLevel: 'READ COMMITTED' });
}
