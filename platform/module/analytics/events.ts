import 'server-only';

import { createHash, randomUUID } from 'node:crypto';
import { executeWeacon, queryOneWeaconRow } from '../rds';
import { createBackgroundLogQueue } from '../diagnostics/background-logs';

export type AnalyticsEventName =
  | 'page_viewed' | 'devbox_bind_started' | 'devbox_bound' | 'devbox_bind_failed'
  | 'task_create_started' | 'task_created' | 'task_create_failed' | 'task_opened'
  | 'chat_created' | 'prompt_submitted' | 'assistant_turn_completed' | 'assistant_turn_failed'
  | 'bot_push_sent' | 'bot_link_clicked' | 'bot_landing_opened'
  | 'bot_answer_submitted' | 'bot_answer_failed'
  | 'app_session_started' | 'engagement_interval_recorded'
  | 'surface_opened' | 'surface_item_selected';

export type PromptTrigger = 'user' | 'scheduled' | 'bot';

export interface AnalyticsEventInput {
  eventId?: string;
  eventName: AnalyticsEventName;
  eventSource: 'client' | 'server';
  actorSsoId?: string | null;
  visitId?: string | null;
  teamId?: number | null;
  pageName?: string | null;
  entityType?: string | null;
  entityId?: string | null;
  correlationId?: string | null;
  result?: 'success' | 'failure' | null;
  durationMs?: number | null;
  errorCode?: string | null;
  properties?: Record<string, unknown>;
}

interface BotPushRow {
  actor_sso_id: string | null;
  entity_type: string | null;
  entity_id: string | null;
  card_type: string | null;
  task_id: string | null;
}

export async function recordAnalyticsEvent(input: AnalyticsEventInput, occurredAt = new Date()): Promise<void> {
  await executeWeacon(
    `INSERT INTO weacon_analytics_events
       (event_id, event_name, event_source, environment, occurred_at,
        actor_sso_id, visit_id, team_id, page_name, entity_type, entity_id, correlation_id,
        result, duration_ms, error_code, platform_version, properties)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON DUPLICATE KEY UPDATE event_id = VALUES(event_id)`,
    [
      input.eventId ?? randomUUID(),
      input.eventName,
      input.eventSource,
      'production',
      occurredAt,
      input.actorSsoId ?? null,
      input.visitId ?? null,
      input.teamId ?? null,
      input.pageName ?? null,
      input.entityType ?? null,
      input.entityId ?? null,
      input.correlationId ?? null,
      input.result ?? null,
      input.durationMs ?? null,
      input.errorCode ?? null,
      process.env.WEACON_RELEASE_VERSION?.trim() || null,
      input.properties ? JSON.stringify(input.properties) : null,
    ],
  );
}

