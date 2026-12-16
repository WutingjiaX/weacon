import 'server-only';

import { createHmac, randomUUID } from 'node:crypto';
import { executeWeacon, queryOneWeaconRow, withWeaconTransaction } from '../rds';
import { decryptBotSecret, encryptBotSecret } from '../user-bots/credentials';
import { parseNotifyFormAnswers, parseNotifyFormSchema, resolveNotifyFormCardAction, type NotifyFormAction, type NotifyFormAnswer, type NotifyFormSchema, type NotifyFormCardAction } from '../bot/notify-form';
import { safeWebhookUrl, postWebhook, type WebhookEndpoint } from './notify-webhook-http';

interface Target { ownerSsoId: string; url: string; secret: string }
interface Invocation { invocation_id: string; interaction_id: string; action_key: string; owner_sso_id: string; target_id: string; payload_encrypted: string; status: string; attempt_count: number; bot_id: number; message_id: string }
const DIRECT_URL_TARGET = '@direct-url'; // Reserved: cannot collide with a valid legacy targetId.

function invocationStatus(row: Pick<Invocation, 'target_id'>, status: string): string {
  // Every direct-URL state is outside the old worker's claim and recovery predicates.
  return row.target_id === DIRECT_URL_TARGET ? `url_${status}` : status;
}

function invocationStage(row: Pick<Invocation, 'status'>): string {
  return row.status.startsWith('url_') ? row.status.slice(4) : row.status;
}

function targets(): Record<string, Target> {
  const raw = process.env.WEACON_NOTIFY_WEBHOOK_TARGETS?.trim();
  if (!raw) return {};
  const parsed = JSON.parse(raw) as Record<string, Target>;
  return parsed;
}

async function safeTarget(ownerSsoId: string, targetId: string): Promise<Target & WebhookEndpoint> {
  const target = targets()[targetId];
  if (!target || target.ownerSsoId !== ownerSsoId) throw new Error('webhook target is unavailable for this owner');
  if (typeof target.url !== 'string' || typeof target.secret !== 'string' || target.secret.length < 16) throw new Error('webhook target configuration is invalid');
  return { ...target, ...await safeWebhookUrl(target.url) };
}

export function resolveNotifyWebhookUrl(action: Extract<NotifyFormAction, { type: 'webhook' }>, schema: NotifyFormSchema,
  answers: Record<string, NotifyFormAnswer>): string {
  if (!action.url) throw new Error('direct webhook URL is required');
  const url = new URL(action.url);
  for (const [key, template] of Object.entries(action.query ?? {})) {
    const value = template.replace(/\{\{([A-Za-z][A-Za-z0-9_]*)\.(value|label)\}\}/g, (_match, fieldKey: string, mode: string) => {
      const field = schema.fields.find((item) => item.key === fieldKey);
      const answer = answers[fieldKey];
      if (!field || answer === undefined) throw new Error(`webhook query field ${fieldKey} is missing`);
      const values = Array.isArray(answer) ? answer : [answer];
      return values.map((item) => mode === 'label' ? field.options?.find((option) => option.value === item)?.label ?? item : item).join(', ');
    });
    url.searchParams.set(key, value);
  }
  if (url.toString().length > 16_000) throw new Error('resolved webhook URL exceeds 16 KiB');
  return url.toString();
}

export async function invokeNotifyWebhookTarget(input: {
  ownerSsoId: string;
  targetId: string;
  eventId: string;
  payload: Record<string, unknown>;
}): Promise<void> {
  const target = await safeTarget(input.ownerSsoId, input.targetId);
  const body = JSON.stringify(input.payload);
  const timestamp = Math.floor(Date.now() / 1000).toString();
  const signature = createHmac('sha256', target.secret).update(`${timestamp}.${body}`).digest('hex');
  const status = await postWebhook(target, body, {
    'content-type': 'application/json',
    'x-weacon-event-id': input.eventId,
    'x-weacon-timestamp': timestamp,
    'x-weacon-signature': `v1=${signature}`,
  });
  if (status < 200 || status >= 300) throw new Error(`webhook returned HTTP ${status}`);
}

function rawFormValue(raw: unknown): Record<string, unknown> | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const root = raw as Record<string, unknown>;
  const event = root.event && typeof root.event === 'object' ? eventObject(root.event) : root;
  const action = event.action && typeof event.action === 'object' ? eventObject(event.action) : event;
  const value = action.form_value ?? action.formValue;
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}
function eventObject(value: object): Record<string, unknown> { return value as Record<string, unknown>; }

