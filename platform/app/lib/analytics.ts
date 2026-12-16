'use client';
import { withBase } from './basePath';

type ClientEvent =
  | 'page_viewed' | 'devbox_bind_started' | 'task_create_started' | 'task_opened'
  | 'app_session_started' | 'engagement_interval_recorded'
  | 'surface_opened' | 'surface_item_selected';

const VISIT_KEY = 'weacon.analytics.visit_id';
const VISIT_ACTIVITY_KEY = 'weacon.analytics.visit_last_active';
const SESSION_TIMEOUT_MS = 30 * 60 * 1000;
const ENGAGEMENT_INTERVAL_MS = 60_000;
let visitInitialized = false;

interface SurfaceContext {
  open: boolean;
  itemName?: string;
  entityType?: string;
  entityId?: string;
}

const surfaces = new Map<string, SurfaceContext>();

function currentSurface(): { name: string; context: SurfaceContext } | null {
  return [...surfaces.entries()].map(([name, context]) => ({ name, context })).find(({ context }) => context.open) ?? null;
}

function visit(): { id: string; started: boolean; entryType: 'new_tab' | 'timeout' } {
  const now = Date.now();
  const existing = window.sessionStorage.getItem(VISIT_KEY);
  const lastActive = Number(window.sessionStorage.getItem(VISIT_ACTIVITY_KEY) ?? 0);
  const navigation = performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming | undefined;
  // sessionStorage is copied into tabs opened from an existing browsing context.
  // A first-call "navigate" carrying an existing id is therefore a new tab/entry;
  // reload/back-forward keep the current visit.
  const clonedIntoNewTab = !visitInitialized && Boolean(existing) && navigation?.type === 'navigate';
  const timedOut = Boolean(existing) && (!Number.isFinite(lastActive) || now - lastActive > SESSION_TIMEOUT_MS);
  const id = !existing || timedOut || clonedIntoNewTab ? crypto.randomUUID() : existing;
  window.sessionStorage.setItem(VISIT_KEY, id);
  window.sessionStorage.setItem(VISIT_ACTIVITY_KEY, String(now));
  visitInitialized = true;
  return { id, started: !existing || timedOut || clonedIntoNewTab, entryType: timedOut ? 'timeout' : 'new_tab' };
}

function send(eventName: ClientEvent, eventId: string, visitId: string, input: Record<string, unknown>): void {
  void fetch(withBase('/api/analytics/events'), {
    method: 'POST', headers: { 'content-type': 'application/json' }, keepalive: true,
    body: JSON.stringify({ eventId, eventName, visitId, ...input }),
  }).catch(() => undefined);
}

export function analyticsVisitId(): string {
  return visit().id;
}

export function trackClientEvent(eventName: ClientEvent, input: Record<string, unknown> = {}): string {
  const session = visit();
  if (session.started && eventName !== 'app_session_started') {
    send('app_session_started', crypto.randomUUID(), session.id, {
      pageName: input.pageName,
      properties: { entry_type: session.entryType },
    });
  }
  const eventId = crypto.randomUUID();
  send(eventName, eventId, session.id, input);
  return eventId;
}

function resumeAnalyticsSession(pageName: string): void {
  const session = visit();
  if (!session.started) return;
  send('app_session_started', crypto.randomUUID(), session.id, {
    pageName, properties: { entry_type: session.entryType },
  });
}

export function setAnalyticsSurfaceOpen(surfaceName: string, open: boolean): void {
  const current = surfaces.get(surfaceName) ?? { open: false };
  surfaces.set(surfaceName, { ...current, open });
}

export function setAnalyticsSurfaceItem(
  surfaceName: string,
  itemName: string,
  entity?: { entityType: string; entityId: string },
): void {
  const current = surfaces.get(surfaceName) ?? { open: false };
  surfaces.set(surfaceName, { ...current, itemName, ...entity });
}

export function trackSurfaceOpened(
  pageName: string,
  surfaceName: string,
  trigger: 'user' | 'deep_link' | 'restore',
): void {
  const context = surfaces.get(surfaceName);
  trackClientEvent('surface_opened', {
    pageName,
    entityType: context?.entityType,
    entityId: context?.entityId,
    properties: {
      surface_type: 'side_panel', surface_name: surfaceName, trigger,
      initial_item: context?.itemName ?? null,
    },
  });
}

export function trackSurfaceItemSelected(
  pageName: string,
  surfaceName: string,
  itemName: string,
  previousItem: string,
  trigger: 'user' | 'programmatic' = 'user',
): void {
  const context = surfaces.get(surfaceName);
  trackClientEvent('surface_item_selected', {
    pageName,
    entityType: context?.entityType,
    entityId: context?.entityId,
    properties: {
      surface_type: 'side_panel', surface_name: surfaceName, item_type: 'tab',
      item_name: itemName, previous_item: previousItem, trigger,
    },
  });
}

export function startAnalyticsEngagement(pageName: string): () => void {
  let startedAt = document.visibilityState === 'visible' ? Date.now() : null;
  const flush = () => {
    if (startedAt == null) return;
    const now = Date.now();
    let durationMs = now - startedAt;
    startedAt = now;
    if (durationMs < 1) return;
    const surface = currentSurface();
    while (durationMs > 0) {
      const intervalMs = Math.min(durationMs, ENGAGEMENT_INTERVAL_MS);
      trackClientEvent('engagement_interval_recorded', {
        pageName,
        durationMs: intervalMs,
        entityType: surface?.context.entityType,
        entityId: surface?.context.entityId,
        properties: {
          surface_type: surface ? 'side_panel' : 'page',
          surface_name: surface?.name ?? pageName,
          panel_name: surface?.name ?? null,
          tab_name: surface?.context.itemName ?? null,
        },
      });
      durationMs -= intervalMs;
    }
  };
  const onVisibility = () => {
    if (document.visibilityState === 'visible') {
      startedAt = Date.now();
      resumeAnalyticsSession(pageName);
    } else {
      flush();
      startedAt = null;
    }
  };
  const timer = window.setInterval(flush, ENGAGEMENT_INTERVAL_MS);
  document.addEventListener('visibilitychange', onVisibility);
  return () => {
    flush();
    window.clearInterval(timer);
    document.removeEventListener('visibilitychange', onVisibility);
  };
}
