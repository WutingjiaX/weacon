import { currentSchema } from './schema-test-contract.mjs';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import ts from 'typescript';

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
const current = currentSchema;
const agentSchema = { version: '075', checksum: createHash('sha256').update(read('module/rds/migrations/075_action_queries_and_agent_chats.sql')).digest('hex') };
const unified = { version: '074', checksum: createHash('sha256').update(read('module/rds/migrations/074_unified_agent_configs.sql')).digest('hex') };
const topic = { version: '054', checksum: createHash('sha256').update(read('module/rds/migrations/054_user_bot_topic_auto_reply.sql')).digest('hex') };
const previous = { version: '057', checksum: '6345d0d84a32df49982a505e99a3893dae27582c919bf20bd01a69d8ea962598' };
const archiveBridge = { version: '072', checksum: createHash('sha256').update(read('module/rds/migrations/072_local_folder_archive_bridge.sql')).digest('hex') };
const snapshot = { version: '062', checksum: createHash('sha256').update(read('module/rds/migrations/062_runtime_schedules_restart.sql')).digest('hex') };
const restartQuery = snapshot;
const future = { version: '999', checksum: 'future-additive-migration' };

function runtimeGate(rows) {
  const exported = {};
  const compiled = ts.transpileModule(read('module/rds/schema.ts'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  new Function('exports', 'require', compiled)(exported, (name) => {
    if (name === 'server-only') return {};
    assert.equal(name, './index');
    return { queryOneWeaconRow: async (_sql, params) => params
      ? rows.find((row) => row.version === params[0]) ?? null : rows[0] ?? null };
  });
  return exported;
}

// Exercise the exact gate used by both RDS and local-MySQL release startup,
// without connecting to a database or starting a release.
const launcher = read('bin/weacon-platform.js');
const start = launcher.indexOf('async function ensureDatabase(');
const begin = launcher.indexOf('\n', start) + 1;
const end = launcher.indexOf("  const db = await mysql.createConnection", begin);
assert.ok(start >= 0 && end > begin);
const releaseGate = new Function(`${launcher.slice(begin, end)}\nreturn assertCompatibleRows;`)();

const cases = [
  ['only 057 applied', [previous], false, false],
  ['072 predates the required unified storage migration', [archiveBridge, snapshot, topic, previous], false, false],
  ['074 predates the consolidated action and Agent schema', [unified, snapshot, topic, previous], false, false],
  [`${current.version} applied with exact checksum`, [current, agentSchema, unified, snapshot, topic, previous], true, true],
  [`${current.version} checksum mismatch below latest schema`, [future, { ...current, checksum: 'wrong' }, unified, snapshot], false, false],
  [`${current.version} checksum mismatch`, [{ ...current, checksum: 'wrong' }, topic, previous], false, false],
  ['newer schema includes required migrations', [future, current, agentSchema, unified, snapshot, topic, previous], true, true],
  [`newer schema skips required ${current.version}`, [future, unified, snapshot, topic, previous], false, false],
  [`newer schema includes invalid ${current.version}`, [future, { ...current, checksum: 'wrong' }, unified, snapshot, topic, previous], false, false],
  ['uninitialized schema', [], false, false],
];
for (const [name, rows, legacyAllowed, releaseAllowed] of cases) {
  test(`startup and runtime gates: ${name}`, async () => {
    const gate = runtimeGate(rows);
    for (const label of ['Weacon RDS', 'Weacon local MySQL']) {
      if (releaseAllowed) assert.equal(releaseGate(rows, label), true);
      else assert.throws(() => releaseGate(rows, label));
    }
    if (legacyAllowed) await gate.ensureWeaconSchema();
    else await assert.rejects(gate.ensureWeaconSchema());
    if (releaseAllowed) await gate.ensureActionQuerySchema();
    else await assert.rejects(gate.ensureActionQuerySchema());
    if (rows.some((row) => row.version === agentSchema.version && row.checksum === agentSchema.checksum)) {
      assert.equal(await gate.agentChatSchemaAvailable(), true);
    } else if (rows.some((row) => row.version === agentSchema.version)) {
      await assert.rejects(gate.agentChatSchemaAvailable(), /checksum mismatch/);
    } else {
      assert.equal(await gate.agentChatSchemaAvailable(), false);
    }
    if (legacyAllowed && rows.some((row) => row.version === restartQuery.version && row.checksum === restartQuery.checksum)) {
      await gate.ensureRestartQuerySchema();
    } else {
      await assert.rejects(gate.ensureRestartQuerySchema());
    }
    if (rows.some((row) => row.version === snapshot.version && row.checksum === snapshot.checksum)) {
      await gate.ensureAgentRuntimeSnapshotSchema();
    } else {
      await assert.rejects(gate.ensureAgentRuntimeSnapshotSchema(), /062/);
    }
    if (rows.some((row) => row.version === topic.version && row.checksum === topic.checksum)) {
      await gate.ensureUserBotTopicSchema();
    } else {
      await assert.rejects(gate.ensureUserBotTopicSchema());
    }
  });
}

test('runtime retries the gate after the required migration becomes available', async () => {
  const rows = [previous, topic];
  const gate = runtimeGate(rows);
  await assert.rejects(gate.ensureWeaconSchema(), new RegExp(current.version));
  rows.unshift(current);
  await gate.ensureWeaconSchema();
});

test('restart queries retry a missing schema gate after migration without scanning history', async () => {
  const rows = [previous];
  const gate = runtimeGate(rows);
  await assert.rejects(gate.ensureRestartQuerySchema(), new RegExp(current.version));
  rows.unshift(current, restartQuery);
  await gate.ensureRestartQuerySchema();
});
