import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const platformRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const route = fs.readFileSync(path.join(platformRoot, 'app/api/webhook/bot-notify/route.ts'), 'utf8');
const service = fs.readFileSync(path.join(platformRoot, 'module/webhooks/bot-notify.ts'), 'utf8');
const middleware = fs.readFileSync(path.join(platformRoot, 'proxy.ts'), 'utf8');
const docs = fs.readFileSync(path.join(platformRoot, '../docs/integrations.md'), 'utf8');
const superAdminView = fs.readFileSync(path.join(platformRoot, 'app/super-admin-view.tsx'), 'utf8');
const superAdminApi = fs.readFileSync(path.join(platformRoot, 'app/lib/superAdminApi.ts'), 'utf8');
const dropMigration = path.join(platformRoot, 'module/rds/migrations/038_drop_webhook_tokens.sql');
const migrationDir = path.join(platformRoot, 'module/rds/migrations');
const localSchema = fs.readdirSync(migrationDir).filter(file => file.endsWith('.sql')).map(file => fs.readFileSync(path.join(migrationDir, file), 'utf8')).join('\n');

test('bot notify webhook requires explicit opt-in for the JSON POST API', () => {
  assert.match(middleware, /pathname\.startsWith\(['"]\/api\/webhook\/['"]\)/);
  assert.match(route, /export async function POST/);
  assert.match(route, /sendBotNotifyWebhook/);
  assert.match(route, /Invalid JSON object/);
  assert.match(route, /MAX_WEBHOOK_BYTES = 64 \* 1024/);
  assert.match(route, /rejectWebhook\(req\)/);
  assert.ok(route.indexOf('if (denied)') < route.indexOf('await req.text()'));
});

test('webhook token configuration is removed while destructive cleanup stays deferred', () => {
  assert.doesNotMatch(superAdminView, /Webhook Tokens|SuperAdminWebhookTokens/);
  assert.doesNotMatch(superAdminApi, /webhookTokens|createWebhookToken|deleteWebhookToken/);
  assert.equal(fs.existsSync(dropMigration), false);
  assert.doesNotMatch(localSchema, /CREATE TABLE IF NOT EXISTS webhook_tokens/);
  for (const relativePath of [
    'module/webhooks/auth.ts',
    'module/webhooks/tokens.ts',
    'app/super-admin-webhook-tokens.tsx',
    'app/api/super-admin/webhook-tokens/route.ts',
  ]) {
    assert.equal(fs.existsSync(path.join(platformRoot, relativePath)), false, `${relativePath} should be removed`);
  }
});

test('bot notify resolves exactly one supported group target', () => {
  assert.match(service, /exactly one of taskid, requirementid, groupid, or meegoid is required/);
  assert.match(service, /FROM weacon_tasks t/);
  assert.match(service, /FROM weacon_requirements WHERE id = \?/);
  assert.match(service, /FROM weacon_requirement_meego_links ml/);
  assert.match(service, /r\.feishu_chat_id AS group_id/);
});

test('bot notify shares agent notification semantics and bot selection', () => {
  assert.match(service, /buildAgentNotificationCard/);
  assert.match(service, /\['info', 'success', 'warning', 'error'\]/);
  assert.match(service, /getWebhookUserBotNotificationConfig/);
  assert.match(service, /sendGroupCardMessage/);
  assert.match(service, /function optionalBotId[\s\S]*if \(!normalized\) return undefined/);
});

test('webhook maintenance contract is documented', () => {
  assert.match(docs, /WEACON_WEBHOOK_SECRET/);
  assert.match(docs, /Authorization/);
  for (const field of ['botid', 'taskid', 'requirementid', 'groupid', 'meegoid', 'title', 'message', 'json', 'level']) {
    assert.match(docs, new RegExp(`\\b${field}\\b`));
  }
});
