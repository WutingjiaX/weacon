import 'server-only';

import { randomUUID } from 'node:crypto';
import { queryWeaconRows, queryOneWeaconRow, withWeaconTransaction } from '../rds';
import { ensureChatDeliverySchema } from '../rds/schema';

export type ChatDeliveryStatus = 'pending' | 'accepted' | 'rejected' | 'unknown';

export interface ChatDeliveryRow {
  id: number;
  owner_sso_id: string;
  chat_id: string;
  task_id: string;
  message_id: string;
  run_id: string;
  payload_hash: string;
  source_queue_id: string | null;
  resource_ids_json: string | string[];
  attempt_id: string;
  status: ChatDeliveryStatus;
  last_error: string | null;
  created_at: string;
  updated_at: string;
}

interface DeliveryIdentity {
  ownerSsoId: string;
  chatId: string;
  messageId: string;
}

export interface ReserveChatDeliveryInput extends DeliveryIdentity {
  taskId: string;
  runId: string;
  payloadHash: string;
  sourceQueueId?: string;
  resourceIds?: string[];
  /** Server-owned Chat kind snapshot; late temporary reservations must share the reset fence. */
  temporaryChat?: boolean;
}

export function chatDeliveryResourceIds(row: ChatDeliveryRow): string[] {
  const value: unknown = typeof row.resource_ids_json === 'string'
    ? JSON.parse(row.resource_ids_json) : row.resource_ids_json;
  if (!Array.isArray(value) || !value.every((id) => typeof id === 'string')) {
    throw new Error('Invalid chat delivery resource IDs');
  }
  return value;
}

/** The creator alone may dispatch; existing reservations must only be reconciled. */
export async function reserveChatDelivery(input: ReserveChatDeliveryInput): Promise<ChatDeliveryRow & { created: boolean }> {
  await ensureChatDeliverySchema();
  const attemptId = randomUUID();
  return withWeaconTransaction(async (transaction) => {
    if (input.temporaryChat) {
      // Slot -> ledger -> queue: reset takes the same slot lock before removing
      // this ledger, so a delayed preflight cannot recreate a retired receipt.
      await (await import('./temporary-chat-store')).lockCurrentTemporaryChat(transaction, input.chatId);
    }
    // The unique key serializes concurrent inserts, including the initially absent row.
    // A random attempt token avoids CLIENT_FOUND_ROWS differences between MySQL drivers.
    await transaction.execute(
      `INSERT INTO weacon_chat_message_deliveries
        (owner_sso_id, chat_id, task_id, message_id, run_id, payload_hash,
         source_queue_id, resource_ids_json, attempt_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE message_id = message_id`,
      [input.ownerSsoId, input.chatId, input.taskId, input.messageId, input.runId,
        input.payloadHash, input.sourceQueueId ?? null, JSON.stringify(input.resourceIds ?? []), attemptId],
    );
    const row = await transaction.queryOne<ChatDeliveryRow>(
      'SELECT * FROM weacon_chat_message_deliveries WHERE chat_id = ? AND message_id = ? FOR UPDATE',
      [input.chatId, input.messageId],
    );
    if (!row || row.owner_sso_id !== input.ownerSsoId || row.task_id !== input.taskId
      || row.payload_hash !== input.payloadHash || row.run_id !== input.runId
      || row.source_queue_id !== (input.sourceQueueId ?? null)
      || JSON.stringify(chatDeliveryResourceIds(row)) !== JSON.stringify(input.resourceIds ?? [])) {
      throw new Error('消息 ID 已用于不同内容或目标，请使用新的消息 ID');
    }
    const created = row.attempt_id === attemptId;
    if (created && input.sourceQueueId) {
      // Keep ledger -> queue lock order consistent with settlement. The queue
      // drainer competes for this same row, so a dispatched item cannot be stolen.
      const queued = await transaction.queryOne<{ id: number; status: string }>(
        `SELECT id, status FROM weacon_chat_message_queue
          WHERE owner_sso_id = ? AND chat_id = ? AND message_id = ? FOR UPDATE`,
        [input.ownerSsoId, input.chatId, input.sourceQueueId],
      );
      if (!queued || queued.status !== 'queued') throw new Error('该队列消息已派发或不可插入');
      await transaction.execute(
        `UPDATE weacon_chat_message_queue SET status = 'steering',
          lease_expires_at = DATE_ADD(CURRENT_TIMESTAMP(3), INTERVAL 2 MINUTE), last_error = NULL,
          payload_json = JSON_SET(payload_json, '$.steeringMessageId', ?)
          WHERE id = ? AND status = 'queued'`,
        [input.messageId, queued.id],
      );
    }
    return { ...row, created };
  });
}