/** Stable UUID-shaped id for idempotent server conclusions. */
export function analyticsEventId(eventName: AnalyticsEventName, correlationId: string): string {
  const hex = createHash('sha256').update(`${eventName}:${correlationId}`).digest('hex').slice(0, 32);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20)}`;
}

interface PromptContextRow {
  actor_sso_id: string | null;
  occurred_at: string;
  is_first_turn: string | null;
  trigger: string | null;
  origin: string | null;
}

export async function findPromptContext(actionId: string): Promise<PromptContextRow | null> {
  const pending = pendingContext('prompt_submitted', actionId);
  if (pending) return {
    actor_sso_id: pending.input.actorSsoId ?? null,
    occurred_at: pending.occurredAt.toISOString(),
    is_first_turn: pending.input.properties?.is_first_turn == null ? null : String(pending.input.properties.is_first_turn),
    trigger: pending.input.properties?.trigger == null ? null : String(pending.input.properties.trigger),
    origin: pending.input.properties?.origin == null ? null : String(pending.input.properties.origin),
  };
  try {
    return await queryOneWeaconRow<PromptContextRow>(
      `SELECT actor_sso_id, occurred_at,
              JSON_UNQUOTE(JSON_EXTRACT(properties, '$.is_first_turn')) AS is_first_turn,
              JSON_UNQUOTE(JSON_EXTRACT(properties, '$.trigger')) AS trigger,
              JSON_UNQUOTE(JSON_EXTRACT(properties, '$.origin')) AS origin
         FROM weacon_analytics_events
        WHERE event_name = 'prompt_submitted' AND correlation_id = ?
        ORDER BY id DESC LIMIT 1`,
      [actionId],
    );
  } catch (error) {
    console.warn('[weacon-analytics] failed to read prompt context:', error instanceof Error ? error.message : error);
    return null;
  }
}

/** Queue mutations together so insert/confirm/delete retain their original order. */
export async function deleteAnalyticsEventBestEffort(eventId: string): Promise<void> {
  pendingContexts.delete(eventId);
  const pending = pendingWrites.get(eventId);
  if (pending) { pending.deleted = true; pending.revision += 1; return; }
  analyticsLogs.enqueue(async () => { await executeWeacon('DELETE FROM weacon_analytics_events WHERE event_id = ?', [eventId]); });
}

export async function markAnalyticsEventSucceededBestEffort(eventId: string): Promise<void> {
  const pending = pendingWrites.get(eventId);
  if (pending) { pending.succeeded = true; pending.revision += 1; return; }
  analyticsLogs.enqueue(async () => {
    await executeWeacon("UPDATE weacon_analytics_events SET result = 'success' WHERE event_id = ? AND result IS NULL", [eventId]);
  });
}

export async function findBotPush(pushId: string): Promise<BotPushRow | null> {
  const pending = pendingContext('bot_push_sent', pushId);
  if (pending) return {
    actor_sso_id: pending.input.actorSsoId ?? null,
    entity_type: pending.input.entityType ?? null,
    entity_id: pending.input.entityId ?? null,
    card_type: typeof pending.input.properties?.card_type === 'string' ? pending.input.properties.card_type : null,
    task_id: typeof pending.input.properties?.task_id === 'string' ? pending.input.properties.task_id : null,
  };
  return queryOneWeaconRow<BotPushRow>(
    `SELECT actor_sso_id, entity_type, entity_id,
            JSON_UNQUOTE(JSON_EXTRACT(properties, '$.card_type')) AS card_type,
            JSON_UNQUOTE(JSON_EXTRACT(properties, '$.task_id')) AS task_id
       FROM weacon_analytics_events
      WHERE correlation_id = ? AND event_name = 'bot_push_sent'
      ORDER BY id DESC
      LIMIT 1`,
    [pushId],
  );
}

// Prompt attribution must be available before dispatch, even while its INSERT is
// queued. Keep only low-sensitivity correlation fields, bounded in count/time.
const KEY = Symbol.for('weacon.analytics-background-logs');
interface PendingContext { input: AnalyticsEventInput; occurredAt: Date }
interface PendingWrite extends PendingContext { revision: number; deleted: boolean; succeeded: boolean }
type AnalyticsState = { queue: ReturnType<typeof createBackgroundLogQueue>; contexts: Map<string, PendingContext>; writes: Map<string, PendingWrite> };
const globals = globalThis as typeof globalThis & { [KEY]?: AnalyticsState };
const state = globals[KEY] ??= { queue: createBackgroundLogQueue(1_000), contexts: new Map(), writes: new Map() };
export const analyticsLogs = state.queue;
const pendingContexts = state.contexts;
const pendingWrites = state.writes ??= new Map();

function pendingContext(eventName: AnalyticsEventName, correlationId: string): PendingContext | undefined {
  for (const [id, entry] of pendingContexts) {
    if (Date.now() - entry.occurredAt.getTime() > 30 * 60_000) { pendingContexts.delete(id); continue; }
    if (entry.input.eventName === eventName && entry.input.correlationId === correlationId) return entry;
  }
}

export async function recordAnalyticsBestEffort(input: AnalyticsEventInput): Promise<void> {
  const snapshot = { ...input, eventId: input.eventId ?? randomUUID(), properties: input.properties ? { ...input.properties } : undefined };
  if (pendingWrites.has(snapshot.eventId)) return;
  const occurredAt = new Date();
  const context = { input: snapshot, occurredAt };
  if (input.eventName === 'prompt_submitted' || input.eventName === 'bot_push_sent') {
    pendingContexts.delete(snapshot.eventId);
    if (pendingContexts.size >= 1_000) pendingContexts.delete(pendingContexts.keys().next().value!);
    pendingContexts.set(snapshot.eventId, context);
  }
  const write: PendingWrite = { ...context, revision: 0, deleted: false, succeeded: false };
  pendingWrites.set(snapshot.eventId, write);
  const accepted = analyticsLogs.enqueue(async () => {
    try {
      if (write.deleted) return;
      let applied = write.revision;
      await recordAnalyticsEvent({ ...snapshot, result: write.succeeded && snapshot.result == null ? 'success' : snapshot.result }, occurredAt);
      // Follow-ups share the insert's queue slot, including when the queue is
      // full. A rejected prompt cannot leave a queued INSERT behind its DELETE.
      while (applied !== write.revision) {
        applied = write.revision;
        if (write.deleted) await executeWeacon('DELETE FROM weacon_analytics_events WHERE event_id = ?', [snapshot.eventId]);
        else await executeWeacon("UPDATE weacon_analytics_events SET result = 'success' WHERE event_id = ? AND result IS NULL", [snapshot.eventId]);
      }
      if (pendingContexts.get(snapshot.eventId) === context) pendingContexts.delete(snapshot.eventId);
    } finally {
      if (pendingWrites.get(snapshot.eventId) === write) pendingWrites.delete(snapshot.eventId);
    }
  });
  if (!accepted && pendingWrites.get(snapshot.eventId) === write) pendingWrites.delete(snapshot.eventId);
}
