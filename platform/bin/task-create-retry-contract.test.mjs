import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (relative) => fs.readFileSync(path.join(root, relative), 'utf8');

test('task-create callbacks are fenced by the current action generation', () => {
  const callback = read('app/api/callback/route.ts');
  const registry = read('module/tasks/registry.ts');
  const migration = read('module/rds/migrations/039_task_create_retry_generation.sql');
  const schema = read('module/rds/schema.ts');
  assert.match(migration, /task_create_action_id/);
  assert.match(schema, /isTaskCreateRetrySchemaReady/);
  assert.match(schema, /assertAppliedMigration\('任务创建重试', '039', '0f01d4f2/);
  assert.doesNotMatch(schema, /任务创建重试需要 Weacon schema \$\{PREVIOUS_VERSION\}\/\$\{EXPECTED_VERSION\}/);
  assert.match(registry, /taskCreateActionIsCurrent/);
  assert.match(registry, /if \(!\(await isTaskCreateRetrySchemaReady\(\)\)\) return true/);
  assert.match(registry, /task_create_action_id = \? OR task_create_action_id IS NULL/);
  assert.match(callback, /ignored: 'stale-task-create-action'/);
  assert.match(callback, /body\.actionType === 'task-create' && !\(await taskCreateActionIsCurrent\(taskId, body\.actionId\)\)/);
});

test('fresh database migration adds a nullable task-create generation column', () => {
  const sql = read('module/rds/migrations/039_task_create_retry_generation.sql');
  assert.match(sql, /ADD COLUMN .task_create_action_id. varchar\(64\).*DEFAULT NULL/i);
});

test('shared DevBox users can atomically retry another owner task', () => {
  const retryRoute = read('app/api/tasks/[taskId]/retry/route.ts');
  const retryService = read('module/tasks/create-retry.ts');
  const tasksRoute = read('app/api/tasks/route.ts');
  const registry = read('module/tasks/registry.ts');
  assert.match(retryService, /数据库迁移完成后开放/);
  assert.match(retryRoute, /requireDevboxUse\(visibleTask\.agent_id, identity\)/);
  assert.match(retryService, /claimTaskCreateRetry\(taskId, actionId\)/);
  assert.doesNotMatch(registry, /claimTaskCreateRetry\(ssoId/);
  assert.match(tasksRoute, /includeAllAgentOwners = true/);
});

test('retry restores the original managed config payload', () => {
  const retryRoute = read('app/api/tasks/[taskId]/retry/route.ts');
  const retryService = read('module/tasks/create-retry.ts');
  const agents = read('module/agents/registry.ts');
  const schema = read('module/rds/migrations/001_weacon_schema.sql');
  assert.match(agents, /export async function getTaskCreatePayload/);
  assert.match(agents, /ORDER BY created_at ASC, action_id ASC\s+LIMIT 1/);
  assert.match(schema, /CREATE TABLE IF NOT EXISTS `weacon_action_dispatches`[\s\S]*?PRIMARY KEY \(`action_id`\)/);
  assert.match(retryService, /managedConfigs: originalPayload\?\.managedConfigs/);
  assert.match(retryRoute, /retryFailedTaskCreate\(params\.taskId\)/);
});
