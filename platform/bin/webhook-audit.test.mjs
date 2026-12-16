import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const platformRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (name) => fs.readFileSync(path.join(platformRoot, name), 'utf8');

test('every public webhook schedules a best-effort audit log', () => {
  for (const [file, name] of [
    ['app/api/webhook/bot-notify/route.ts', 'bot-notify'],
    ['app/api/webhook/resume-chat/route.ts', 'resume-chat'],
    ['app/meego-webhook/route.ts', 'meego-webhook'],
  ]) {
    const route = read(file);
    assert.match(route, /const denied = rejectWebhook/);
    assert.match(route, /recordWebhookAudit/);
    assert.match(route, new RegExp(`recordWebhookAudit\\('${name}'`));
    assert.match(route, /void recordWebhookAudit/);
  }
  const audit = read('module/webhooks/audit.ts');
  assert.match(audit, /weacon_webhook_logs/);
  assert.match(audit, /\[REDACTED\]/);
  assert.match(audit, /backgroundLogs\.enqueue/);
  assert.match(audit, /RETENTION_DAYS = 14/);
  assert.match(audit, /DELETE FROM weacon_webhook_logs/);
});

test('super admin exposes paginated webhook log inspection', () => {
  for (const routeFile of [
    'app/api/super-admin/webhook-logs/route.ts',
    'app/api/super-admin/webhook-logs/[logId]/route.ts',
  ]) {
    const route = read(routeFile);
    assert.match(route, /requireSuperAdmin\(\)/);
    assert.match(route, /ensureWebhookAuditSchema\(\)/);
  }
  assert.match(read('app/super-admin-view.tsx'), /Webhook 日志/);
  const view = read('app/super-admin-webhook-logs.tsx');
  assert.match(view, /URL Query/);
  assert.match(view, /请求 Body \/ 输入参数/);
  assert.match(view, /响应 Body \/ 输出参数/);
  assert.match(view, /错误日志/);
  assert.match(view, /RangePicker/);
  assert.match(view, /搜索 URL 或错误信息/);
  assert.match(read('module/webhooks/logs.ts'), /SELECT id, webhook_name, request_method, request_url, response_status/);
  assert.match(read('module/webhooks/logs.ts'), /getWebhookLog/);
  const schema = read('module/rds/schema.ts');
  assert.match(schema, /ensureWebhookAuditSchema/);
  assert.match(schema, /webhookAuditSchema \?\?= assertAppliedMigration\('Webhook 日志', '038', '625ec38c/);
});
