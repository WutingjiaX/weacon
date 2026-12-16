import 'server-only';
import { createHash } from 'node:crypto';
import { executeWeacon, queryWeaconRows, type WeaconTransaction } from '../rds';
import { chatSharingSchemaAvailable, ensureChatSharingSchema, chatMessageOriginsSchemaAvailable, ensureChatMessageOriginsSchema } from '../rds/schema';
import { resolveMessageOrigins, type MessageOrigin, type MessageOriginReference } from './chat-message-origin';

export interface MessageActor { id: string; name: string | null; avatar: string | null }
export interface AttributionInput {
  chatId: string; messageId: string; actorSsoId: string; source: 'web' | 'cli';
  actionId?: string; content: unknown; required?: boolean;
  origin?: MessageOriginReference;
}

export async function recordMessageAttribution(input: AttributionInput, transaction?: WeaconTransaction): Promise<void> {
  if (input.origin) await ensureChatMessageOriginsSchema();
  if (input.required || input.origin) await ensureChatSharingSchema();
  else if (!await chatSharingSchemaAvailable()) return;
  const hash = createHash('sha256').update(JSON.stringify(input.content)).digest('hex');
  const execute = transaction?.execute.bind(transaction) ?? executeWeacon;
  const query = transaction?.query.bind(transaction) ?? queryWeaconRows;
  const origins = input.origin ? true : await chatMessageOriginsSchemaAvailable();
  await execute(`INSERT IGNORE INTO weacon_chat_message_attributions
    (chat_id, message_id, actor_sso_id, source, action_id, payload_hash${origins ? ', source_chat_id, source_task_id' : ''})
    VALUES (?, ?, ?, ?, ?, ?${origins ? ', ?, ?' : ''})`,
  [input.chatId, input.messageId, input.actorSsoId, input.source, input.actionId ?? null, hash,
    ...(origins ? [input.origin?.chatId ?? null, input.origin?.taskId ?? null] : [])]);
  const rows = await query<{ actor_sso_id: string; payload_hash: string; source_chat_id?: string | null; source_task_id?: string | null }>(
    `SELECT actor_sso_id, payload_hash${origins ? ', source_chat_id, source_task_id' : ''} FROM weacon_chat_message_attributions WHERE chat_id = ? AND message_id = ?`, [input.chatId, input.messageId]);
  if (rows[0]?.actor_sso_id !== input.actorSsoId || rows[0]?.payload_hash !== hash
    || origins && ((rows[0]?.source_chat_id ?? null) !== (input.origin?.chatId ?? null)
      || (rows[0]?.source_task_id ?? null) !== (input.origin?.taskId ?? null))) {
    throw new Error('消息 ID 已被其他发送者、不同来源或不同内容使用，请核对原消息');
  }
  // A confirmed busy rejection may assign a fresh transport attempt to the same queued message.
  if (input.actionId) await execute('UPDATE weacon_chat_message_attributions SET action_id = ? WHERE chat_id = ? AND message_id = ?', [input.actionId, input.chatId, input.messageId]);
}

export async function verifiedSourceMessageId(
  source: { chatId: string; messageId: string; actionId: string } | undefined, transaction?: WeaconTransaction,
): Promise<string | null> {
  if (!source || !await chatSharingSchemaAvailable(transaction)) return null;
  const query = transaction?.query.bind(transaction) ?? queryWeaconRows;
  const rows = await query<{ message_id: string }>(
    'SELECT message_id FROM weacon_chat_message_attributions WHERE chat_id = ? AND message_id = ? AND action_id = ?',
    [source.chatId, source.messageId, source.actionId],
  );
  return rows[0]?.message_id ?? null;
}

export async function deleteChatMessageMetadata(transaction: WeaconTransaction, target: { chatId: string } | { taskId: string }): Promise<void> {
  if (!await chatSharingSchemaAvailable()) return;
  const where = 'chatId' in target ? 'chat_id = ?' : 'chat_id IN (SELECT chat_id FROM weacon_task_chats WHERE task_id = ?)';
  const id = 'chatId' in target ? target.chatId : target.taskId;
  await transaction.execute(`DELETE FROM weacon_chat_message_attributions WHERE ${where}`, [id]);
  await transaction.execute(`DELETE FROM weacon_chat_operation_requests WHERE ${where} AND operation <> 'create'`, [id]);
}

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function messageIds(value: Record<string, unknown>): string[] {
  const item = object(object(value.params).item);
  return [value.messageId, value.weaconMessageId, value.clientMessageId, value.clientUserMessageId, item.clientMessageId, item.clientUserMessageId, item.clientId, item.client_id]
    .filter((id): id is string => typeof id === 'string' && id.length > 0);
}

function stripActor(value: unknown): unknown {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
  const { weaconActor: _untrustedActor, weaconOrigin: _untrustedOrigin, ...event } = value as Record<string, unknown>;
  return event;
}

