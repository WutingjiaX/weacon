import 'server-only';
import { selectRows } from './rds';

const DAY_MS = 86_400_000;
const OFFSET = 8 * 3600_000;
export const REPORT_DAYS = [3, 7, 14, 30] as const;
export type ReportDays = (typeof REPORT_DAYS)[number];

interface CountRow { event_name: string; events: number | string; users: number | string }
interface DailyRow { day: string | Date; active_users: number | string; sessions: number | string; prompts: number | string; completed: number | string; failed: number | string; engagement_ms: number | string }
interface UserRow { actor_sso_id: string; name: string | null; email: string | null; avatar: string | null; active_days: number | string; sessions: number | string; prompts: number | string; completed: number | string; failed: number | string; engagement_ms: number | string; last_seen_at: string | Date }
interface UserDailyRow { actor_sso_id: string; day: string | Date; prompts: number | string; engagement_ms: number | string }
interface ModuleRow { page_name: string; entries: number | string; users: number | string; engagement_ms: number | string }
interface BotRow { sent: number | string; clicked: number | string; landed: number | string }
interface AgentUsageRow { provider: string; actor_sso_id: string; name: string | null; email: string | null; prompts: number | string; chats: number | string }
interface UserBotSummaryRow { received: number | string; private_messages: number | string; group_mentions: number | string; accepted: number | string; succeeded: number | string; failed: number | string; active_bots: number | string; active_senders: number | string; average_latency_ms: number | string | null }
interface UserBotDailyRow { day: string | Date; private_messages: number | string; group_mentions: number | string; succeeded: number | string; failed: number | string }
interface UserBotStatusRow { status: string; messages: number | string }
interface UserBotReasonRow { reason: string; messages: number | string }
interface UserBotMessageRow { id: number | string; owner_sso_id: string; owner_name: string | null; sender_sso_id: string | null; chat_type: string | null; mentioned_bot: number | boolean | null; message_type: string; ingress_result: string | null; ingress_reason: string | null; status: string; target_task_id: string | null; target_chat_id: string | null; error: string | null; created_at: string | Date; completed_at: string | Date | null }
export interface UserBotRecord { id: number; ownerSsoId: string; ownerName: string; senderSsoId: string; chatType: string; mentionedBot: boolean; messageType: string; ingressResult: string; ingressReason: string; status: string; targetTaskId: string; targetChatId: string; error: string; createdAt: string; completedAt: string | null }

export interface DashboardReport {
  days: ReportDays;
  selectedDate: string | null;
  from: string;
  to: string;
  generatedAt: string;
  summary: { activeUsers: number; sessions: number; prompts: number; completed: number; failed: number; completionRate: number | null; engagementMs: number };
  bot: { sent: number; clicked: number; landed: number; ctr: number | null; effectiveCtr: number | null };
  daily: Array<{ date: string; activeUsers: number; sessions: number; prompts: number; completed: number; failed: number; engagementMs: number }>;
  events: Array<{ name: string; events: number; users: number }>;
  users: Array<{ ssoId: string; name: string; email: string; avatar: string; activeDays: number; sessions: number; prompts: number; completed: number; failed: number; engagementMs: number; lastSeenAt: string }>;
  userDaily: Array<{ ssoId: string; date: string; prompts: number; engagementMs: number }>;
  modules: Array<{ name: string; entries: number; users: number; engagementMs: number }>;
  agentUsers: Array<{ provider: string; ssoId: string; name: string; email: string; prompts: number; chats: number }>;
  userBot: {
    received: number; privateMessages: number; groupMentions: number; accepted: number; succeeded: number; failed: number;
    successRate: number | null; activeBots: number; activeSenders: number; averageLatencyMs: number | null;
    daily: Array<{ date: string; privateMessages: number; groupMentions: number; succeeded: number; failed: number }>;
    statuses: Array<{ status: string; messages: number }>;
    reasons: Array<{ reason: string; messages: number }>;
  };
}