export async function enqueueNotifyWebhook(input: { botId: number; messageId: string; chatId: string; operatorOpenId: string; ownerOpenId?: string; actionIdentity: NotifyFormCardAction | null; rawEvent: unknown }): Promise<'queued' | 'duplicate' | 'missing' | 'invalid'> {
  const row = await queryOneWeaconRow<{ interaction_id: string; target_group_id: string; owner_sso_id: string; operator_open_id: string; schema_encrypted: string; chat_id: string; task_id: string }>(
    `SELECT interaction_id, target_group_id, owner_sso_id, operator_open_id, schema_encrypted, chat_id, task_id
       FROM weacon_notify_form_interactions WHERE bot_id = ? AND message_id = ? AND expires_at > CURRENT_TIMESTAMP(3)`, [input.botId, input.messageId]);
  if (!row || row.target_group_id !== input.chatId) return 'missing';
  const schema = parseNotifyFormSchema(JSON.parse(decryptBotSecret(row.schema_encrypted)));
  if (!input.actionIdentity) return 'invalid';
  const action = resolveNotifyFormCardAction(schema, input.actionIdentity, 'webhook') as Extract<NotifyFormAction, { type: 'webhook' }> | null;
  if (!action) return 'invalid';
  // Direct URLs introduce arbitrary outbound destinations: only the Bot owner may activate them.
  if (action.url && (!input.ownerOpenId || input.operatorOpenId !== input.ownerOpenId)) return 'invalid';
  const answers = action.includeForm || action.query ? parseNotifyFormAnswers(rawFormValue(input.rawEvent), schema, { skipRequired: true }) : {};
  if (!answers) return 'invalid';
  let directUrl: string | undefined;
  if (action.url) {
    try { directUrl = resolveNotifyWebhookUrl(action, schema, answers); } catch { return 'invalid'; }
    await safeWebhookUrl(directUrl, true);
  } else {
    await safeTarget(row.owner_sso_id, action.targetId!);
  }
  const invocationId = randomUUID();
  const payload = { event: 'weacon.card.action', eventId: invocationId,
    action: { key: action.key, label: action.label }, context: { interactionId: row.interaction_id, chatId: row.chat_id, taskId: row.task_id },
    form: action.includeForm ? answers : {}, operator: { openId: input.operatorOpenId } };
  // Both the rendered URL and body are encrypted and frozen before the first delivery attempt.
  const snapshot = directUrl ? { version: 1, url: directUrl, body: JSON.stringify(payload) } : payload;
  const result = await executeWeacon(`INSERT IGNORE INTO weacon_notify_webhook_invocations
    (invocation_id, interaction_id, action_key, owner_sso_id, target_id, payload_encrypted, status, next_attempt_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP(3))`, [invocationId, row.interaction_id, action.key, row.owner_sso_id,
    directUrl ? DIRECT_URL_TARGET : action.targetId, encryptBotSecret(JSON.stringify(snapshot)), directUrl ? 'url_queued' : 'queued']);
  if (result.affectedRows === 1) {
    await executeWeacon(`UPDATE weacon_notify_form_interactions SET operator_open_id = ? WHERE interaction_id = ?`,
      [input.operatorOpenId, row.interaction_id]);
    return 'queued';
  }
  return 'duplicate';
}

