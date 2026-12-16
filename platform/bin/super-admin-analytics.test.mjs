import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (relative) => fs.readFileSync(path.join(root, relative), 'utf8');
const route = read('app/api/super-admin/analytics/bot-ctr/route.ts');
const report = read('module/analytics/report.ts');
const view = read('app/super-admin-analytics.tsx');
const adminView = read('app/super-admin-view.tsx');

test('analytics report is super-admin scoped with bounded filters', () => {
  assert.match(route, /requireSuperAdmin\(\)/);
  assert.match(route, /BOT_ANALYTICS_DAYS\.includes/);
  assert.doesNotMatch(route, /environment/);
  assert.match(route, /BOT_CARD_TYPES/);
  assert.match(route, /BOT_PROVIDERS/);
});

test('bot conversion aggregates once per push and caps previous-period conversions', () => {
  assert.match(report, /GROUP BY correlation_id/);
  assert.match(report, /MIN\(CASE WHEN event_name = 'bot_link_clicked'/);
  assert.match(report, /MIN\(CASE WHEN event_name = 'bot_landing_opened'/);
  assert.match(report, /MIN\(CASE WHEN event_name = 'bot_answer_submitted'/);
  assert.match(report, /const replyEligible = rows\.filter/);
  assert.match(report, /answerRate: replyEligible\.length > 0 \? answered \/ replyEligible\.length/);
  assert.match(report, /previous: metrics\(previous, bounds\.from\)/);
  assert.match(report, /Math\.max\(0, row\.clickCount - 1\)/);
  assert.match(report, /SHANGHAI_OFFSET_MS/);
});

test('super-admin metrics tab exposes funnel, trend, breakdown, and quality views', () => {
  assert.match(adminView, /key: 'analytics'/);
  assert.match(adminView, /<SuperAdminAnalytics \/>/);
  assert.match(view, /推送转化漏斗/);
  assert.match(view, /<TrendChart rows=\{report\.trend\}/);
  assert.match(view, /卡片类型表现/);
  assert.match(view, /卡片回答率/);
  assert.match(view, /数据质量与口径/);
  assert.match(view, /每日用户指标/);
  assert.match(view, /模块进入与停留/);
  assert.match(view, /任务右侧栏 Tab/);
  assert.match(report, /LEFT JOIN weacon_users/);
  assert.match(report, /engagement_interval_recorded/);
  assert.match(report, /surface_item_selected/);
  assert.match(report, /JOIN weacon_team_members/);
  assert.match(view, /mode="multiple"/);
  assert.match(view, /disabled=\{selectedTeam !== undefined\}/);
  assert.match(view, /team\?\.userIds \?\? null/);
  assert.match(report, /REPORT_CACHE_TTL_MS = 30_000/);
  assert.match(report, /if \(!userMap\.has\(row\.actor_sso_id\)\)/);
});