function bounds(days: number, selectedDate?: string) {
  if (selectedDate) {
    const [year, month, day] = selectedDate.split('-').map(Number);
    const from = new Date(Date.UTC(year, month - 1, day) - OFFSET);
    return { from, to: new Date(from.getTime() + DAY_MS - 1) };
  }
  const now = Date.now();
  const local = new Date(now + OFFSET);
  const today = Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate()) - OFFSET;
  return { from: new Date(today - (days - 1) * DAY_MS), to: new Date(now) };
}

const n = (value: number | string | null | undefined) => Number(value) || 0;
const iso = (value: string | Date) => new Date(value).toISOString();

export async function getDashboardReport(days: ReportDays, selectedDate?: string): Promise<DashboardReport> {
  const { from, to } = bounds(days, selectedDate);
  const params = ['production', from, to];
  const [eventRows, dailyRows, userRows, userDailyRows, moduleRows, botRows, agentUsageRows, userBotSummaryRows, userBotDailyRows, userBotStatusRows, userBotReasonRows] = await Promise.all([
    selectRows<CountRow>(`SELECT event_name, COUNT(*) AS events, COUNT(DISTINCT actor_sso_id) AS users
      FROM weacon_analytics_events WHERE environment = ? AND occurred_at >= ? AND occurred_at <= ?
      GROUP BY event_name ORDER BY events DESC`, params),
    selectRows<DailyRow>(`SELECT DATE(CONVERT_TZ(occurred_at, '+00:00', '+08:00')) AS day,
      COUNT(DISTINCT actor_sso_id) AS active_users,
      SUM(event_name = 'app_session_started') AS sessions,
      SUM(event_name = 'prompt_submitted') AS prompts,
      SUM(event_name = 'assistant_turn_completed') AS completed,
      SUM(event_name = 'assistant_turn_failed') AS failed,
      SUM(CASE WHEN event_name = 'engagement_interval_recorded' THEN COALESCE(duration_ms, 0) ELSE 0 END) AS engagement_ms
      FROM weacon_analytics_events WHERE environment = ? AND occurred_at >= ? AND occurred_at <= ?
      GROUP BY day ORDER BY day`, params),
    selectRows<UserRow>(`SELECT e.actor_sso_id, MAX(u.name) AS name, MAX(u.email) AS email, MAX(u.avatar) AS avatar,
      COUNT(DISTINCT DATE(CONVERT_TZ(e.occurred_at, '+00:00', '+08:00'))) AS active_days,
      SUM(e.event_name = 'app_session_started') AS sessions,
      SUM(e.event_name = 'prompt_submitted') AS prompts,
      SUM(e.event_name = 'assistant_turn_completed') AS completed,
      SUM(e.event_name = 'assistant_turn_failed') AS failed,
      SUM(CASE WHEN e.event_name = 'engagement_interval_recorded' THEN COALESCE(e.duration_ms, 0) ELSE 0 END) AS engagement_ms,
      MAX(e.occurred_at) AS last_seen_at
      FROM weacon_analytics_events e LEFT JOIN weacon_users u ON u.sso_id = e.actor_sso_id
      WHERE e.environment = ? AND e.occurred_at >= ? AND e.occurred_at <= ? AND e.actor_sso_id IS NOT NULL
      GROUP BY e.actor_sso_id ORDER BY engagement_ms DESC, prompts DESC LIMIT 100`, params),
    selectRows<UserDailyRow>(`SELECT actor_sso_id,
      DATE(CONVERT_TZ(occurred_at, '+00:00', '+08:00')) AS day,
      SUM(event_name = 'prompt_submitted') AS prompts,
      SUM(CASE WHEN event_name = 'engagement_interval_recorded' THEN COALESCE(duration_ms, 0) ELSE 0 END) AS engagement_ms
      FROM weacon_analytics_events WHERE environment = ? AND occurred_at >= ? AND occurred_at <= ?
      AND actor_sso_id IS NOT NULL AND event_name IN ('prompt_submitted', 'engagement_interval_recorded')
      GROUP BY actor_sso_id, day ORDER BY day`, params),
    selectRows<ModuleRow>(`SELECT page_name, SUM(event_name = 'page_viewed') AS entries,
      COUNT(DISTINCT actor_sso_id) AS users,
      SUM(CASE WHEN event_name = 'engagement_interval_recorded' THEN COALESCE(duration_ms, 0) ELSE 0 END) AS engagement_ms
      FROM weacon_analytics_events WHERE environment = ? AND occurred_at >= ? AND occurred_at <= ?
      AND page_name IS NOT NULL AND event_name IN ('page_viewed', 'engagement_interval_recorded')
      GROUP BY page_name ORDER BY entries DESC`, params),
    selectRows<BotRow>(`SELECT
      COUNT(DISTINCT CASE WHEN event_name = 'bot_push_sent' THEN correlation_id END) AS sent,
      COUNT(DISTINCT CASE WHEN event_name = 'bot_link_clicked' THEN correlation_id END) AS clicked,
      COUNT(DISTINCT CASE WHEN event_name = 'bot_landing_opened' THEN correlation_id END) AS landed
      FROM weacon_analytics_events WHERE environment = ? AND occurred_at >= ? AND occurred_at <= ?`, params),
    selectRows<AgentUsageRow>(`SELECT usage_rows.resolved_provider AS provider, usage_rows.actor_sso_id,
      MAX(u.name) AS name, MAX(u.email) AS email,
      SUM(usage_rows.prompts) AS prompts, SUM(usage_rows.chats) AS chats
      FROM (
        SELECT COALESCE(NULLIF(JSON_UNQUOTE(JSON_EXTRACT(e.properties, '$.provider')), ''), tc.provider, 'unknown') AS resolved_provider,
          e.actor_sso_id, COUNT(*) AS prompts, 0 AS chats
        FROM weacon_analytics_events e
        LEFT JOIN weacon_task_chats tc
          ON tc.chat_id = JSON_UNQUOTE(JSON_EXTRACT(e.properties, '$.chat_id'))
        WHERE e.environment = ? AND e.occurred_at >= ? AND e.occurred_at <= ?
          AND e.event_name = 'prompt_submitted' AND e.actor_sso_id IS NOT NULL
        GROUP BY resolved_provider, e.actor_sso_id
        UNION ALL
        SELECT tc.provider, tc.owner_sso_id AS actor_sso_id, 0 AS prompts, COUNT(*) AS chats
        FROM weacon_task_chats tc
        WHERE tc.created_at >= ? AND tc.created_at <= ?
        GROUP BY tc.provider, tc.owner_sso_id
      ) usage_rows
      LEFT JOIN weacon_users u ON u.sso_id = usage_rows.actor_sso_id
      GROUP BY usage_rows.resolved_provider, usage_rows.actor_sso_id
      ORDER BY prompts DESC, chats DESC`, [...params, from, to]),
    selectRows<UserBotSummaryRow>(`SELECT COUNT(*) AS received,
      SUM(chat_type = 'p2p') AS private_messages,
      SUM(chat_type = 'group' AND mentioned_bot = 1) AS group_mentions,
      SUM(ingress_result = 'accepted') AS accepted,
      SUM(status = 'succeeded' AND completed_at IS NOT NULL) AS succeeded,
      SUM(status = 'failed' AND completed_at IS NOT NULL) AS failed,
      COUNT(DISTINCT bot_id) AS active_bots,
      COUNT(DISTINCT sender_sso_id) AS active_senders,
      AVG(CASE WHEN completed_at IS NOT NULL THEN TIMESTAMPDIFF(MICROSECOND, created_at, completed_at) / 1000 END) AS average_latency_ms
      FROM weacon_user_bot_messages WHERE created_at >= ? AND created_at <= ?`, [from, to]),
    selectRows<UserBotDailyRow>(`SELECT DATE(CONVERT_TZ(created_at, '+00:00', '+08:00')) AS day,
      SUM(chat_type = 'p2p') AS private_messages,
      SUM(chat_type = 'group' AND mentioned_bot = 1) AS group_mentions,
      SUM(status = 'succeeded' AND completed_at IS NOT NULL) AS succeeded,
      SUM(status = 'failed' AND completed_at IS NOT NULL) AS failed
      FROM weacon_user_bot_messages WHERE created_at >= ? AND created_at <= ? GROUP BY day ORDER BY day`, [from, to]),
    selectRows<UserBotStatusRow>(`SELECT status, COUNT(*) AS messages FROM weacon_user_bot_messages
      WHERE created_at >= ? AND created_at <= ? GROUP BY status ORDER BY messages DESC`, [from, to]),
    selectRows<UserBotReasonRow>(`SELECT CASE
        WHEN ingress_result IS NULL THEN 'historical_unknown'
        WHEN ingress_result = 'accepted' AND ingress_reason IS NULL THEN 'accepted'
        ELSE COALESCE(ingress_reason, ingress_result)
      END AS reason, COUNT(*) AS messages
      FROM weacon_user_bot_messages WHERE created_at >= ? AND created_at <= ?
      GROUP BY reason ORDER BY messages DESC`, [from, to]),
  ]);
  const daily = dailyRows.map((row) => ({ date: iso(row.day).slice(0, 10), activeUsers: n(row.active_users), sessions: n(row.sessions), prompts: n(row.prompts), completed: n(row.completed), failed: n(row.failed), engagementMs: n(row.engagement_ms) }));
  const completed = daily.reduce((sum, row) => sum + row.completed, 0);
  const failed = daily.reduce((sum, row) => sum + row.failed, 0);
  const bot = botRows[0];
  const sent = n(bot?.sent);
  const userBotSummary = userBotSummaryRows[0];
  const userBotSucceeded = n(userBotSummary?.succeeded);
  const userBotFailed = n(userBotSummary?.failed);
  return {
    days, selectedDate: selectedDate ?? null, from: from.toISOString(), to: to.toISOString(), generatedAt: new Date().toISOString(),
    summary: {
      activeUsers: new Set(userRows.map((row) => row.actor_sso_id)).size,
      sessions: daily.reduce((sum, row) => sum + row.sessions, 0),
      prompts: daily.reduce((sum, row) => sum + row.prompts, 0),
      completed, failed, completionRate: completed + failed ? completed / (completed + failed) : null,
      engagementMs: daily.reduce((sum, row) => sum + row.engagementMs, 0),
    },
    bot: { sent, clicked: n(bot?.clicked), landed: n(bot?.landed), ctr: sent ? n(bot?.clicked) / sent : null, effectiveCtr: sent ? n(bot?.landed) / sent : null },
    daily,
    events: eventRows.map((row) => ({ name: row.event_name, events: n(row.events), users: n(row.users) })),
    users: userRows.map((row) => ({ ssoId: row.actor_sso_id, name: row.name || row.email || row.actor_sso_id, email: row.email || '', avatar: row.avatar || '', activeDays: n(row.active_days), sessions: n(row.sessions), prompts: n(row.prompts), completed: n(row.completed), failed: n(row.failed), engagementMs: n(row.engagement_ms), lastSeenAt: iso(row.last_seen_at) })),
    userDaily: userDailyRows.map((row) => ({ ssoId: row.actor_sso_id, date: iso(row.day).slice(0, 10), prompts: n(row.prompts), engagementMs: n(row.engagement_ms) })),
    modules: moduleRows.map((row) => ({ name: row.page_name, entries: n(row.entries), users: n(row.users), engagementMs: n(row.engagement_ms) })),
    agentUsers: agentUsageRows.map((row) => ({
      provider: row.provider, ssoId: row.actor_sso_id,
      name: row.name || row.email || row.actor_sso_id, email: row.email || '',
      prompts: n(row.prompts), chats: n(row.chats),
    })),
    userBot: {
      received: n(userBotSummary?.received), privateMessages: n(userBotSummary?.private_messages),
      groupMentions: n(userBotSummary?.group_mentions), accepted: n(userBotSummary?.accepted),
      succeeded: userBotSucceeded, failed: userBotFailed,
      successRate: userBotSucceeded + userBotFailed ? userBotSucceeded / (userBotSucceeded + userBotFailed) : null,
      activeBots: n(userBotSummary?.active_bots), activeSenders: n(userBotSummary?.active_senders),
      averageLatencyMs: userBotSummary?.average_latency_ms == null ? null : n(userBotSummary.average_latency_ms),
      daily: userBotDailyRows.map((row) => ({ date: iso(row.day).slice(0, 10), privateMessages: n(row.private_messages), groupMentions: n(row.group_mentions), succeeded: n(row.succeeded), failed: n(row.failed) })),
      statuses: userBotStatusRows.map((row) => ({ status: row.status, messages: n(row.messages) })),
      reasons: userBotReasonRows.map((row) => ({ reason: row.reason, messages: n(row.messages) })),
    },
  };
}

