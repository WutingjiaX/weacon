import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (file) => fs.readFile(path.join(root, file), 'utf8');

test('user Bot diagnostics cover ingress, Agent conclusion, reply delivery, and super-admin inspection', async () => {
  const [migration, logs, runtime, store, listRoute, detailRoute, view] = await Promise.all([
    read('module/rds/migrations/050_scheduled_task_trigger_identity.sql'),
    read('module/user-bot-gateway/logs.ts'),
    read('module/user-bot-gateway/runtime.ts'),
    read('module/user-bot-gateway/store.ts'),
    read('app/api/super-admin/user-bot-logs/route.ts'),
    read('app/api/super-admin/user-bot-logs/[traceId]/route.ts'),
    read('app/super-admin-user-bot-logs.tsx'),
  ]);
  assert.match(migration, /CREATE TABLE IF NOT EXISTS `weacon_user_bot_logs`/);
  assert.match(migration, /UNIQUE KEY `uniq_user_bot_log_event`/);
  assert.match(logs, /RETENTION_DAYS = 14/);
  assert.match(logs, /SENSITIVE_KEYS/);
  assert.match(logs, /createHash\('sha256'\)/);
  assert.match(runtime, /lark_event_received/);
  assert.match(runtime, /inbox_claimed/);
  assert.match(runtime, /outcome\.kind === 'deferred'/);
  assert.match(runtime, /bot_connection_unavailable/);
  assert.match(runtime, /reply_retry_scheduled/);
  assert.match(store, /classifyIncomingBotMessage/);
  assert.doesNotMatch(store, /if \(settled\) \{\s*const row = await queryOneWeaconRow/);
  assert.match(store, /agent_turn_completed/);
  assert.match(store, /agent_turn_failed/);
  assert.match(listRoute, /requireSuperAdmin\(\)/);
  assert.match(detailRoute, /requireSuperAdmin\(\)/);
  assert.match(view, /User Bot 时间线/);
});