export async function processNotifyWebhooks(
  botIds: number[],
  updateCard: (input: { botId: number; messageId: string; message: string }) => Promise<void>,
  limit = 10,
): Promise<number> {
  const activeBotIds = [...new Set(botIds.filter((id) => Number.isSafeInteger(id) && id > 0))];
  if (activeBotIds.length === 0) return 0;
  const placeholders = activeBotIds.map(() => '?').join(',');
  const rows = await withWeaconTransaction(async (transaction) => {
    await transaction.execute(`UPDATE weacon_notify_webhook_invocations
      SET status = CASE
            WHEN status = 'delivering' THEN 'queued'
            WHEN status = 'url_delivering' THEN 'url_queued'
            WHEN status = 'url_updating_card' AND completed_at IS NULL THEN 'url_delivered'
            WHEN status = 'url_updating_card' THEN 'url_failed'
            WHEN completed_at IS NULL THEN 'delivered'
            ELSE 'failed'
          END,
          next_attempt_at = CURRENT_TIMESTAMP(3)
      WHERE (status IN ('delivering','updating_card') OR status IN ('url_delivering','url_updating_card'))
        AND updated_at < DATE_SUB(CURRENT_TIMESTAMP(3), INTERVAL 5 MINUTE)`);
    const claimed = await transaction.query<Invocation>(`SELECT invocation.*, interaction.bot_id, interaction.message_id
      FROM weacon_notify_webhook_invocations invocation
      JOIN weacon_notify_form_interactions interaction ON interaction.interaction_id = invocation.interaction_id
      WHERE interaction.bot_id IN (${placeholders})
        AND invocation.status IN ('queued','delivered','failed','url_queued','url_delivered','url_failed')
        AND (invocation.next_attempt_at IS NULL OR invocation.next_attempt_at <= CURRENT_TIMESTAMP(3))
      ORDER BY invocation.created_at LIMIT ${Math.max(1, Math.min(20, Math.trunc(limit)))} FOR UPDATE SKIP LOCKED`,
    activeBotIds);
    for (const row of claimed) await transaction.execute(`UPDATE weacon_notify_webhook_invocations SET status = ?, attempt_count = attempt_count + 1 WHERE invocation_id = ?`, [invocationStatus(row, invocationStage(row) === 'queued' ? 'delivering' : 'updating_card'), row.invocation_id]);
    return claimed;
  });
  await Promise.all(rows.map(async (row) => {
    const stage = invocationStage(row);
    let delivered = stage === 'delivered';
    const terminalFailure = stage === 'failed';
    try {
      if (stage === 'failed') {
        await updateCard({ botId: row.bot_id, messageId: row.message_id, message: '❌ Webhook 发送失败，请联系配置维护者检查目标服务。' });
        await executeWeacon(`UPDATE weacon_notify_webhook_invocations SET status = ?, next_attempt_at = NULL WHERE invocation_id = ?`, [invocationStatus(row, 'failed_done'), row.invocation_id]);
        return;
      }
      if (!delivered) {
        let body = decryptBotSecret(row.payload_encrypted);
        let target: WebhookEndpoint;
        let secret: string | undefined;
        if (row.target_id === DIRECT_URL_TARGET) {
          const snapshot = JSON.parse(body) as { version?: unknown; url?: unknown; body?: unknown };
          if (snapshot.version !== 1 || typeof snapshot.url !== 'string' || typeof snapshot.body !== 'string') throw new Error('invalid direct webhook snapshot');
          target = await safeWebhookUrl(snapshot.url, true);
          body = snapshot.body;
        } else {
          const legacy = await safeTarget(row.owner_sso_id, row.target_id);
          target = legacy;
          secret = legacy.secret;
        }
        const timestamp = Math.floor(Date.now() / 1000).toString();
        const signature = secret ? createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex') : null;
        const responseStatus = await postWebhook(target, body,
          { 'content-type': 'application/json', 'x-weacon-event-id': row.invocation_id, 'x-weacon-timestamp': timestamp,
            ...(signature ? { 'x-weacon-signature': `v1=${signature}` } : {}) });
        if (responseStatus < 200 || responseStatus >= 300) {
          if ((responseStatus >= 300 && responseStatus < 500) && ![408, 429].includes(responseStatus)) {
            await executeWeacon(`UPDATE weacon_notify_webhook_invocations SET status = ?, response_status = ?,
            next_attempt_at = CURRENT_TIMESTAMP(3), last_error = ?, completed_at = CURRENT_TIMESTAMP(3) WHERE invocation_id = ?`,
            [invocationStatus(row, 'failed'), responseStatus, `webhook returned HTTP ${responseStatus}`, row.invocation_id]);
            return;
          }
          throw new Error(`webhook returned HTTP ${responseStatus}`);
        }
        await executeWeacon(`UPDATE weacon_notify_webhook_invocations SET status = ?, response_status = ?, next_attempt_at = CURRENT_TIMESTAMP(3), last_error = NULL WHERE invocation_id = ?`, [invocationStatus(row, 'delivered'), responseStatus, row.invocation_id]);
        delivered = true;
      }
      await updateCard({ botId: row.bot_id, messageId: row.message_id, message: '✅ Webhook 已发送成功。' });
      await executeWeacon(`UPDATE weacon_notify_webhook_invocations SET status = ?, completed_at = CURRENT_TIMESTAMP(3), next_attempt_at = NULL WHERE invocation_id = ?`, [invocationStatus(row, 'succeeded'), row.invocation_id]);
    } catch (error) {
      if (!delivered && row.attempt_count >= 5) {
        await executeWeacon(`UPDATE weacon_notify_webhook_invocations SET status = ?, next_attempt_at = CURRENT_TIMESTAMP(3),
          last_error = ?, completed_at = CURRENT_TIMESTAMP(3) WHERE invocation_id = ?`,
        [invocationStatus(row, 'failed'), (error instanceof Error ? error.message : String(error)).slice(0, 1024), row.invocation_id]);
        return;
      }
      await executeWeacon(`UPDATE weacon_notify_webhook_invocations SET status = ?, next_attempt_at = DATE_ADD(CURRENT_TIMESTAMP(3), INTERVAL 10 SECOND), last_error = ? WHERE invocation_id = ?`,
      [invocationStatus(row, delivered ? 'delivered' : terminalFailure ? 'failed' : 'queued'), (error instanceof Error ? error.message : String(error)).slice(0, 1024), row.invocation_id]);
    }
  }));
  return rows.length;
}
