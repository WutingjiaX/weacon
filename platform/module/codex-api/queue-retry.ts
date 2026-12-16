import 'server-only';
import { randomUUID } from 'node:crypto';
import { withWeaconTransaction } from '../rds';
import { chatSharingSchemaAvailable } from '../rds/schema';
import type { ChatMessageQueueRow } from '../tasks/chat-message-queue';

/** Keep the message identity, but never reuse a rejected transport receipt.
 * Accepted, unknown and terminal turns must retain their original action ID. */
export async function retryBusyApiQueueMessage(queueId: number, actionId: string): Promise<boolean> {
  return withWeaconTransaction(async (tx) => {
    const row = await tx.queryOne<ChatMessageQueueRow>(
      `SELECT * FROM weacon_chat_message_queue
        WHERE id = ? AND action_id = ? AND status = 'dispatching' FOR UPDATE`, [queueId, actionId],
    );
    if (!row) return false;
    const action = await tx.queryOne<{ request_payload: unknown; response_body: unknown; status: string; response_status: number | null }>(
      `SELECT request_payload, response_body, status, response_status FROM weacon_action_dispatches
        WHERE action_id = ? AND action_type = 'task-chat-send-codex' FOR UPDATE`, [actionId],
    );
    if (!action || !['failed', 'dispatching'].includes(action.status)) return false;
    const request = json(action.request_payload);
    let response = action.response_status === 400 ? json(action.response_body) : {};
    // Reverse transports persist the receipt before updating the dispatch index.
    // A still-dispatching index is retryable only with that explicit rejection.
    if (action.status === 'dispatching') {
      response = {};
      for (const table of ['weacon_reverse_actions', 'weacon_ws_actions']) {
        const receipt = await tx.queryOne<{ response_body: unknown }>(
          `SELECT response_body FROM ${table} WHERE action_id = ? AND status = 'failed' AND response_status = 400`, [actionId],
        );
        if (receipt) { response = json(receipt.response_body); break; }
      }
    }
    if (!request.codexApi || request.chatId !== row.chat_id || request.taskId !== row.task_id
      || request.operation !== 'turn' || response.ok !== false
      || typeof response.error !== 'string' || !/active turn|仍在运行|already.*running/i.test(response.error)) return false;
    const item = json(row.payload_json);
    // Bot callbacks and its existing queued card follow the new attempt too.
    const bot = item.origin === 'user-bot' ? await tx.queryOne<{ id: number }>(
      `SELECT id FROM weacon_user_bot_messages WHERE action_id = ? AND status = 'queued_chat' FOR UPDATE`, [actionId],
    ) : null;
    if (item.origin === 'user-bot' && !bot) return false;
    const nextActionId = randomUUID();
    await tx.execute(
      `UPDATE weacon_chat_message_queue SET action_id = ?, status = 'queued', lease_expires_at = NULL, last_error = ?
        WHERE id = ? AND action_id = ? AND status = 'dispatching'`,
      [nextActionId, `active-turn:${response.error}`, queueId, actionId],
    );
    if (typeof item.submittedBySsoId === 'string' && item.submittedBySsoId && await chatSharingSchemaAvailable(tx)) {
      await tx.execute(
        `UPDATE weacon_chat_message_attributions SET action_id = ?
          WHERE chat_id = ? AND message_id = ? AND actor_sso_id = ? AND action_id = ?`,
        [nextActionId, row.chat_id, row.message_id, item.submittedBySsoId, actionId],
      );
    }
    if (bot) {
      await tx.execute('UPDATE weacon_user_bot_messages SET action_id = ? WHERE id = ?', [nextActionId, bot.id]);
      await tx.execute(
        'UPDATE weacon_user_bot_outbox SET idempotency_key = ? WHERE source_message_id = ? AND idempotency_key = ?',
        [`turn:${nextActionId}`, bot.id, `turn:${actionId}`],
      );
    }
    return true;
  });
}

function json(value: unknown): Record<string, unknown> {
  if (typeof value === 'string') { try { value = JSON.parse(value); } catch { return {}; } }
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}
