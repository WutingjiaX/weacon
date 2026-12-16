import 'server-only';

import { queryWeaconRows } from '../rds';
import type {
  BotAnalyticsBreakdown,
  BotAnalyticsCardType,
  BotAnalyticsFilters,
  BotAnalyticsMetrics,
  BotAnalyticsReport,
  BotAnalyticsTrendPoint,
  ProductAnalyticsModule,
  ProductAnalyticsDaily,
  ProductAnalyticsTab,
  ProductAnalyticsTeam,
  ProductAnalyticsUser,
} from './types';

const DAY_MS = 86_400_000;
const SHANGHAI_OFFSET_MS = 8 * 60 * 60 * 1000;

interface PushAggregateRow {
  correlation_id: string;
  sent_at: string | Date | null;
  clicked_at: string | Date | null;
  landed_at: string | Date | null;
  answered_at: string | Date | null;
  answer_failed_at: string | Date | null;
  reply_enabled: number | string | null;
  click_count: number | string;
  card_type: string | null;
  provider: string | null;
  last_event_at: string | Date;
}

interface NormalizedPush {
  correlationId: string;
  sentAt: number | null;
  clickedAt: number | null;
  landedAt: number | null;
  answeredAt: number | null;
  answerFailedAt: number | null;
  replyEnabled: boolean;
  clickCount: number;
  cardType: string;
  provider: string;
  lastEventAt: number;
}

interface ProductEventRow { event_name: string; users: number | string; events: number | string }
interface ProductFunnelRow {
  visited: number | string;
  bound: number | string;
  tasked: number | string;
  prompted: number | string;
  completed: number | string;
}
interface ProductModuleRow { actor_sso_id: string; page_name: string; entries: number | string; engagement_ms: number | string }
interface ProductTabRow { actor_sso_id: string; tab_name: string; selections: number | string; engagement_ms: number | string }
interface ProductDailyRow {
  actor_sso_id: string; day: string | Date; sessions: number | string; engagement_ms: number | string;
  page_views: number | string; prompts: number | string; chats: number | string;
  completed_turns: number | string; failed_turns: number | string; right_panel_opens: number | string;
  name: string | null; email: string | null; avatar: string | null;
  first_seen_at: string | Date; last_seen_at: string | Date | null;
}
interface ProductTeamMemberRow {
  team_id: number | string; team_name: string; actor_sso_id: string;
  name: string | null; email: string | null; avatar: string | null;
}

const REPORT_CACHE_TTL_MS = 30_000;
const reportCache = new Map<string, { expiresAt: number; promise: Promise<BotAnalyticsReport> }>();

function shanghaiDayKey(timestamp: number): string {
  return new Date(timestamp + SHANGHAI_OFFSET_MS).toISOString().slice(0, 10);
}

function reportBounds(days: number, now = Date.now()) {
  const local = new Date(now + SHANGHAI_OFFSET_MS);
  const todayStart = Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate()) - SHANGHAI_OFFSET_MS;
  const from = todayStart - (days - 1) * DAY_MS;
  return { previousFrom: from - days * DAY_MS, from, to: now };
}

function timestamp(value: string | Date | null): number | null {
  if (value == null) return null;
  const parsed = new Date(value).getTime();
  return Number.isFinite(parsed) ? parsed : null;
}

function normalize(row: PushAggregateRow): NormalizedPush {
  return {
    correlationId: row.correlation_id,
    sentAt: timestamp(row.sent_at),
    clickedAt: timestamp(row.clicked_at),
    landedAt: timestamp(row.landed_at),
    answeredAt: timestamp(row.answered_at),
    answerFailedAt: timestamp(row.answer_failed_at),
    replyEnabled: Number(row.reply_enabled) === 1,
    clickCount: Number(row.click_count) || 0,
    cardType: row.card_type || 'unknown',
    provider: row.provider || 'unknown',
    lastEventAt: timestamp(row.last_event_at) ?? 0,
  };
}