function userBotRecord(row: UserBotMessageRow): UserBotRecord {
  return { id: n(row.id), ownerSsoId: row.owner_sso_id, ownerName: row.owner_name || row.owner_sso_id,
    senderSsoId: row.sender_sso_id || '', chatType: row.chat_type || 'unknown', mentionedBot: Boolean(row.mentioned_bot),
    messageType: row.message_type, ingressResult: row.ingress_result || 'unknown', ingressReason: row.ingress_reason || '', status: row.status,
    targetTaskId: row.target_task_id || '', targetChatId: row.target_chat_id || '', error: row.error || '',
    createdAt: iso(row.created_at), completedAt: row.completed_at ? iso(row.completed_at) : null };
}

export async function getUserBotRecords(input: { days: ReportDays; selectedDate?: string; scene: 'all' | 'p2p' | 'group'; status: string; query: string; beforeId?: number }): Promise<{ records: UserBotRecord[]; nextCursor: number | null }> {
  const { from, to } = bounds(input.days, input.selectedDate);
  const needle = input.query.trim().toLowerCase().slice(0, 128);
  const like = needle ? `%${needle.replaceAll('\\', '\\\\').replaceAll('%', '\\%').replaceAll('_', '\\_')}%` : '';
  const beforeId = input.beforeId && Number.isSafeInteger(input.beforeId) && input.beforeId > 0 ? input.beforeId : null;
  const rows = await selectRows<UserBotMessageRow>(`SELECT m.id, b.owner_sso_id, u.name AS owner_name, m.sender_sso_id,
    m.chat_type, m.mentioned_bot, m.message_type, m.ingress_result, m.ingress_reason, m.status,
    m.target_task_id, m.target_chat_id, m.error, m.created_at, m.completed_at
    FROM weacon_user_bot_messages m
    JOIN weacon_user_bots b ON b.id = m.bot_id
    LEFT JOIN weacon_users u ON u.sso_id = b.owner_sso_id
    WHERE m.created_at >= ? AND m.created_at <= ?
      AND (? = 'all' OR (? = 'p2p' AND m.chat_type = 'p2p') OR (? = 'group' AND m.chat_type = 'group' AND m.mentioned_bot = 1))
      AND (? = '' OR m.status = ?)
      AND (? = '' OR LOWER(CONCAT_WS(' ', b.owner_sso_id, u.name, m.sender_sso_id, m.target_task_id, m.target_chat_id, m.error)) LIKE ? ESCAPE '\\\\')
      AND (? IS NULL OR m.id < ?)
    ORDER BY m.id DESC LIMIT 51`, [from, to, input.scene, input.scene, input.scene, input.status, input.status, needle, like, beforeId, beforeId]);
  const hasMore = rows.length > 50;
  const page = rows.slice(0, 50).map(userBotRecord);
  return { records: page, nextCursor: hasMore ? page.at(-1)?.id ?? null : null };
}