export async function getChatDelivery(ownerSsoId: string, chatId: string, messageId: string): Promise<ChatDeliveryRow | null> {
  await ensureChatDeliverySchema();
  return queryOneWeaconRow<ChatDeliveryRow>(
    'SELECT * FROM weacon_chat_message_deliveries WHERE owner_sso_id = ? AND chat_id = ? AND message_id = ?',
    [ownerSsoId, chatId, messageId],
  );
}

/** Internal worker API; never expose this cross-owner listing directly over HTTP. */
export async function listUnsettledChatDeliveries(limit = 50): Promise<ChatDeliveryRow[]> {
  await ensureChatDeliverySchema();
  const boundedLimit = Math.min(500, Math.max(1, Number.isFinite(limit) ? Math.floor(limit) : 50));
  return queryWeaconRows<ChatDeliveryRow>(
    `SELECT * FROM weacon_chat_message_deliveries WHERE status IN ('pending', 'unknown')
      ORDER BY updated_at, id LIMIT ${boundedLimit}`,
  );
}

/** Receipt and queue convergence commit together; accepted is irreversible. */
export async function settleChatDelivery(input: DeliveryIdentity & {
  status: ChatDeliveryStatus;
  runId?: string;
  error?: string;
}): Promise<ChatDeliveryRow | null> {
  await ensureChatDeliverySchema();
  return withWeaconTransaction(async (transaction) => {
    const row = await transaction.queryOne<ChatDeliveryRow>(
      `SELECT * FROM weacon_chat_message_deliveries
        WHERE owner_sso_id = ? AND chat_id = ? AND message_id = ? FOR UPDATE`,
      [input.ownerSsoId, input.chatId, input.messageId],
    );
    if (!row) return null;
    if (input.runId !== undefined && row.run_id !== input.runId) throw new Error('消息目标运行已变化');
    // Stale pending/unknown replies must not overwrite a terminal acknowledgement.
    const status = row.status === 'accepted' ? 'accepted'
      : row.status === 'rejected' && input.status !== 'accepted' ? 'rejected' : input.status;
    const error = status === 'accepted' ? null
      : status === input.status ? input.error?.slice(0, 1024) ?? null : row.last_error;
    await transaction.execute(
      `UPDATE weacon_chat_message_deliveries SET status = ?, last_error = ?, updated_at = CURRENT_TIMESTAMP(3)
        WHERE id = ?`,
      [status, error, row.id],
    );
    if (row.source_queue_id && (status === 'accepted' || status === 'rejected')) {
      await transaction.execute(
        `UPDATE weacon_chat_message_queue SET status = ?, last_error = ?, lease_expires_at = NULL,
          payload_json = JSON_REMOVE(payload_json, '$.steeringMessageId')
          WHERE owner_sso_id = ? AND chat_id = ? AND message_id = ? AND status = 'steering'
            AND (JSON_UNQUOTE(JSON_EXTRACT(payload_json, '$.steeringMessageId')) = ?
              OR (JSON_EXTRACT(payload_json, '$.steeringMessageId') IS NULL AND message_id = ?))`,
        [status === 'accepted' ? 'cancelled' : 'queued', error,
          row.owner_sso_id, row.chat_id, row.source_queue_id, row.message_id, row.message_id],
      );
    }
    return { ...row, status, last_error: error };
  });
}
