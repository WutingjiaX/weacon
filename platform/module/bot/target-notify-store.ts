import 'server-only';
import { createHash, randomUUID } from 'node:crypto';
import { executeWeacon, queryWeaconRows, queryOneWeaconRow, withWeaconTransaction } from '../rds';
import { ensureTargetNotifySchema, targetNotifySchemaAvailable } from '../rds/schema';
import { TargetNotifyError, targetNotifyStatus, type TargetNotifyInput } from './notify-target';

interface RequestRow { id: string; request_hash: string; agent_id: string }
interface DeliveryRow { target_email: string; status: string; message_id: string | null; last_error: string | null }
export interface TargetNotifyJob {
  id: string; sender_sso_id: string; agent_id: string; event_id: string; target_email: string;
  open_id: string; card_json: string; attempts: number; lease_token: string;
}
export const requestHash = (input: TargetNotifyInput) => createHash('sha256').update(JSON.stringify(input)).digest('hex');
export const recipientKey = (eventId: string, email: string, sender: string) => createHash('sha256').update(`${sender}:${eventId}:${email}`).digest('hex').slice(0, 40);

export async function getTargetNotifyReceipt(owner: string, agentId: string, eventId: string) {
  await ensureTargetNotifySchema();
  const request = await queryOneWeaconRow<RequestRow>(`SELECT id, request_hash, agent_id FROM weacon_agent_notify_requests
    WHERE sender_sso_id = ? AND event_id = ?`, [owner, eventId]);
  if (!request || request.agent_id !== agentId) throw new TargetNotifyError(404, 'NOTIFY_NOT_FOUND', '通知记录不存在');
  const rows = await queryWeaconRows<DeliveryRow>(`SELECT d.target_email,
    CASE WHEN d.status IN ('pending', 'sending') AND r.expires_at <= UTC_TIMESTAMP(3)
      AND (d.lease_expires_at IS NULL OR d.lease_expires_at <= UTC_TIMESTAMP(3)) THEN 'expired' ELSE d.status END AS status,
    d.message_id, d.last_error FROM weacon_agent_notify_deliveries d
    JOIN weacon_agent_notify_requests r ON r.id = d.request_id WHERE d.request_id = ? ORDER BY d.target_email`, [request.id]);
  if (!rows.length) throw new TargetNotifyError(404, 'NOTIFY_NOT_FOUND', '通知记录已过期或不存在');
  return { ok: true as const, eventId, status: targetNotifyStatus(rows.map((r) => r.status)), results: rows.map((row) => ({
    email: row.target_email, status: row.status, ...(row.message_id ? { messageId: row.message_id } : {}),
    ...(row.last_error ? { error: row.last_error } : {}),
  })) };
}
export async function existingTargetNotify(owner: string, agentId: string, input: TargetNotifyInput) {
  const row = await queryOneWeaconRow<RequestRow>(`SELECT id, request_hash, agent_id FROM weacon_agent_notify_requests
    WHERE sender_sso_id = ? AND event_id = ?`, [owner, input.eventId]);
  if (!row) return null;
  if (row.agent_id !== agentId || row.request_hash !== requestHash(input)) throw new TargetNotifyError(409, 'NOTIFY_EVENT_CONFLICT', '同一 eventId 不能改变通知内容、收件人或开发机');
  return getTargetNotifyReceipt(owner, agentId, input.eventId);
}
export async function enqueueTargetNotify(owner: string, agentId: string, input: TargetNotifyInput,
  card: Record<string, unknown>, openIds: string[]) {
  await ensureTargetNotifySchema();
  const hash = requestHash(input);
  await withWeaconTransaction(async (tx) => {
    const id = randomUUID();
    await tx.execute(`INSERT INTO weacon_agent_notify_requests
      (id, sender_sso_id, agent_id, event_id, request_hash, card_json, expires_at, created_at)
      VALUES (?, ?, ?, ?, ?, ?, DATE_ADD(?, INTERVAL 10 MINUTE), UTC_TIMESTAMP(3)) ON DUPLICATE KEY UPDATE id = id`,
    [id, owner, agentId, input.eventId, hash, JSON.stringify(card), new Date(input.createdAt)]);
    const [request] = await tx.query<RequestRow>(`SELECT id, request_hash, agent_id FROM weacon_agent_notify_requests
      WHERE sender_sso_id = ? AND event_id = ? FOR UPDATE`, [owner, input.eventId]);
    if (!request || request.agent_id !== agentId || request.request_hash !== hash) throw new TargetNotifyError(409, 'NOTIFY_EVENT_CONFLICT', '同一 eventId 不能改变通知内容、收件人或开发机');
    for (let index = 0; index < input.targetUsersEmail.length; index++) {
      await tx.execute(`INSERT INTO weacon_agent_notify_deliveries (id, request_id, target_email, open_id, next_attempt_at, updated_at)
        VALUES (?, ?, ?, ?, UTC_TIMESTAMP(3), UTC_TIMESTAMP(3)) ON DUPLICATE KEY UPDATE id = id`, [randomUUID(), request.id, input.targetUsersEmail[index], openIds[index]]);
    }
  });
  return getTargetNotifyReceipt(owner, agentId, input.eventId);
}
export async function claimTargetNotifyJobs(): Promise<TargetNotifyJob[]> {
  if (!await targetNotifySchemaAvailable()) return [];
  return withWeaconTransaction(async (tx) => {
    await tx.execute(`UPDATE weacon_agent_notify_deliveries d JOIN weacon_agent_notify_requests r ON r.id = d.request_id
      SET d.status = 'expired', d.updated_at = UTC_TIMESTAMP(3), d.lease_token = NULL, d.lease_expires_at = NULL
      WHERE d.status IN ('pending', 'sending') AND r.expires_at <= UTC_TIMESTAMP(3)
        AND (d.lease_expires_at IS NULL OR d.lease_expires_at <= UTC_TIMESTAMP(3))`);
    // Lock only mutable deliveries. Concurrent expiry joins may already hold
    // shared locks on the same immutable request, causing both workers to skip it.
    const rows = await tx.query<TargetNotifyJob>(`SELECT d.id, d.open_id, d.target_email, d.attempts,
      r.sender_sso_id, r.agent_id, r.event_id, r.card_json FROM weacon_agent_notify_deliveries d
      JOIN weacon_agent_notify_requests r ON r.id = d.request_id
      WHERE d.status IN ('pending', 'sending') AND d.next_attempt_at <= UTC_TIMESTAMP(3)
        AND (d.lease_expires_at IS NULL OR d.lease_expires_at <= UTC_TIMESTAMP(3))
        AND r.expires_at > UTC_TIMESTAMP(3)
      ORDER BY d.next_attempt_at, d.id LIMIT 5 FOR UPDATE OF d SKIP LOCKED`);
    for (const row of rows) {
      row.lease_token = randomUUID();
      row.attempts++;
      await tx.execute(`UPDATE weacon_agent_notify_deliveries SET status = 'sending', updated_at = UTC_TIMESTAMP(3), lease_token = ?,
        lease_expires_at = DATE_ADD(UTC_TIMESTAMP(3), INTERVAL 2 MINUTE), attempts = attempts + 1 WHERE id = ?`, [row.lease_token, row.id]);
    }
    return rows;
  });
}
export async function finishTargetNotify(job: TargetNotifyJob, status: 'sent' | 'pending' | 'failed', messageId?: string, error?: string) {
  await executeWeacon(`UPDATE weacon_agent_notify_deliveries SET status = ?, message_id = ?, last_error = ?, updated_at = UTC_TIMESTAMP(3),
    lease_token = NULL, lease_expires_at = NULL, next_attempt_at = DATE_ADD(UTC_TIMESTAMP(3), INTERVAL ? SECOND)
    WHERE id = ? AND lease_token = ?`, [status, messageId ?? null, error?.slice(0, 1024) ?? null,
    Math.min(60, 5 * 2 ** Math.min(job.attempts - 1, 4)), job.id, job.lease_token]);
}
export async function cleanTargetNotifyHistory(): Promise<void> {
  if (!await targetNotifySchemaAvailable()) return;
  await withWeaconTransaction(async (tx) => {
    const rows = await tx.query<{ id: string }>(`SELECT id FROM weacon_agent_notify_requests
      WHERE expires_at < DATE_SUB(UTC_TIMESTAMP(3), INTERVAL 7 DAY) LIMIT 100 FOR UPDATE SKIP LOCKED`);
    for (const row of rows) {
      await tx.execute('DELETE FROM weacon_agent_notify_deliveries WHERE request_id = ?', [row.id]);
      await tx.execute('DELETE FROM weacon_agent_notify_requests WHERE id = ?', [row.id]);
    }
  });
}
