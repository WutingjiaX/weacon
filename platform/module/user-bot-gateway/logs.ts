import 'server-only';

import { createHash, randomUUID } from 'node:crypto';
import { backgroundLogs } from '../diagnostics/background-logs';
import { sanitizeLogData } from '../diagnostics/log-data';
import { executeWeacon, queryWeaconRows, queryOneWeaconRow } from '../rds';

const RETENTION_DAYS = 14;
const CLEANUP_INTERVAL_MS = 60 * 60 * 1000;
const CLEANUP_KEY = Symbol.for('weacon.user-bot-log-last-cleanup');
const SENSITIVE_KEYS = /authorization|cookie|token|secret|signature|password|api[-_]?key|credential|session/i;
type LogGlobal = typeof globalThis & { [CLEANUP_KEY]?: number };
const logGlobal = globalThis as LogGlobal;

export type UserBotLogResult = 'started' | 'success' | 'ignored' | 'rejected' | 'retry' | 'failure' | 'timeout';

export interface UserBotLogInput {
  eventId?: string;
  traceId?: string;
  botId: number;
  botMessageId?: number | null;
  feishuMessageId?: string | null;
  feishuChatId?: string | null;
  chatType?: 'p2p' | 'group' | null;
  senderSsoId?: string | null;
  senderKind?: 'user' | 'app' | null;
  senderBotIdHash?: string | null;
  stage: string;
  eventType: string;
  result: UserBotLogResult;
  reasonCode?: string | null;
  message?: string | null;
  attempt?: number | null;
  durationMs?: number | null;
  targetTaskId?: string | null;
  targetChatId?: string | null;
  provider?: string | null;
  actionId?: string | null;
  outboxId?: number | null;
  replyMessageId?: string | null;
  holderId?: string | null;
  details?: unknown;
  error?: unknown;
}


function serialize(value: unknown): string | null {
  if (value == null) return null;
  try { return JSON.stringify(sanitizeLogData(value, SENSITIVE_KEYS)).slice(0, 200_000); }
  catch { return String(value).slice(0, 200_000); }
}

export function userBotTraceId(botId: number, feishuMessageId?: string | null, actionId?: string | null): string {
  const identity = feishuMessageId ? `message:${botId}:${feishuMessageId}`
    : actionId ? `action:${actionId}` : `bot:${botId}:${randomUUID()}`;
  return `ub:${createHash('sha256').update(identity).digest('hex')}`;
}

export async function recordUserBotLog(input: UserBotLogInput, occurredAt = new Date()): Promise<void> {
  const errorMessage = input.error instanceof Error ? input.error.message : input.error ? String(input.error) : null;
  await executeWeacon(
    `INSERT INTO weacon_user_bot_logs
      (event_id, trace_id, bot_id, bot_message_id, feishu_message_id, feishu_chat_id, chat_type,
       sender_sso_id, sender_kind, sender_bot_id_hash, stage, event_type, result, reason_code, message, attempt, duration_ms,
       target_task_id, target_chat_id, provider, action_id, outbox_id, reply_message_id,
       holder_id, release_id, details_json, error_message, occurred_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON DUPLICATE KEY UPDATE event_id = event_id`,
    [input.eventId ?? randomUUID(), input.traceId ?? userBotTraceId(input.botId, input.feishuMessageId, input.actionId),
      input.botId, input.botMessageId ?? null, input.feishuMessageId ?? null, input.feishuChatId ?? null,
      input.chatType ?? null, input.senderSsoId ?? null, input.senderKind ?? null, input.senderBotIdHash ?? null,
      input.stage.slice(0, 32), input.eventType.slice(0, 64),
      input.result, input.reasonCode?.slice(0, 64) ?? null, input.message?.slice(0, 1024) ?? null,
      input.attempt ?? null, input.durationMs == null ? null : Math.max(0, Math.trunc(input.durationMs)),
      input.targetTaskId ?? null, input.targetChatId ?? null, input.provider ?? null, input.actionId ?? null,
      input.outboxId ?? null, input.replyMessageId ?? null, input.holderId ?? null,
      process.env.WEACON_RELEASE_ID?.trim() || process.env.WEACON_RELEASE_VERSION?.trim() || null,
      serialize(input.details), errorMessage?.slice(0, 1024) ?? null, occurredAt],
  );
  const now = Date.now();
  if (!logGlobal[CLEANUP_KEY] || now - logGlobal[CLEANUP_KEY]! >= CLEANUP_INTERVAL_MS) {
    logGlobal[CLEANUP_KEY] = now;
    await executeWeacon('DELETE FROM weacon_user_bot_logs WHERE created_at < DATE_SUB(UTC_TIMESTAMP(3), INTERVAL ? DAY)', [RETENTION_DAYS]);
  }
}

