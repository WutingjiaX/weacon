import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { groupInitializationLoader } from './group-initialization-test-loader.mjs';
import { auditMigrationSql } from './audit-schema.mjs';

const automatic = 'weacon_scheduled_task_runs';
const manual = 'weacon_scheduled_task_manual_runs';

function fixture(options = {}) {
  const calls = [];
  const row = { run_id: 'manual-run', owner_sso_id: 'owner', task_id: 'task', task_name: 'Task', chat_id: 'chat',
    config_json: { agent_id: 'agent', provider: 'codex', name: 'Review', follower_sso_ids: ['follower'] } };
  const load = groupInitializationLoader({
    'module/rds/schema': { ensureWeaconSchema: async () => {}, scheduledTaskTriggerSchemaAvailable: async () => options.expanded !== false },
    'module/rds': {
      queryOneWeaconRow: async (sql, params) => {
        calls.push({ kind: 'point', sql, params });
        if (sql.includes(manual)) { assert.notEqual(options.expanded, false); return row; }
        return options.automaticRow ?? null;
      },
      queryWeaconRows: async (sql, params) => { calls.push({ kind: 'list', sql, params }); return []; },
      executeWeacon: async (sql, params = []) => {
        calls.push({ kind: 'write', sql, params });
        if (sql.includes(manual)) { assert.notEqual(options.expanded, false); return { affectedRows: 1 }; }
        return { affectedRows: options.automaticUpdated ?? 0 };
      },
    },
    'module/agents/access': {}, 'module/auth/users': {},
  });
  return { storage: load('module/scheduled-tasks/run-storage.ts'), registry: load('module/scheduled-tasks/registry.ts'), calls, row };
}

test('the manual expansion passes the unchanged rolling-deployment audit without altering legacy tables', () => {
  const sql = readFileSync(new URL('../module/rds/migrations/062_runtime_schedules_restart.sql', import.meta.url), 'utf8');
  assert.deepEqual(auditMigrationSql(sql), []);
  assert.match(sql, /CREATE TABLE IF NOT EXISTS `weacon_scheduled_task_manual_runs`/);
  assert.doesNotMatch(sql, /ALTER TABLE `weacon_scheduled_task_runs`|DROP INDEX/);
});

test('before migration, existing point operations and history never reference the manual table', async () => {
  const f = fixture({ expanded: false });
  await f.registry.beginScheduledRun('run');
  await f.registry.getScheduledRunFollowers('action');
  await f.registry.listScheduledTaskRuns('owner', 'schedule');
  await f.registry.listQueuedScheduledRuns();
  await f.registry.recoverScheduledRuns();
  assert(f.calls.every(({ sql }) => !sql.includes(manual)));
});

test('history and the durable queue combine sources with correctly repeated owner filters', async () => {
  const f = fixture();
  await f.registry.listScheduledTaskRuns('owner', 'schedule');
  const history = f.calls.at(-1);
  assert(history.sql.includes(automatic) && history.sql.includes(manual));
  assert.match(history.sql, /UNION ALL/);
  assert.match(history.sql, /'scheduled' AS trigger_source, NULL AS trigger_request_id/);
  assert.match(history.sql, /'manual' AS trigger_source, trigger_request_id/);
  assert.deepEqual(history.params, ['owner', 'schedule', 'owner', 'schedule']);
  await f.registry.listQueuedScheduledRuns(17);
  assert.match(f.calls.at(-1).sql, /UNION ALL[\s\S]*ORDER BY created_at, run_id LIMIT 17$/);
});

test('all lifecycle transitions, callbacks and follower notifications find manual runs', async () => {
  const operations = [
    (registry) => registry.beginScheduledRun('run'),
    (registry) => registry.markScheduledRunDispatching('run'),
    (registry) => registry.markScheduledRunChatCreated('run', 'task'),
    (registry) => registry.finishScheduledRun('run', { status: 'running' }),
    (registry) => registry.finishScheduledRun('run', { status: 'failed', error: 'failed', clearChat: true }),
    (registry) => registry.settleScheduledRunByActionId('action', 'succeeded'),
    (registry) => registry.releaseScheduledRunTriggerNotification('action'),
  ];
  for (const operation of operations) {
    const f = fixture();
    await operation(f.registry);
    assert.equal(f.calls.length, 2);
    assert(f.calls[0].sql.includes(automatic));
    assert(f.calls[1].sql.includes(manual));
    assert.deepEqual(f.calls[0].params, f.calls[1].params);
  }
  const f = fixture();
  assert.deepEqual(await f.registry.getScheduledRunFollowers('action'), ['follower']);
  const notification = await f.registry.claimScheduledRunTriggerNotification('action');
  assert.equal(notification.chatId, 'chat');
  assert.equal(notification.ownerSsoId, 'owner');
});

test('successful automatic operations retain one-query behavior after expansion', async () => {
  const f = fixture({ automaticUpdated: 1, automaticRow: { config_json: { follower_sso_ids: [] } } });
  assert.equal(await f.registry.beginScheduledRun('run'), true);
  assert.equal(f.calls.length, 1);
  assert.deepEqual(await f.registry.getScheduledRunFollowers('action'), []);
  assert.equal(f.calls.length, 2);
  assert(f.calls.every(({ sql }) => !sql.includes(manual)));
});

test('lease recovery updates both tables even if automatic recovery affected rows', async () => {
  const f = fixture({ automaticUpdated: 3 });
  await f.registry.recoverScheduledRuns();
  assert.equal(f.calls.filter(({ sql }) => sql.includes(manual)).length, 2);
  assert.equal(f.calls.filter(({ sql }) => sql.includes(automatic)).length, 2);
});
