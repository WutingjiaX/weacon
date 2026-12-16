import { applyMigration } from './migrate-rds-schema.mjs';
import { testSocket } from './test-socket.mjs';
if (!testSocket) throw new Error('Run pnpm run test:sql for a disposable MySQL instance');
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import test from 'node:test';
import mysql from 'mysql2/promise';
import ts from 'typescript';

const read = (file) => readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
const fullMigration = read('module/rds/migrations/062_runtime_schedules_restart.sql');
const migration = fullMigration.slice(fullMigration.indexOf('-- Expand-only. Database-maintained'));
const checksum = createHash('sha256').update(fullMigration).digest('hex');
const legacySequence = "COALESCE(CAST(JSON_EXTRACT(request_payload, '$.sequence') AS UNSIGNED), 0)";
const legacyOrder = `CASE WHEN status NOT IN ('done', 'failed') THEN 1 ELSE 0 END DESC,
  ${legacySequence} DESC, created_at DESC, action_id DESC`;

function load(file, modules, globals = {}) {
  const exported = {};
  const compiled = ts.transpileModule(read(file), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  new Function('exports', 'require', ...Object.keys(globals), compiled)(exported, (name) => {
    assert.ok(Object.hasOwn(modules, name), `unexpected import ${name}`);
    return modules[name];
  }, ...Object.values(globals));
  return exported;
}

function runtime(pool) {
  const reads = [];
  const timers = new Map();
  const globals = {};
  const adapter = (client) => ({
    queryWeaconRows: async (sql, args = []) => {
      reads.push({ sql, args });
      return (await client.query(sql, args))[0];
    },
    queryOneWeaconRow: async (sql, args = []) => {
      reads.push({ sql, args });
      return (await client.query(sql, args))[0][0] ?? null;
    },
    executeWeacon: async (sql, args = []) => (await client.query(sql, args))[0],
  });
  const rds = { ...adapter(pool), withWeaconTransaction: async (fn) => {
    const connection = await pool.getConnection();
    const tx = adapter(connection);
    try {
      await connection.beginTransaction();
      const result = await fn({ query: tx.queryWeaconRows, queryOne: tx.queryOneWeaconRow, execute: tx.executeWeacon });
      await connection.commit();
      return result;
    } catch (error) { await connection.rollback(); throw error; }
    finally { connection.release(); }
  } };
  const schema = load('module/rds/schema.ts', { 'server-only': {}, './index': rds });
  const api = load('module/agents/restart.ts', {
    'server-only': {}, 'node:crypto': { randomUUID }, '../rds': rds, '../rds/schema': schema,
    './registry': {
      getAgent: (id) => rds.queryOneWeaconRow('SELECT * FROM weacon_agents WHERE agent_id = ?', [id]),
      composeNotificationTitle: () => 'restart outcome',
      dispatchAction: async (_id, action) => ({ ok: true, body: { ok: true, result:
        action.payload?.operation === 'probe' ? { supported: true } : { receipt: null } } }),
    },
  }, { globalThis: globals,
    setTimeout(fn, ms) { const timer = { unref() {} }; timers.set(timer, { fn, ms }); return timer; },
    clearTimeout(timer) { timers.delete(timer); },
  });
  return { api, reads, timers, state: () => globals[Symbol.for('weacon.agent-restart-runtime')] };
}

async function waitFor(predicate) {
  const deadline = Date.now() + 5_000;
  while (!predicate()) {
    assert.ok(Date.now() < deadline, 'background recovery did not finish');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

test('restart queries preserve old behavior and use bounded index access on MySQL', async (t) => {
  const database = `weacon_restart_test_${randomUUID().replaceAll('-', '')}`;
  const config = { socketPath: testSocket, user: 'root', timezone: 'Z', supportBigNumbers: true, bigNumberStrings: true };
  const connection = await mysql.createConnection(config);
  await connection.query(`CREATE DATABASE \`${database}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`);
  const pool = mysql.createPool({ ...config, database, connectionLimit: 8 });
  const rows = async (sql, args = []) => (await pool.query(sql, args))[0];
  const insert = (id, agent, status, payload, type = 'restart-agent') => pool.query(
    `INSERT INTO weacon_action_dispatches (action_id, agent_id, action_type, status, request_payload)
     VALUES (?, ?, ?, ?, ?)`, [id, agent, type, status, payload === null ? null : JSON.stringify(payload)],
  );
  const initial = read('module/rds/migrations/001_weacon_schema.sql');
  const tableDdl = (name) => initial.match(new RegExp(`CREATE TABLE IF NOT EXISTS \x60${name}\x60[\\s\\S]*?;`))[0];
  const scalarCases = [undefined, null, 0, 12, -2, 1.5, 0.5, -0.5, true, false, {}, [],
    '12', 'bad', '12x', ' 12', '+00012junk', '1.5', '1e2', '-2',
    '18446744073709551615', '18446744073709551616', '-18446744073709551616', 1e100, -1e100];
  try {
    for (const name of ['weacon_schema_migrations', 'weacon_action_dispatches', 'weacon_agents', 'weacon_notifications']) {
      await pool.query(tableDdl(name));
    }
    for (const agent of ['history', 'sequence', 'pending', 'ties', 'coercion']) {
      await pool.query("INSERT INTO weacon_agents (agent_id, ip, port, instance_id, owner_sso_id) VALUES (?, '127.0.0.1', 1, 'old', 'owner')", [agent]);
    }
    for (const [i, sequence] of scalarCases.entries()) {
      await insert(`coercion-${String(i).padStart(3, '0')}`, 'coercion', 'done', { sequence, notificationWritten: 1 });
    }
    const decimalCases = ['1.5', '0.5', '-0.5', '999999999999999999999999999999', '-999999999999999999999999999999',
      '18446744073709551615', '9223372036854775808', '-9223372036854775809'];
    for (const [i, value] of decimalCases.entries()) {
      await pool.query(`INSERT INTO weacon_action_dispatches (action_id, agent_id, action_type, status, request_payload)
        VALUES (?, 'coercion', 'restart-agent', 'done', JSON_OBJECT('sequence', CAST(? AS DECIMAL(65,5)), 'notificationWritten', 1))`, [`decimal-${i}`, value]);
    }
    // An invalid sequence in another action must never affect that action's writes.
    await insert('other-type', 'coercion', 'running', { sequence: 'not a number' }, 'exec');
    await insert('sql-null', 'coercion', 'done', null);
    for (let start = 0; start < 60_000; start += 1_000) {
      const batch = Array.from({ length: 1_000 }, (_, offset) => {
        const n = start + offset;
        return [`history-${String(n).padStart(6, '0')}`, 'history', n < 50_000 ? 'exec' : 'restart-agent', 'done',
          JSON.stringify({ sequence: n, notificationWritten: 1 })];
      });
      await pool.query('INSERT INTO weacon_action_dispatches (action_id, agent_id, action_type, status, request_payload) VALUES ?', [batch]);
    }

    await t.test('online expansion preserves historical JSON coercions and old writes', async () => {
      for (const statement of migration.split(/;\s*(?:\n|$)/).map((sql) => sql.trim()).filter(Boolean)) await pool.query(statement);
      const compare = async () => {
        const result = await rows(`SELECT action_id, CAST(restart_sequence AS CHAR) AS indexed_value,
          CAST(${legacySequence} AS CHAR) AS legacy_value FROM weacon_action_dispatches
          WHERE agent_id = 'coercion' AND action_type = 'restart-agent'`);
        for (const row of result) assert.equal(row.indexed_value, row.legacy_value, row.action_id);
      };
      await compare();
      for (const [i, sequence] of scalarCases.entries()) await insert(`old-writer-${i}`, 'coercion', 'done', { sequence, notificationWritten: 1 });
      await compare();
      for (const [i, notificationWritten] of [undefined, null, 0, 1, '1', '01', true, false, {}, []].entries()) {
        await insert(`marker-${i}`, 'coercion', i % 2 ? 'done' : 'unknown', { notificationWritten });
      }
      const markers = await rows(`SELECT action_id, restart_needs_check,
        CASE WHEN status NOT IN ('done', 'failed') OR COALESCE(JSON_UNQUOTE(JSON_EXTRACT(request_payload, '$.notificationWritten')), '0') <> '1'
          THEN 1 ELSE 0 END AS legacy_value FROM weacon_action_dispatches WHERE action_id LIKE 'marker-%'`);
      for (const row of markers) assert.equal(row.restart_needs_check, Number(row.legacy_value), row.action_id);
      const flags = await rows(`SELECT restart_pending, restart_needs_check FROM weacon_action_dispatches WHERE action_id = 'sql-null'`);
      assert.deepEqual(flags, [{ restart_pending: 0, restart_needs_check: 1 }]);
      await pool.query("UPDATE weacon_action_dispatches SET status = 'unknown', request_payload = JSON_OBJECT('sequence', 7, 'notificationWritten', 1) WHERE action_id = 'sql-null'");
      assert.deepEqual(await rows("SELECT restart_sequence, restart_pending, restart_needs_check FROM weacon_action_dispatches WHERE action_id = 'sql-null'"),
        [{ restart_sequence: '7', restart_pending: 1, restart_needs_check: 1 }]);
      await pool.query("UPDATE weacon_action_dispatches SET status = 'done' WHERE action_id = 'sql-null'");
      assert.equal((await rows("SELECT restart_needs_check FROM weacon_action_dispatches WHERE action_id = 'sql-null'"))[0].restart_needs_check, 0);
      await pool.query('INSERT INTO weacon_schema_migrations (version, name, checksum) VALUES (?, ?, ?), (?, ?, ?)',
        ['058', 'legacy base', createHash('sha256').update(read('module/rds/migrations/058_chat_status.sql')).digest('hex'), '062', 'restart query indexes', checksum]);
      const current = '089_chat_lineage_message_source.sql';
      await pool.query('INSERT INTO weacon_schema_migrations (version, name, checksum) VALUES (?, ?, ?)',
        ['089', current, createHash('sha256').update(read('module/rds/migrations/' + current)).digest('hex')]);
    });

    await t.test('latest, pending, same-second and missing-sequence ordering matches the old SQL', async () => {
      await insert('pending-low', 'pending', 'unknown', { sequence: 1 });
      await insert('terminal-high', 'pending', 'done', { sequence: 999, notificationWritten: 1 });
      for (const id of ['tie-a', 'tie-b']) await insert(id, 'ties', 'done', { notificationWritten: 1 });
      await pool.query("UPDATE weacon_action_dispatches SET created_at = '2026-10-28 00:00:00' WHERE agent_id = 'ties'");
      const f = runtime(pool);
      for (const agent of ['history', 'pending', 'ties', 'coercion', 'missing-agent']) {
        const legacy = await rows(`SELECT action_id FROM weacon_action_dispatches WHERE agent_id = ? AND action_type = 'restart-agent' ORDER BY ${legacyOrder} LIMIT 1`, [agent]);
        assert.equal((await f.api.getRestartState(agent))?.actionId, legacy[0]?.action_id, agent);
      }
      assert.equal(await f.api.getRestartState('ties', 'history-059999'), null);
    });

    await t.test('concurrent restart submissions preserve the locked global maximum sequence', async () => {
      await insert('sequence-old', 'sequence', 'done', { sequence: 12, notificationWritten: 1 });
      await insert('sequence-newer-time', 'sequence', 'failed', { sequence: 5, notificationWritten: 1 });
      const agent = (await rows("SELECT * FROM weacon_agents WHERE agent_id = 'sequence'"))[0];
      const f = runtime(pool);
      const [first, second] = await Promise.all([f.api.requestRestart(agent), f.api.requestRestart(agent)]);
      assert.equal(first.actionId, second.actionId);
      const stored = (await rows('SELECT restart_sequence FROM weacon_action_dispatches WHERE action_id = ?', [first.actionId]))[0];
      assert.equal(stored.restart_sequence, '13');
      assert.equal(await f.api.hasPendingRestart('sequence'), true);
    });

    await t.test('startup recovery pages through every pending restart and notification debt', async () => {
      for (let n = 0; n < 225; n++) await insert(`recover-${String(n).padStart(3, '0')}`, 'pending', n % 2 ? 'unknown' : 'failed',
        { sequence: n, ...(n % 2 ? { notificationWritten: 1 } : {}) });
      const expected = await rows(`SELECT action_id FROM weacon_action_dispatches WHERE action_type = 'restart-agent'
        AND (status NOT IN ('done', 'failed') OR COALESCE(JSON_UNQUOTE(JSON_EXTRACT(request_payload, '$.notificationWritten')), '0') <> '1') ORDER BY action_id`);
      const f = runtime(pool);
      f.api.startRestartRuntime();
      await waitFor(() => f.state()?.monitors.size === expected.length);
      assert.deepEqual([...f.state().monitors.keys()], expected.map((row) => row.action_id));
      const pages = f.reads.filter(({ sql }) => sql.includes('restart_needs_check = 1'));
      assert.equal(pages.length, Math.floor(expected.length / 100) + 1);
      assert.ok(pages.slice(1).every(({ sql }) => sql.includes('AND action_id > ?')));
      f.api.startRestartRuntime();
      assert.equal(f.reads.filter(({ sql }) => sql.includes('restart_needs_check = 1')).length, pages.length);
    });

    await t.test('production query shapes use indexes without filesort on 60,000 history rows', async () => {
      await pool.query('ANALYZE TABLE weacon_action_dispatches');
      const f = runtime(pool);
      await f.api.getRestartState('history');
      await f.api.requestRestart((await rows("SELECT * FROM weacon_agents WHERE agent_id = 'history'"))[0]);
      f.api.resumeAgentRestarts('history');
      await waitFor(() => f.state()?.discoveries.get('history')?.pending === false);
      f.api.startRestartRuntime();
      const expected = Number((await rows('SELECT COUNT(*) AS n FROM weacon_action_dispatches WHERE restart_needs_check = 1'))[0].n);
      await waitFor(() => f.state()?.monitors.size === expected);
      const cases = [
        ['latest', f.reads.find(({ sql }) => sql.includes('ORDER BY restart_pending') && !sql.includes('restart_pending = 1')), 'idx_restart_latest', 1],
        ['pending', f.reads.find(({ sql }) => sql.includes('restart_pending = 1') && sql.includes('ORDER BY')), 'idx_restart_latest', 1],
        ['sequence', f.reads.find(({ sql }) => sql.includes('SELECT restart_sequence AS sequence')), 'idx_restart_sequence', 1],
        ['heartbeat', f.reads.find(({ sql }) => sql.includes('SELECT action_id, agent_id, status FROM') && sql.includes('restart_pending = 1')), 'idx_restart_latest', 1],
        ['recovery', f.reads.find(({ sql }) => sql.includes('restart_needs_check = 1')), 'idx_restart_recovery', 100],
      ];
      for (const [name, entry, index, maxRows] of cases) {
        assert.ok(entry, name);
        const started = performance.now();
        const plan = (await rows(`EXPLAIN ANALYZE ${entry.sql}`, entry.args))[0].EXPLAIN;
        assert.ok(plan.includes(index), `${name}: ${plan}`);
        assert.doesNotMatch(plan, /Sort:|Table scan on weacon_action_dispatches/);
        const access = plan.split('\n').find((line) => line.includes(index));
        const actual = access.match(/actual time=[\d.]+\.\.[\d.]+ rows=(\d+)/);
        assert.ok(actual, plan);
        assert.ok(Number(actual[1]) <= maxRows, `${name}: ${plan}`);
        t.diagnostic(`${name}: ${(performance.now() - started).toFixed(2)}ms including EXPLAIN, ${actual[1]} index rows`);
      }
    });

    await t.test('retrying the self-hosted migration preserves indexes and existing rows', async () => {
      const snapshot = async () => ({
        columns: await rows("SELECT COLUMN_NAME, COLUMN_TYPE, GENERATION_EXPRESSION FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'weacon_action_dispatches' AND COLUMN_NAME LIKE 'restart_%' ORDER BY ORDINAL_POSITION", [database]),
        indexes: await rows("SELECT DISTINCT INDEX_NAME FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'weacon_action_dispatches' AND INDEX_NAME LIKE 'idx_restart_%' ORDER BY INDEX_NAME", [database]),
        total: await rows('SELECT COUNT(*) AS n FROM weacon_action_dispatches'),
      });
      const before = await snapshot();
      assert.ok(before.columns.length >= 4);
      assert.deepEqual(before.indexes.map(i => i.INDEX_NAME), ['idx_restart_latest', 'idx_restart_recovery', 'idx_restart_sequence']);
      assert.equal(await applyMigration(pool, '062_runtime_schedules_restart.sql'), null);
      assert.deepEqual(await snapshot(), before);
    });
  } finally {
    await pool.end();
    await connection.query(`DROP DATABASE \`${database}\``);
    await connection.end();
  }
});
