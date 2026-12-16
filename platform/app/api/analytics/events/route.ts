import { cookies } from 'next/headers';
import { NextResponse } from 'next/server';
import { SESSION_COOKIE_NAME, parseSession } from '@/module/auth';
import { recordAnalyticsBestEffort, type AnalyticsEventName } from '@/module/analytics/events';

const CLIENT_EVENTS = new Set<AnalyticsEventName>([
  'page_viewed', 'devbox_bind_started', 'task_create_started', 'task_opened',
  'app_session_started', 'engagement_interval_recorded', 'surface_opened', 'surface_item_selected',
]);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const PAGE_NAMES = new Set([
  'devbox', 'tasks', 'approvals', 'scheduled-tasks', 'requirements', 'teams', 'team-config', 'collaboration-config', 'team-digital-employees', 'orca-connectors',
  'scripts', 'repositories', 'repository-templates', 'requirement-templates',
  'settings', 'super-admin',
]);
const TASK_STATUSES = new Set(['creating', 'ready', 'failed', 'archived', 'unknown']);
const SURFACE_NAMES = new Set(['task_right_panel']);
const SURFACE_ITEMS = new Set(['worktree', 'file', 'script', 'port', 'git', 'shell', 'temporary-chat', 'lineage']);
const ENGAGEMENT_SURFACES = new Set([...PAGE_NAMES, ...SURFACE_NAMES]);

function stableEnum(value: unknown, allowed: Set<string>): string | null {
  return typeof value === 'string' && allowed.has(value) ? value : null;
}

function eventProperties(eventName: AnalyticsEventName, raw: unknown): Record<string, unknown> {
  const value = raw && typeof raw === 'object' ? raw as Record<string, unknown> : {};
  if (eventName === 'page_viewed') {
    const referrer = typeof value.referrer_page === 'string' && PAGE_NAMES.has(value.referrer_page) ? value.referrer_page : null;
    return { referrer_page: referrer };
  }
  if (eventName === 'devbox_bind_started') {
    return { device_type: value.device_type === 'local' ? 'local' : 'devbox' };
  }
  if (eventName === 'task_create_started') {
    const count = typeof value.repo_count === 'number' && Number.isInteger(value.repo_count) ? value.repo_count : 0;
    return { repo_count: Math.max(0, Math.min(count, 100)), has_requirement: value.has_requirement === true };
  }
  if (eventName === 'app_session_started') {
    const entryType = value.entry_type === 'timeout' ? 'timeout' : 'new_tab';
    return { entry_type: entryType };
  }
  if (eventName === 'engagement_interval_recorded') {
    return {
      surface_type: value.surface_type === 'side_panel' ? 'side_panel' : 'page',
      surface_name: stableEnum(value.surface_name, ENGAGEMENT_SURFACES),
      panel_name: stableEnum(value.panel_name, SURFACE_NAMES),
      tab_name: stableEnum(value.tab_name, SURFACE_ITEMS),
    };
  }
  if (eventName === 'surface_opened') {
    return {
      surface_type: value.surface_type === 'drawer' ? 'drawer' : 'side_panel',
      surface_name: stableEnum(value.surface_name, SURFACE_NAMES) ?? 'unknown',
      trigger: ['user', 'deep_link', 'restore'].includes(String(value.trigger)) ? value.trigger : 'user',
      initial_item: stableEnum(value.initial_item, SURFACE_ITEMS),
    };
  }
  if (eventName === 'surface_item_selected') {
    return {
      surface_type: value.surface_type === 'drawer' ? 'drawer' : 'side_panel',
      surface_name: stableEnum(value.surface_name, SURFACE_NAMES) ?? 'unknown',
      item_type: value.item_type === 'segment' ? 'segment' : 'tab',
      item_name: stableEnum(value.item_name, SURFACE_ITEMS) ?? 'unknown',
      previous_item: stableEnum(value.previous_item, SURFACE_ITEMS),
      trigger: value.trigger === 'programmatic' ? 'programmatic' : 'user',
    };
  }
  const status = typeof value.task_status === 'string' && TASK_STATUSES.has(value.task_status) ? value.task_status : 'unknown';
  return { task_id: typeof value.task_id === 'string' ? value.task_id.slice(0, 128) : '', task_status: status };
}

export async function POST(req: Request) {
  const token = (await cookies()).get(SESSION_COOKIE_NAME)?.value;
  const identity = token ? parseSession(token) : null;
  if (!identity) return NextResponse.json({ ok: false, error: '未登录' }, { status: 401 });
  if (Number(req.headers.get('content-length') ?? 0) > 8192) {
    return NextResponse.json({ ok: false, error: 'analytics payload too large' }, { status: 413 });
  }
  const rawBody = await req.text();
  if (Buffer.byteLength(rawBody, 'utf8') > 8192) {
    return NextResponse.json({ ok: false, error: 'analytics payload too large' }, { status: 413 });
  }
  const body = (() => {
    try { return JSON.parse(rawBody) as Record<string, unknown>; } catch { return {}; }
  })();
  const eventName = String(body.eventName ?? '') as AnalyticsEventName;
  if (!CLIENT_EVENTS.has(eventName) || !UUID.test(String(body.eventId ?? ''))) {
    return NextResponse.json({ ok: false, error: 'invalid analytics event' }, { status: 400 });
  }
  const properties = eventProperties(eventName, body.properties);
  await recordAnalyticsBestEffort({
    eventId: String(body.eventId), eventName, eventSource: 'client', actorSsoId: identity.ssoId,
    visitId: UUID.test(String(body.visitId ?? '')) ? String(body.visitId) : null,
    pageName: typeof body.pageName === 'string' && PAGE_NAMES.has(body.pageName) ? body.pageName : null,
    entityType: ['task_opened', 'surface_opened', 'surface_item_selected', 'engagement_interval_recorded'].includes(eventName)
      && body.entityType === 'task' ? 'task' : null,
    entityId: ['task_opened', 'surface_opened', 'surface_item_selected', 'engagement_interval_recorded'].includes(eventName)
      && typeof body.entityId === 'string' ? body.entityId.slice(0, 128) : null,
    correlationId: UUID.test(String(body.correlationId ?? '')) ? String(body.correlationId) : null,
    durationMs: eventName === 'engagement_interval_recorded' && Number.isFinite(body.durationMs)
      ? Math.max(1, Math.min(Math.round(Number(body.durationMs)), 60_000))
      : null,
    // Team ownership is not trusted from a browser analytics payload. Server
    // conclusion events attach the authoritative team dimension instead.
    teamId: null,
    properties,
  });
  return NextResponse.json({ ok: true }, { status: 202 });
}