function metrics(rows: NormalizedPush[], conversionCutoff = Number.POSITIVE_INFINITY): BotAnalyticsMetrics {
  const sent = rows.length;
  const clicked = rows.filter((row) => row.clickedAt != null && row.clickedAt < conversionCutoff).length;
  const landedRows = rows.filter((row) => row.landedAt != null && row.landedAt < conversionCutoff);
  const replyEligible = rows.filter((row) => row.replyEnabled);
  const answered = replyEligible.filter((row) => row.answeredAt != null && row.answeredAt < conversionCutoff).length;
  const answerFailed = replyEligible.filter((row) => row.answerFailedAt != null && row.answerFailedAt < conversionCutoff).length;
  const landingDurations = landedRows
    .flatMap((row) => row.sentAt != null && row.landedAt != null ? [Math.max(0, row.landedAt - row.sentAt)] : []);
  return {
    sent,
    clicked,
    landed: landedRows.length,
    answered,
    answerFailed,
    rawCtr: sent > 0 ? clicked / sent : null,
    effectiveCtr: sent > 0 ? landedRows.length / sent : null,
    answerRate: replyEligible.length > 0 ? answered / replyEligible.length : null,
    averageLandingMs: landingDurations.length > 0
      ? Math.round(landingDurations.reduce((sum, value) => sum + value, 0) / landingDurations.length)
      : null,
  };
}

function dayRange(from: number, days: number): string[] {
  return Array.from({ length: days }, (_, index) => shanghaiDayKey(from + index * DAY_MS));
}