export async function messageActor(chatId: string, messageId: string): Promise<MessageActor | undefined> {
  const events = await attributeChatEvents(chatId, [{ stage: 'message-accepted', payload: { messageId } }]);
  return (events[0].payload as { actor?: MessageActor }).actor;
}

/** Only explicit client IDs correlate actors. Text, timestamps and turn counts never do. */
export function stripChatEventActors<T>(events: T[]): T[] {
  // Actor claims inside provider JSONL/callback payloads are never authoritative.
  return events.map((raw) => {
    const row = object(raw), { actor: _untrustedActor, origin: _untrustedOrigin, ...payload } = object(row.payload);
    return { ...row, payload: { ...payload,
      ...(payload.event ? { event: stripActor(payload.event) } : {}),
      ...(Array.isArray(payload.events) ? { events: payload.events.map(stripActor) } : {}) } } as T;
  });
}

export async function attributeChatEvents<T>(chatId: string, events: T[], viewerSsoId?: string): Promise<T[]> {
  events = stripChatEventActors(events);
  const ids = new Set<string>();
  const actionIds = new Set<string>();
  for (const raw of events) {
    const row = object(raw), payload = object(row.payload);
    messageIds(payload).forEach((id) => ids.add(id));
    if (row.stage === 'started' && typeof row.actionId === 'string') actionIds.add(row.actionId);
    for (const event of [payload.event, ...(Array.isArray(payload.events) ? payload.events : [])]) messageIds(object(event)).forEach((id) => ids.add(id));
  }
  if ((!ids.size && !actionIds.size) || !await chatSharingSchemaAvailable().catch(() => false)) return events;
  const actors = new Map<string, MessageActor>();
  const origins = new Map<string, MessageOrigin>();
  const originSchema = await chatMessageOriginsSchemaAvailable().catch(() => false);
  const all = [...ids, ...actionIds];
  for (let offset = 0; offset < all.length; offset += 200) {
    const batch = all.slice(offset, offset + 200), placeholders = batch.map(() => '?').join(',');
    const rows = await queryWeaconRows<{ message_id: string; action_id: string | null; actor_sso_id: string; name: string | null; avatar: string | null; source_chat_id?: string | null; source_task_id?: string | null }>(
      `SELECT attribution.message_id, attribution.action_id, attribution.actor_sso_id, users.name, users.avatar
         ${originSchema ? ', attribution.source_chat_id, attribution.source_task_id' : ''}
         FROM weacon_chat_message_attributions attribution LEFT JOIN weacon_users users ON users.sso_id = attribution.actor_sso_id
        WHERE attribution.chat_id = ? AND (attribution.message_id IN (${placeholders}) OR attribution.action_id IN (${placeholders}))`, [chatId, ...batch, ...batch]).catch(() => null);
    if (!rows) return events; // Avatar metadata must not hide the native transcript.
    const resolved = await resolveMessageOrigins(rows.flatMap((row) => row.source_chat_id && row.source_task_id
      ? [{ chatId: row.source_chat_id, taskId: row.source_task_id }] : []), viewerSsoId);
    for (const row of rows) {
      const actor = { id: row.actor_sso_id, name: row.name, avatar: row.avatar };
      actors.set(row.message_id, actor);
      if (row.action_id) actors.set(`action:${row.action_id}`, actor);
      const origin = row.source_chat_id ? resolved.get(row.source_chat_id) : undefined;
      if (origin) {
        origins.set(row.message_id, origin);
        if (row.action_id) origins.set(`action:${row.action_id}`, origin);
      }
    }
  }
  const actorOf = (record: Record<string, unknown>) => messageIds(record).map((id) => actors.get(id)).find(Boolean);
  const originOf = (record: Record<string, unknown>) => messageIds(record).map((id) => origins.get(id)).find(Boolean);
  return events.map((raw) => {
    const row = object(raw), payload = object(row.payload);
    const actor = actorOf(payload) ?? (row.stage === 'started' ? actors.get(`action:${row.actionId}`) : undefined);
    const origin = originOf(payload) ?? (row.stage === 'started' ? origins.get(`action:${row.actionId}`) : undefined);
    const decorate = (value: unknown) => {
      const event = object(value), eventActor = actorOf(event);
      const eventOrigin = originOf(event);
      return eventActor || eventOrigin ? { ...event, ...(eventActor ? { weaconActor: eventActor } : {}), ...(eventOrigin ? { weaconOrigin: eventOrigin } : {}) } : value;
    };
    return { ...row, payload: { ...payload, ...(actor ? { actor } : {}), ...(origin ? { origin } : {}),
      ...(payload.event ? { event: decorate(payload.event) } : {}),
      ...(Array.isArray(payload.events) ? { events: payload.events.map(decorate) } : {}) } } as T;
  });
}
