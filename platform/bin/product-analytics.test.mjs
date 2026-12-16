import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

const read = (path) => readFile(new URL(`../${path}`, import.meta.url), 'utf8');

test('first-phase product analytics declares all twelve events', async () => {
  const source = await read('module/analytics/events.ts');
  for (const name of [
    'page_viewed', 'devbox_bind_started', 'devbox_bound', 'devbox_bind_failed',
    'task_create_started', 'task_created', 'task_create_failed', 'task_opened',
    'chat_created', 'prompt_submitted', 'assistant_turn_completed', 'assistant_turn_failed',
  ]) assert.match(source, new RegExp(`'${name}'`));
});

test('Lark card answers record low-sensitivity success and failure conclusions', async () => {
  const events = await read('module/analytics/events.ts');
  const route = await read('app/api/lark/card-callback/route.ts');
  const runtime = await read('module/lark/card-interaction-runtime.ts');
  for (const name of ['bot_answer_submitted', 'bot_answer_failed']) {
    assert.match(events, new RegExp(`'${name}'`));
    assert.match(`${route}\n${runtime}`, new RegExp(`'${name}'`));
  }
  assert.match(runtime, /actorSsoId: row\.actor_sso_id/);
  assert.match(runtime, /correlationId: row\.push_id/);
  assert.match(runtime, /question_count: row\.question_count/);
  assert.doesNotMatch(runtime, /properties:\s*\{\s*answers\b/);
});

test('engagement analytics uses reusable session, interval, and surface events', async () => {
  const events = await read('module/analytics/events.ts');
  const client = await read('app/lib/analytics.ts');
  const route = await read('app/api/analytics/events/route.ts');
  for (const name of ['app_session_started', 'engagement_interval_recorded', 'surface_opened', 'surface_item_selected']) {
    assert.match(events, new RegExp(`'${name}'`));
    assert.match(route, new RegExp(`'${name}'`));
  }
  assert.match(client, /SESSION_TIMEOUT_MS = 30 \* 60 \* 1000/);
  assert.match(client, /ENGAGEMENT_INTERVAL_MS = 60_000/);
  assert.match(client, /document\.visibilityState === 'visible'/);
  assert.match(client, /while \(durationMs > 0\)/);
  assert.match(client, /navigation\?\.type === 'navigate'/);
  assert.match(route, /Math\.min\(Math\.round\(Number\(body\.durationMs\)\), 60_000\)/);
});

test('task right panel records explicit opens and tab selections', async () => {
  const shell = await read('app/components/AppShell.tsx');
  const panel = await read('app/components/TaskRightPanel.tsx');
  const route = await read('app/api/analytics/events/route.ts');
  assert.match(shell, /trackSurfaceOpened\('tasks', 'task_right_panel', 'user'\)/);
  assert.match(panel, /trackSurfaceItemSelected\('tasks', 'task_right_panel', tab, activeTab\)/);
  assert.match(panel, /setAnalyticsSurfaceItem\('task_right_panel', activeTab/);
  assert.match(route, /const SURFACE_ITEMS = new Set\(\[[^\]]*'lineage'/);
});

test('analytics insert has one placeholder for every bound value', async () => {
  const source = await read('module/analytics/events.ts');
  const insert = source.match(/`INSERT INTO weacon_analytics_events[\s\S]+?ON DUPLICATE KEY UPDATE[^`]+`/)?.[0];
  assert.ok(insert, 'analytics INSERT statement is missing');
  assert.equal(insert.match(/\?/g)?.length, 17);
});

test('browser analytics is authenticated and restricted to non-conclusion events', async () => {
  const route = await read('app/api/analytics/events/route.ts');
  assert.match(route, /SESSION_COOKIE_NAME/);
  assert.match(route, /page_viewed.*devbox_bind_started.*task_create_started.*task_opened/s);
  assert.doesNotMatch(route, /CLIENT_EVENTS[^;]+assistant_turn_completed/s);
  assert.match(route, /actorSsoId: identity\.ssoId/);
  assert.match(route, /eventProperties\(eventName, body\.properties\)/);
  assert.match(route, /Buffer\.byteLength\(rawBody, 'utf8'\) > 8192/);
  assert.match(route, /teamId: null/);
});

test('prompt analytics stores aggregate metadata without prompt content', async () => {
  const send = await read('app/api/tasks/chat/send/route.ts');
  assert.match(send, /eventName: 'prompt_submitted'/);
  assert.match(send, /attachment_count: resources\.length/);
  assert.doesNotMatch(send, /properties:\s*\{[^}]*text/s);
});

test('terminal assistant events are callback-idempotent and skip interrupted turns', async () => {
  const callback = await read('app/api/callback/route.ts');
  assert.match(callback, /analyticsEventId\(completed \? 'assistant_turn_completed' : 'assistant_turn_failed', body\.actionId\)/);
  assert.match(callback, /body\.type === 'chat-failed' && p\.interrupted !== true/);
  assert.match(callback, /promptContext\?\.actor_sso_id \?\? chat\?\.owner_sso_id/);
});

test('prompt context is registered before dispatch and discarded on rejection', async () => {
  const send = await read('app/api/tasks/chat/send/route.ts');
  const context = send.indexOf("eventName: 'prompt_submitted'");
  const dispatch = send.indexOf('const dispatch = await dispatchUserTurn(');
  assert.ok(context >= 0 && context < dispatch);
  assert.match(send, /deleteAnalyticsEventBestEffort\(promptEventId\)/);
  assert.match(send, /markAnalyticsEventSucceededBestEffort\(promptEventId\)/);
});

test('unknown binding credentials cannot mint analytics correlation ids', async () => {
  const keys = await read('module/devbox/keys.ts');
  assert.match(keys, /if \(!row\) return \{ ok: false, reason: 'unknown auth key' \}/);
});

test('product funnel advances each actor through ordered event stages', async () => {
  const report = await read('module/analytics/report.ts');
  assert.doesNotMatch(report, /WITH visits AS/);
  assert.match(report, /`SELECT COUNT\(\*\) AS visited/);
  assert.match(report, /e\.occurred_at >= v\.visited_at/);
  assert.match(report, /e\.occurred_at >= b\.bound_at/);
  assert.match(report, /e\.occurred_at >= t\.task_at/);
  assert.match(report, /e\.occurred_at >= p\.prompt_at/);
});

test('last active only advances on human presence or explicit user actions', async () => {
  const report = await read('module/analytics/report.ts');
  const lastSeen = report.match(/MAX\(CASE\s+WHEN e\.event_name[\s\S]+?END\) AS last_seen_at/)?.[0];
  assert.ok(lastSeen, 'last active conditional aggregation is missing');
  for (const name of [
    'page_viewed', 'app_session_started', 'task_opened',
    'devbox_bind_started', 'task_create_started',
    'bot_landing_opened', 'surface_opened', 'surface_item_selected',
  ]) assert.match(lastSeen, new RegExp(`'${name}'`));
  assert.match(lastSeen, /event_name = 'prompt_submitted'/);
  assert.match(lastSeen, /JSON_UNQUOTE\(JSON_EXTRACT\(e\.properties, '\$\.trigger'\)\) = 'user'/);
  assert.match(lastSeen, /NOT EXISTS[\s\S]+?FROM weacon_scheduled_task_runs[\s\S]+?action_id = e\.correlation_id/);
  assert.match(lastSeen, /trigger[^=]+?= 'user'/s);
  assert.doesNotMatch(lastSeen, /assistant_turn_completed|assistant_turn_failed|engagement_interval_recorded|bot_push_sent/);
});

test('prompt analytics distinguishes user actions from scheduled automation', async () => {
  const send = await read('app/api/tasks/chat/send/route.ts');
  const scheduled = await read('module/scheduled-tasks/runtime.ts');
  assert.match(send, /eventName: 'prompt_submitted'[\s\S]+?trigger: 'user'/);
  assert.match(scheduled, /eventName: 'prompt_submitted'[\s\S]+?trigger: schedule\.trigger_source === 'manual' \? 'user' : 'scheduled'/);
});