async function loadBotAnalyticsReport(filters: BotAnalyticsFilters): Promise<BotAnalyticsReport> {
  const bounds = reportBounds(filters.days);
  const rawRows = await queryWeaconRows<PushAggregateRow>(
    `SELECT correlation_id,
            MIN(CASE WHEN event_name = 'bot_push_sent' THEN occurred_at END) AS sent_at,
            MIN(CASE WHEN event_name = 'bot_link_clicked' THEN occurred_at END) AS clicked_at,
            MIN(CASE WHEN event_name = 'bot_landing_opened' THEN occurred_at END) AS landed_at,
            MIN(CASE WHEN event_name = 'bot_answer_submitted' THEN occurred_at END) AS answered_at,
            MIN(CASE WHEN event_name = 'bot_answer_failed' THEN occurred_at END) AS answer_failed_at,
            MAX(CASE WHEN event_name = 'bot_push_sent'
                      AND JSON_EXTRACT(properties, '$.reply_enabled') = true THEN 1 ELSE 0 END) AS reply_enabled,
            SUM(CASE WHEN event_name = 'bot_link_clicked' THEN 1 ELSE 0 END) AS click_count,
            MAX(JSON_UNQUOTE(JSON_EXTRACT(properties, '$.card_type'))) AS card_type,
            MAX(JSON_UNQUOTE(JSON_EXTRACT(properties, '$.provider'))) AS provider,
            MAX(occurred_at) AS last_event_at
       FROM weacon_analytics_events
      WHERE environment = ?
        AND occurred_at >= ? AND occurred_at <= ?
        AND event_name IN ('bot_push_sent', 'bot_link_clicked', 'bot_landing_opened',
                           'bot_answer_submitted', 'bot_answer_failed')
        AND correlation_id IS NOT NULL
      GROUP BY correlation_id`,
    ['production', new Date(bounds.previousFrom), new Date(bounds.to)],
  );
  const allRows = rawRows.map(normalize);
  const matchesFilters = (row: NormalizedPush) =>
    (!filters.cardType || row.cardType === filters.cardType)
    && (!filters.provider || row.provider === filters.provider);
  const filtered = allRows.filter(matchesFilters);
  const current = filtered.filter((row) => row.sentAt != null && row.sentAt >= bounds.from && row.sentAt <= bounds.to);
  const previous = filtered.filter((row) => row.sentAt != null && row.sentAt >= bounds.previousFrom && row.sentAt < bounds.from);

  const trend: BotAnalyticsTrendPoint[] = dayRange(bounds.from, filters.days).map((date) => ({
    date,
    ...metrics(current.filter((row) => row.sentAt != null && shanghaiDayKey(row.sentAt) === date)),
  }));
  const breakdown = [...new Set(current.map((row) => row.cardType))]
    .map<BotAnalyticsBreakdown>((cardType) => ({
      cardType: cardType as BotAnalyticsCardType | 'unknown',
      ...metrics(current.filter((row) => row.cardType === cardType)),
    }))
    .sort((left, right) => right.sent - left.sent);
  const currentPeriodEvents = filtered.filter((row) => row.lastEventAt >= bounds.from && row.lastEventAt <= bounds.to);
  const lastEventAt = currentPeriodEvents.reduce((latest, row) => Math.max(latest, row.lastEventAt), 0);
  const productRows = await queryWeaconRows<ProductEventRow>(
    `SELECT event_name, COUNT(DISTINCT actor_sso_id) AS users, COUNT(*) AS events
       FROM weacon_analytics_events
      WHERE environment = ? AND occurred_at >= ? AND occurred_at <= ?
        AND event_name IN ('page_viewed','devbox_bound','task_created','prompt_submitted','assistant_turn_completed','assistant_turn_failed')
      GROUP BY event_name`,
    ['production', new Date(bounds.from), new Date(bounds.to)],
  );
  const productMap = new Map(productRows.map((row) => [row.event_name, { users: Number(row.users), events: Number(row.events) }]));
  const funnelNames = ['page_viewed', 'devbox_bound', 'task_created', 'prompt_submitted', 'assistant_turn_completed'];
  const funnelRow = (await queryWeaconRows<ProductFunnelRow>(
    `SELECT COUNT(*) AS visited, SUM(bound_at IS NOT NULL) AS bound,
            SUM(task_at IS NOT NULL) AS tasked, SUM(prompt_at IS NOT NULL) AS prompted,
            SUM(completed_at IS NOT NULL) AS completed
       FROM (
         SELECT p.*,
                (SELECT MIN(e.occurred_at) FROM weacon_analytics_events e
                  WHERE e.actor_sso_id = p.actor_sso_id AND e.environment = 'production'
                    AND e.event_name = 'assistant_turn_completed'
                    AND e.occurred_at >= p.prompt_at AND e.occurred_at <= ?) AS completed_at
           FROM (
             SELECT t.*,
                    (SELECT MIN(e.occurred_at) FROM weacon_analytics_events e
                      WHERE e.actor_sso_id = t.actor_sso_id AND e.environment = 'production'
                        AND e.event_name = 'prompt_submitted'
                        AND e.occurred_at >= t.task_at AND e.occurred_at <= ?) AS prompt_at
               FROM (
                 SELECT b.*,
                        (SELECT MIN(e.occurred_at) FROM weacon_analytics_events e
                          WHERE e.actor_sso_id = b.actor_sso_id AND e.environment = 'production'
                            AND e.event_name = 'task_created'
                            AND e.occurred_at >= b.bound_at AND e.occurred_at <= ?) AS task_at
                   FROM (
                     SELECT v.*,
                            (SELECT MIN(e.occurred_at) FROM weacon_analytics_events e
                              WHERE e.actor_sso_id = v.actor_sso_id AND e.environment = 'production'
                                AND e.event_name = 'devbox_bound'
                                AND e.occurred_at >= v.visited_at AND e.occurred_at <= ?) AS bound_at
                       FROM (
                         SELECT actor_sso_id, MIN(occurred_at) AS visited_at
                           FROM weacon_analytics_events
                          WHERE environment = 'production' AND occurred_at >= ? AND occurred_at <= ?
                            AND actor_sso_id IS NOT NULL AND event_name = 'page_viewed'
                          GROUP BY actor_sso_id
                       ) v
                   ) b
               ) t
           ) p
       ) completed_funnel`,
    [new Date(bounds.to), new Date(bounds.to), new Date(bounds.to),
      new Date(bounds.to), new Date(bounds.from), new Date(bounds.to)],
  ))[0];
  const funnelCounts = [funnelRow?.visited, funnelRow?.bound, funnelRow?.tasked, funnelRow?.prompted, funnelRow?.completed]
    .map((value) => Number(value) || 0);
  const firstUsers = funnelCounts[0];
  const completedTurns = productMap.get('assistant_turn_completed')?.events ?? 0;
  const failedTurns = productMap.get('assistant_turn_failed')?.events ?? 0;
  const [moduleRows, tabRows, dailyRows, teamMemberRows] = await Promise.all([
    queryWeaconRows<ProductModuleRow>(
      `SELECT actor_sso_id, page_name,
              SUM(event_name = 'page_viewed') AS entries,
              SUM(CASE WHEN event_name = 'engagement_interval_recorded' THEN COALESCE(duration_ms, 0) ELSE 0 END) AS engagement_ms
         FROM weacon_analytics_events
        WHERE environment = ? AND occurred_at >= ? AND occurred_at <= ?
          AND actor_sso_id IS NOT NULL AND page_name IS NOT NULL
          AND event_name IN ('page_viewed', 'engagement_interval_recorded')
        GROUP BY actor_sso_id, page_name`,
      ['production', new Date(bounds.from), new Date(bounds.to)],
    ),
    queryWeaconRows<ProductTabRow>(
      `SELECT actor_sso_id, JSON_UNQUOTE(JSON_EXTRACT(properties, '$.tab_name')) AS tab_name,
              SUM(event_name = 'surface_item_selected'
                  AND JSON_UNQUOTE(JSON_EXTRACT(properties, '$.trigger')) = 'user') AS selections,
              SUM(CASE WHEN event_name = 'engagement_interval_recorded' THEN COALESCE(duration_ms, 0) ELSE 0 END) AS engagement_ms
         FROM weacon_analytics_events
        WHERE environment = ? AND occurred_at >= ? AND occurred_at <= ?
          AND actor_sso_id IS NOT NULL
          AND event_name IN ('surface_item_selected', 'engagement_interval_recorded')
          AND COALESCE(JSON_UNQUOTE(JSON_EXTRACT(properties, '$.panel_name')),
                       JSON_UNQUOTE(JSON_EXTRACT(properties, '$.surface_name'))) = 'task_right_panel'
        GROUP BY actor_sso_id, tab_name
        HAVING tab_name IS NOT NULL`,
      ['production', new Date(bounds.from), new Date(bounds.to)],
    ),
    queryWeaconRows<ProductDailyRow>(
      `SELECT e.actor_sso_id, DATE(CONVERT_TZ(e.occurred_at, '+00:00', '+08:00')) AS day,
              MAX(u.name) AS name, MAX(u.email) AS email, MAX(u.avatar) AS avatar,
              MIN(e.occurred_at) AS first_seen_at,
              MAX(CASE
                    WHEN e.event_name IN (
                      'page_viewed', 'app_session_started', 'task_opened',
                      'devbox_bind_started', 'task_create_started',
                      'bot_landing_opened'
                    ) THEN e.occurred_at
                    WHEN e.event_name = 'prompt_submitted'
                      AND (
                        JSON_UNQUOTE(JSON_EXTRACT(e.properties, '$.trigger')) = 'user'
                        OR (
                          JSON_EXTRACT(e.properties, '$.trigger') IS NULL
                          AND NOT EXISTS (
                            SELECT 1 FROM weacon_scheduled_task_runs scheduled_run
                             WHERE scheduled_run.action_id = e.correlation_id
                          )
                        )
                      ) THEN e.occurred_at
                    WHEN e.event_name IN ('surface_opened', 'surface_item_selected')
                      AND JSON_UNQUOTE(JSON_EXTRACT(e.properties, '$.trigger')) = 'user'
                    THEN e.occurred_at
                  END) AS last_seen_at,
              SUM(e.event_name = 'app_session_started') AS sessions,
              SUM(CASE WHEN e.event_name = 'engagement_interval_recorded' THEN COALESCE(e.duration_ms, 0) ELSE 0 END) AS engagement_ms,
              SUM(e.event_name = 'page_viewed') AS page_views,
              SUM(e.event_name = 'prompt_submitted') AS prompts,
              SUM(e.event_name = 'chat_created') AS chats,
              SUM(e.event_name = 'assistant_turn_completed') AS completed_turns,
              SUM(e.event_name = 'assistant_turn_failed') AS failed_turns,
              SUM(e.event_name = 'surface_opened'
                  AND JSON_UNQUOTE(JSON_EXTRACT(e.properties, '$.surface_name')) = 'task_right_panel'
                  AND JSON_UNQUOTE(JSON_EXTRACT(e.properties, '$.trigger')) = 'user') AS right_panel_opens
         FROM weacon_analytics_events e
         LEFT JOIN weacon_users u ON u.sso_id = e.actor_sso_id
        WHERE e.environment = ? AND e.occurred_at >= ? AND e.occurred_at <= ?
          AND e.actor_sso_id IS NOT NULL
        GROUP BY e.actor_sso_id, day
        ORDER BY day DESC, e.actor_sso_id`,
      ['production', new Date(bounds.from), new Date(bounds.to)],
    ),
    queryWeaconRows<ProductTeamMemberRow>(
      `SELECT t.id AS team_id, t.name AS team_name,
              COALESCE(u.sso_id, tm.user_id) AS actor_sso_id,
              u.name, u.email, u.avatar
         FROM weacon_teams t
         JOIN weacon_team_members tm ON tm.team_id = t.id
         LEFT JOIN weacon_users u ON u.sso_id = tm.user_id OR u.email = tm.user_id
        WHERE t.archived_at IS NULL
        ORDER BY t.name, tm.id`,
    ),
  ]);
  const userMap = new Map<string, ProductAnalyticsUser>();
  for (const row of dailyRows) {
    const current = userMap.get(row.actor_sso_id) ?? {
      ssoId: row.actor_sso_id,
      name: row.name || row.email || row.actor_sso_id,
      email: row.email || '',
      avatar: row.avatar,
      activeDays: 0, sessions: 0, engagementMs: 0, pageViews: 0, prompts: 0, chats: 0,
      completedTurns: 0, failedTurns: 0, completionRate: null, rightPanelOpens: 0,
      firstSeenAt: null, lastSeenAt: null,
    };
    current.activeDays += 1;
    current.sessions += Number(row.sessions) || 0;
    current.engagementMs += Number(row.engagement_ms) || 0;
    current.pageViews += Number(row.page_views) || 0;
    current.prompts += Number(row.prompts) || 0;
    current.chats += Number(row.chats) || 0;
    current.completedTurns += Number(row.completed_turns) || 0;
    current.failedTurns += Number(row.failed_turns) || 0;
    current.rightPanelOpens += Number(row.right_panel_opens) || 0;
    const firstSeenAt = new Date(row.first_seen_at).toISOString();
    const lastSeenAt = row.last_seen_at ? new Date(row.last_seen_at).toISOString() : null;
    if (!current.firstSeenAt || firstSeenAt < current.firstSeenAt) current.firstSeenAt = firstSeenAt;
    if (lastSeenAt && (!current.lastSeenAt || lastSeenAt > current.lastSeenAt)) current.lastSeenAt = lastSeenAt;
    userMap.set(row.actor_sso_id, current);
  }
  const modules: ProductAnalyticsModule[] = moduleRows.map((row) => ({
    ssoId: row.actor_sso_id, pageName: row.page_name,
    entries: Number(row.entries) || 0, engagementMs: Number(row.engagement_ms) || 0,
  }));
  const tabs: ProductAnalyticsTab[] = tabRows.map((row) => ({
    ssoId: row.actor_sso_id, tabName: row.tab_name,
    selections: Number(row.selections) || 0, engagementMs: Number(row.engagement_ms) || 0,
  }));
  const daily: ProductAnalyticsDaily[] = dailyRows.map((row) => ({
    ssoId: row.actor_sso_id,
    date: typeof row.day === 'string' ? row.day.slice(0, 10) : shanghaiDayKey(row.day.getTime()),
    sessions: Number(row.sessions) || 0,
    engagementMs: Number(row.engagement_ms) || 0,
    pageViews: Number(row.page_views) || 0,
    prompts: Number(row.prompts) || 0,
    chats: Number(row.chats) || 0,
    completedTurns: Number(row.completed_turns) || 0,
    failedTurns: Number(row.failed_turns) || 0,
    rightPanelOpens: Number(row.right_panel_opens) || 0,
  }));
  const teamMap = new Map<number, ProductAnalyticsTeam>();
  for (const row of teamMemberRows) {
    const id = Number(row.team_id);
    const current = teamMap.get(id) ?? { id, name: row.team_name, userIds: [] };
    if (!current.userIds.includes(row.actor_sso_id)) current.userIds.push(row.actor_sso_id);
    teamMap.set(id, current);
    if (!userMap.has(row.actor_sso_id)) {
      userMap.set(row.actor_sso_id, {
        ssoId: row.actor_sso_id,
        name: row.name || row.email || row.actor_sso_id,
        email: row.email || '',
        avatar: row.avatar,
        activeDays: 0, sessions: 0, engagementMs: 0, pageViews: 0, prompts: 0, chats: 0,
        completedTurns: 0, failedTurns: 0, completionRate: null, rightPanelOpens: 0,
        firstSeenAt: null, lastSeenAt: null,
      });
    }
  }
  const users = [...userMap.values()]
    .map((user) => ({
      ...user,
      completionRate: user.completedTurns + user.failedTurns > 0
        ? user.completedTurns / (user.completedTurns + user.failedTurns)
        : null,
    }))
    .sort((left, right) => right.engagementMs - left.engagementMs || right.prompts - left.prompts);
  const teams = [...teamMap.values()];

  return {
    filters,
    range: { from: new Date(bounds.from).toISOString(), to: new Date(bounds.to).toISOString() },
    summary: metrics(current),
    previous: metrics(previous, bounds.from),
    trend,
    breakdown,
    quality: {
      orphanClicks: currentPeriodEvents.filter((row) => row.sentAt == null && row.clickedAt != null).length,
      landedWithoutClick: currentPeriodEvents.filter((row) => row.landedAt != null && row.clickedAt == null).length,
      repeatClicks: current.reduce((sum, row) => sum + Math.max(0, row.clickCount - 1), 0),
      lastEventAt: lastEventAt > 0 ? new Date(lastEventAt).toISOString() : null,
    },
    generatedAt: new Date().toISOString(),
    product: {
      activeUsers: firstUsers,
      effectiveCollaborationUsers: productMap.get('assistant_turn_completed')?.users ?? 0,
      completedTurns,
      failedTurns,
      completionRate: completedTurns + failedTurns > 0 ? completedTurns / (completedTurns + failedTurns) : null,
      sessions: users.reduce((sum, user) => sum + user.sessions, 0),
      engagementMs: users.reduce((sum, user) => sum + user.engagementMs, 0),
      prompts: users.reduce((sum, user) => sum + user.prompts, 0),
      rightPanelOpens: users.reduce((sum, user) => sum + user.rightPanelOpens, 0),
      funnel: funnelNames.map((eventName, index) => {
        const users = funnelCounts[index];
        return { eventName, users, conversion: firstUsers > 0 ? users / firstUsers : null };
      }),
    },
    users,
    modules,
    tabs,
    daily,
    teams,
  };
}

export function getBotAnalyticsReport(filters: BotAnalyticsFilters): Promise<BotAnalyticsReport> {
  const key = JSON.stringify(filters);
  const now = Date.now();
  const cached = reportCache.get(key);
  if (cached && cached.expiresAt > now) return cached.promise;
  const promise = loadBotAnalyticsReport(filters).catch((error) => {
    reportCache.delete(key);
    throw error;
  });
  reportCache.set(key, { expiresAt: now + REPORT_CACHE_TTL_MS, promise });
  return promise;
}
