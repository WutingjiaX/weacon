import { testSocket } from './test-socket.mjs';
if (!testSocket) throw new Error('Run pnpm run test:sql for a disposable MySQL instance');
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import mysql from 'mysql2/promise';
import ts from 'typescript';

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');

function load(path, modules) {
  const exports = {};
  const code = ts.transpileModule(read(path), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  new Function('exports', 'require', code)(exports, (name) => {
    assert.ok(Object.hasOwn(modules, name), `unexpected import ${name}`);
    return modules[name];
  });
  return exports;
}

function migration(file) {
  return read(`module/rds/migrations/${file}`).split(/;\s*(?:\n|$)/).map((sql) => sql.trim()).filter(Boolean);
}

test('MySQL action queries preserve ordering, scope and cleanup semantics', async (t) => {
  const config = { socketPath: testSocket, user: 'root', timezone: 'Z' };
  const root = await mysql.createConnection(config);
  const database = `weacon_action_query_${randomUUID().replaceAll('-', '')}`;
  let pool;
  try {
    await root.query(`CREATE DATABASE \`${database}\``);
    pool = mysql.createPool({ ...config, database });
    const [setup, second, third] = await Promise.all([pool.getConnection(), pool.getConnection(), pool.getConnection()]);
    for (const connection of [setup, second, third]) {
      await connection.query("SET time_zone = '+00:00'");
      connection.release();
    }

    const migrate = async (file) => {
      const connection = await pool.getConnection();
      try {
        for (const sql of migration(file)) await connection.query(sql);
      } finally {
        connection.release();
      }
    };
    for (const file of ['001_weacon_schema.sql', '004_local_devices.sql', '048_agent_ws_transport.sql']) await migrate(file);

    const configDdl = migration('074_unified_agent_configs.sql')
      .find((sql) => sql.includes('CREATE TABLE IF NOT EXISTS `weacon_agent_configs`'));
    assert.ok(configDdl);
    await pool.query(configDdl);

    const queueTables = { sse: 'weacon_reverse_actions', ws: 'weacon_ws_actions' };
    const queueValues = [
      ['completed-legacy', 'file-read', '{"path":"/file"}', 'completed', '{"content":"file"}', '2025-01-01'],
      ['upload-legacy', 'chat-session-transfer', '{"operation":"upload-chunk","dataBase64":null}', 'completed', null, '2025-01-01'],
      ['running-search', 'chat-search', '{"query":"private"}', 'running', null, '2025-01-01'],
      ['file-list-directory', 'file-list', '{"operation":"list"}', 'completed', '{"files":[]}', '2025-01-01'],
      ['future-read', 'file-list', '{"operation":"read"}', 'delivered', null, '2099-01-01'],
    ];
    for (const table of Object.values(queueTables)) {
      await pool.query(`INSERT INTO ${table}
        (agent_id, action_id, action_type, request_payload, status, response_body, expires_at) VALUES ?`,
      [queueValues.map((row) => ['devbox', ...row])]);
    }
    await migrate('075_action_queries_and_agent_chats.sql');
    await migrate('075_action_queries_and_agent_chats.sql'); // A retry after all DDL succeeded.

    await t.test('dispatch window plus scoped and legacy callbacks gives the exact latest runs', async () => {
      await pool.query(`INSERT INTO weacon_agents (agent_id, ip, port, hostname)
        VALUES ('devbox', '127.0.0.1', 1, 'DevBox'), ('other', '127.0.0.1', 2, 'Other')`);
      const dispatches = [
        ['top-a', 'devbox', 'repo-clone', '2025-02-10'],
        ['top-b', 'devbox', 'repo-clone', '2025-02-10'],
        ['top-c', 'devbox', 'repo-clone', '2025-02-09'],
        ['old-scoped', 'devbox', 'repo-clone', '2025-02-01'],
        ['old-legacy', 'devbox', 'repo-clone', '2025-02-01'],
        ['old-mismatch', 'devbox', 'repo-clone', '2025-02-01'],
        ['skip', 'devbox', 'file-search', '2025-03-01'],
        ['other-dispatch', 'other', 'repo-clone', '2025-02-01'],
      ];
      await pool.query(`INSERT INTO weacon_action_dispatches
        (action_id, agent_id, action_type, status, created_at, updated_at) VALUES ?`,
      [dispatches.map(([id, owner, type, time]) => [id, owner, type, 'dispatched', '2025-01-01', time])]);
      await pool.query(`INSERT INTO weacon_callbacks (action_id, agent_id, type, created_at, action_type) VALUES ?`, [[
        ['old-scoped', 'devbox', 'progress', '2025-02-17', 'repo-clone'],
        ['old-scoped', null, 'done', '2025-02-16', 'repo-clone'],
        ['old-legacy', null, 'failed', '2025-02-15', 'repo-clone'],
        ['old-mismatch', 'other', 'done', '2025-02-14', 'repo-clone'],
        ['only', null, 'started', '2025-02-11', 'repo-clone'],
        ['only', 'devbox', 'done', '2025-02-13', 'repo-clone'],
        ['wrong-latest', 'devbox', 'progress', '2025-02-20', 'repo-clone'],
        ['wrong-latest', 'other', 'done', '2025-02-19', 'repo-clone'],
        ['other-dispatch', 'devbox', 'done', '2025-02-21', 'repo-clone'],
        ['skip', 'devbox', 'done', '2025-03-01', 'file-search'],
      ]]);
      let statement;
      const history = load('module/agents/action-history.ts', {
        'server-only': {},
        '../rds': {
          async queryWeaconRows(sql, params) {
            statement = { sql, params };
            return (await pool.execute(sql, params))[0];
          },
        },
        '../rds/schema': { ensureActionQuerySchema: async () => {} },
        './access': { requireDevboxUse: async (agentId, identity) => assert.equal(agentId, identity.allowed) },
        './registry': {},
      });
      const list = (limit) => history.listActionRuns({ allowed: 'devbox' }, 'devbox', limit);
      const ids = (rows) => rows.map((row) => row.action_id);
      assert.deepEqual(ids(await list(1)), ['old-scoped']);
      assert.deepEqual(ids(await list(3)), ['old-scoped', 'old-legacy', 'old-mismatch']);
      const [plan] = await pool.execute(`EXPLAIN ${statement.sql}`, statement.params);
      assert.ok(plan.some((row) => row.table === 'd' && row.key === 'idx_action_dispatch_history' && !/filesort/i.test(row.Extra ?? '')));
      assert.ok(plan.some((row) => row.table === 'legacy' && row.key === 'idx_callbacks_created' && row.type === 'range'));
      assert.ok(plan.some((row) => row.table === 'c' && row.key === 'idx_callbacks_action' && row.type === 'ref'));
      const full = await list(100);
      assert.deepEqual(ids(full), ['old-scoped', 'old-legacy', 'old-mismatch', 'only', 'top-b', 'top-a', 'top-c']);
      assert.equal(full[0].status, 'done');
      assert.equal(full[0].events, 2);
      assert.equal(full[0].updated_at.toISOString(), '2025-02-17T00:00:00.000Z');
      assert.equal(full[3].started_at.toISOString(), '2025-02-11T00:00:00.000Z');
      assert.equal(full[4].events, 0);
      await assert.rejects(history.listActionRuns({ allowed: 'other' }, 'devbox'));
    });

    for (const [transport, table] of Object.entries(queueTables)) {
      await t.test(`${transport} cleans existing rows in bounded batches with overlapping workers`, async () => {
        const [flagged] = await pool.query(`SELECT action_id FROM ${table} WHERE cleanup_pending = 1 ORDER BY delivery_seq`);
        assert.deepEqual(flagged.map((row) => row.action_id), ['completed-legacy', 'upload-legacy', 'running-search', 'future-read']);
        await pool.query(`INSERT INTO ${table} (agent_id, action_id, action_type, status, expires_at) VALUES ?`,
          [Array.from({ length: 220 }, (_, i) => ['devbox', `batch-${i}`, 'file-read', 'queued', '2025-01-02'])]);
        let selects = 0;
        let selected;
        let resume;
        const beforeUpdate = new Promise((resolve) => { selected = resolve; });
        const continueUpdate = new Promise((resolve) => { resume = resolve; });
        const batches = [];
        const withWeaconTransaction = async (fn, options) => {
          assert.equal(options.isolationLevel, 'READ COMMITTED');
          const connection = await pool.getConnection();
          try {
            await connection.query('SET TRANSACTION ISOLATION LEVEL READ COMMITTED');
            await connection.query('SET SESSION innodb_lock_wait_timeout = 3');
            await connection.beginTransaction();
            await fn({
              async query(sql, params) {
                const [plan] = await connection.execute(`EXPLAIN ${sql}`, params);
                assert.match(plan[0].key, /_actions_cleanup$/);
                assert.equal(plan[0].type, 'range');
                assert.doesNotMatch(plan[0].Extra ?? '', /filesort/i);
                const [rows] = await connection.execute(sql, params);
                batches.push(rows.length);
                if (++selects === 1) {
                  selected();
                  await continueUpdate;
                }
                return rows;
              },
              async execute(sql, params) {
                const [plan] = await connection.execute(`EXPLAIN ${sql}`, params);
                assert.equal(plan[0].key, 'PRIMARY');
                await connection.execute(sql, params);
              },
            });
            await connection.commit();
          } catch (error) {
            await connection.rollback();
            throw error;
          } finally {
            connection.release();
          }
        };
        const { sessionChunkRetention } = load('module/agents/session-chunk-retention.ts', {
          'server-only': {}, '../rds': { withWeaconTransaction },
        });
        const first = sessionChunkRetention.sweep(transport);
        try {
          await Promise.race([first, beforeUpdate]);
          await sessionChunkRetention.sweep(transport);
        } finally {
          resume();
          await first;
        }
        await sessionChunkRetention.sweep(transport);
        assert.deepEqual(batches, [200, 23, 0]);
        const [rows] = await pool.query(`SELECT action_id, request_payload, status, response_body, cleanup_pending
          FROM ${table} WHERE action_id NOT LIKE 'batch-%' ORDER BY delivery_seq`);
        assert.deepEqual(rows.map((row) => [row.status, row.cleanup_pending]), [
          ['completed', 0], ['completed', 0], ['expired', 0], ['completed', 0], ['delivered', 1],
        ]);
        assert.deepEqual(rows[0].request_payload, { path: '/file' });
        assert.deepEqual(rows[1].request_payload, { operation: 'upload-chunk' });
        assert.equal(rows[2].request_payload, null);
        assert.deepEqual(rows[3].response_body, { files: [] });
      });
    }
  } finally {
    await pool?.end();
    try {
      await root.query(`DROP DATABASE IF EXISTS \`${database}\``);
    } finally {
      await root.end();
    }
  }
});
