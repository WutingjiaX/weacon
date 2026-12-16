import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (relative) => fs.readFileSync(path.join(root, relative), 'utf8');
const migration = read('module/rds/migrations/011_analytics_events.sql');
const botLinks = read('module/analytics/bot-links.ts');
const clickRoute = read('app/api/analytics/bot-click/route.ts');
const landingRoute = read('app/api/analytics/bot-landing/route.ts');
const tasksView = read('app/tasks-view.tsx');
const middleware = read('proxy.ts');
const notifiers = [
  read('module/bot/chat-notifier.ts'),
  read('module/bot/collaboration-notifier.ts'),
  read('module/bot/chat-attention-notifier.ts'),
].join('\n');

test('bot analytics migration supports idempotent events and push correlation', () => {
  assert.match(migration, /CREATE TABLE IF NOT EXISTS `weacon_analytics_events`/);
  assert.match(migration, /UNIQUE KEY `uk_analytics_event_id` \(`event_id`\)/);
  assert.match(migration, /KEY `idx_analytics_correlation` \(`correlation_id`,`event_name`\)/);
});

test('bot links are retry-stable, signed, and only redirect to the tasks page', () => {
  assert.match(botLinks, /createHash\('sha256'\)/);
  assert.match(botLinks, /input\.cardType}:\$\{input\.idempotencyKey/);
  assert.match(botLinks, /eventId: input\.link\.pushId/);
  assert.match(botLinks, /audience: TOKEN_AUDIENCE/);
  assert.match(botLinks, /noTimestamp: true/);
  assert.doesNotMatch(botLinks, /expiresIn:/);
  assert.match(botLinks, /destination\.startsWith\('\/tasks\?'\)/);
  assert.match(clickRoute, /parseTrackedBotLink/);
  assert.match(clickRoute, /void recordAnalyticsBestEffort/);
  assert.doesNotMatch(clickRoute, /await (?:findBotPush|recordAnalyticsBestEffort)/);
  assert.match(clickRoute, /NextResponse\.redirect\(botLandingUrl\(link\), 302\)/);
  assert.match(middleware, /pathname === '\/api\/analytics\/bot-click'/);
});

test('all link-bearing bot cards record sends and authenticated landings', () => {
  assert.equal((notifiers.match(/await recordBotPushSent/g) ?? []).length, 4);
  assert.equal((notifiers.match(/createTrackedBotLink\(\{/g) ?? []).length, 4);
  assert.match(landingRoute, /push\.actor_sso_id !== identity\.ssoId/);
  assert.match(landingRoute, /push\.task_id !== taskId/);
  assert.match(landingRoute, /push\.entity_id !== chatId/);
  assert.match(tasksView, /!activeChat/);
  assert.match(tasksView, /api\/analytics\/bot-landing/);
  assert.match(tasksView, /sessionStorage/);
});
