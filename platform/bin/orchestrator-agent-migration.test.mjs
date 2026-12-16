import { testSocket } from './test-socket.mjs';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import mysql from 'mysql2/promise';

const sql = readFileSync(new URL('../module/rds/migrations/083_orchestrator_agent_dispatch.sql', import.meta.url), 'utf8');
const statements = sql.split(/;\s*(?:\n|$)/).map(value => value.trim()).filter(Boolean);


test('migration 083 checksum matches both deployment and runtime gates', () => {
  const checksum = createHash('sha256').update(sql).digest('hex');
  for (const file of ['weacon-platform.js', '../module/rds/schema.ts']) {
    assert.ok(readFileSync(new URL(file, import.meta.url), 'utf8').includes(`'${checksum}'`), file);
  }
});

test('migration 083 resumes after table creation and preserves old inserts', { skip: !testSocket }, async () => {
  const client = await mysql.createConnection({ socketPath: testSocket, user: 'root', namedPlaceholders: true });
  const database = `weacon_migration_test_${randomUUID().replaceAll('-', '')}`;
  try {
    await client.query(`CREATE DATABASE ${database}`);
    await client.query(`USE ${database}`);
    await client.query('CREATE TABLE weacon_teams (id bigint unsigned PRIMARY KEY)');
    await client.query('CREATE TABLE weacon_agent_configs (id bigint unsigned PRIMARY KEY)');
    await client.query('CREATE TABLE weacon_orchestrator_dispatch_approvals (id bigint unsigned PRIMARY KEY)');
    await client.query('CREATE TABLE weacon_agent_task_dispatches (id bigint unsigned PRIMARY KEY)');
    await client.query('INSERT INTO weacon_agent_configs (id) VALUES (1)');
    // The failed online attempt had already created this table, but no columns.
    await client.query(statements[0]);
    for (const mode of ['IGNORE_SPACE,NO_ENGINE_SUBSTITUTION', 'ANSI_QUOTES,NO_BACKSLASH_ESCAPES']) {
      await client.query('SET SESSION sql_mode = :mode', { mode });
      for (const statement of statements) await client.query(statement);
      const [rows] = await client.query('SELECT description FROM weacon_agent_configs WHERE id = 1');
      assert.equal(rows[0].description, '');
    }
    // A pre-migration writer can still omit the new column.
    await client.query('INSERT INTO weacon_agent_configs (id) VALUES (2)');
    const [rows] = await client.query('SELECT description FROM weacon_agent_configs WHERE id = 2');
    assert.equal(rows[0].description, '');
    const [columns] = await client.query(`SELECT TABLE_NAME, COLUMN_NAME FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = :database AND COLUMN_NAME IN ('description', 'agent_config_id', 'orchestrator_agent_grant')`,
    { database });
    assert.ok(columns.some(row => row.TABLE_NAME === 'weacon_orchestrator_dispatch_approvals' && row.COLUMN_NAME === 'agent_config_id'));
    assert.ok(columns.some(row => row.TABLE_NAME === 'weacon_agent_task_dispatches' && row.COLUMN_NAME === 'orchestrator_agent_grant'));
  } finally {
    try { await client.query(`DROP DATABASE IF EXISTS ${database}`); }
    finally { await client.end(); }
  }
});