export function recordUserBotLogBestEffort(input: UserBotLogInput): void {
  const occurredAt = new Date();
  backgroundLogs.enqueue(() => recordUserBotLog(input, occurredAt));
}

export interface UserBotLogSummary {
  trace_id: string; bot_id: number; app_id: string; owner_sso_id: string;
  feishu_message_id: string | null; feishu_chat_id: string | null; chat_type: string | null;
  sender_sso_id: string | null; stage: string; event_type: string; result: string;
  sender_kind: string | null; sender_bot_id_hash: string | null;
  reason_code: string | null; message: string | null; action_id: string | null;
  target_task_id: string | null; target_chat_id: string | null; provider: string | null;
  first_at: string; last_at: string; event_count: number;
}

export interface UserBotLogEvent extends UserBotLogSummary {
  id: number; attempt: number | null; duration_ms: number | null; outbox_id: number | null;
  reply_message_id: string | null; holder_id: string | null; release_id: string | null;
  details_json: string | null; error_message: string | null; occurred_at: string;
}

export async function listUserBotLogs(input: { page: number; pageSize: number; result?: string; chatType?: string; keyword?: string; from?: Date; to?: Date }) {
  const conditions: string[] = [];
  const params: unknown[] = [];
  if (input.result) { conditions.push('latest.result = ?'); params.push(input.result); }
  if (input.chatType) { conditions.push('latest.chat_type = ?'); params.push(input.chatType); }
  if (input.keyword) {
    conditions.push('(latest.feishu_message_id LIKE ? OR latest.action_id LIKE ? OR latest.target_task_id LIKE ? OR latest.target_chat_id LIKE ? OR latest.error_message LIKE ? OR latest.message LIKE ?)');
    params.push(...Array(6).fill(`%${input.keyword}%`));
  }
  if (input.from) { conditions.push('latest.occurred_at >= ?'); params.push(input.from); }
  if (input.to) { conditions.push('latest.occurred_at <= ?'); params.push(input.to); }
  const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
  const base = `FROM weacon_user_bot_logs latest
    JOIN (SELECT trace_id, MAX(id) max_id, MIN(occurred_at) first_at, MAX(occurred_at) last_at, COUNT(*) event_count
            FROM weacon_user_bot_logs GROUP BY trace_id) aggregate ON aggregate.max_id = latest.id
    JOIN weacon_user_bots bot ON bot.id = latest.bot_id ${where}`;
  const count = await queryOneWeaconRow<{ total: number }>(`SELECT COUNT(*) total ${base}`, params);
  const items = await queryWeaconRows<UserBotLogSummary>(`SELECT latest.trace_id, latest.bot_id, bot.app_id, bot.owner_sso_id,
      latest.feishu_message_id, latest.feishu_chat_id, latest.chat_type, latest.sender_sso_id,
      latest.sender_kind, latest.sender_bot_id_hash, latest.stage,
      latest.event_type, latest.result, latest.reason_code, latest.message, latest.action_id, latest.target_task_id,
      latest.target_chat_id, latest.provider, aggregate.first_at, aggregate.last_at, aggregate.event_count ${base}
      ORDER BY aggregate.last_at DESC LIMIT ? OFFSET ?`, [...params, input.pageSize, (input.page - 1) * input.pageSize]);
  return { items, total: Number(count?.total ?? 0), page: input.page, pageSize: input.pageSize };
}

export async function getUserBotLog(traceId: string): Promise<UserBotLogEvent[]> {
  return queryWeaconRows<UserBotLogEvent>(`SELECT logs.*, bot.app_id, bot.owner_sso_id,
      MIN(logs.occurred_at) OVER () first_at, MAX(logs.occurred_at) OVER () last_at,
      COUNT(*) OVER () event_count FROM weacon_user_bot_logs logs
      JOIN weacon_user_bots bot ON bot.id = logs.bot_id WHERE logs.trace_id = ? ORDER BY logs.occurred_at, logs.id`, [traceId]);
}
