import { testSocket } from './test-socket.mjs';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import mysql from 'mysql2/promise';
import ts from 'typescript';
import * as contract from '../module/bot/notify-target.ts';

function load(file, modules) {
  const code = ts.transpileModule(fs.readFileSync(new URL('../' + file, import.meta.url), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const exports = {};
  new Function('exports', 'require', code)(exports, (name) => name === 'server-only' ? {} : modules[name]);
  return exports;
}
test('real isolated SQL: migration, idempotent batches, concurrent leases, partial retry and expiry', { skip: !testSocket, timeout: 60000 }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'weacon-notify-sql-'));
  const socket = testSocket;
  let pool;
  t.after(async () => {
    await pool?.end();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  let connection;
  for (let i = 0; i < 100; i++) {
    try { connection = await mysql.createConnection({ socketPath: socket, user: 'root', multipleStatements: true }); break; }
    catch { await new Promise((r) => setTimeout(r, 100)); }
  }
  assert.ok(connection, fs.existsSync(`${dir}/error.log`) ? fs.readFileSync(`${dir}/error.log`, 'utf8') : 'database did not start');
  await connection.query('CREATE DATABASE weacon_notify_test');
  await connection.changeUser({ database: 'weacon_notify_test' });
  // Existing tables from the remote 065 baseline, expanded by the consolidated migration.
  await connection.query('CREATE TABLE weacon_user_bot_messages (id BIGINT PRIMARY KEY); CREATE TABLE weacon_user_bot_outbox (id BIGINT PRIMARY KEY)');
  await connection.query(fs.readFileSync(new URL('../module/rds/migrations/066_main_bot_notify.sql', import.meta.url), 'utf8'));
  await connection.end();
  pool = mysql.createPool({ socketPath: socket, user: 'root', database: 'weacon_notify_test', connectionLimit: 5, timezone: 'Z' });
  const query = async (sql, args) => (await pool.execute(sql, args))[0];
  const execute = async (sql, args) => { const [r] = await pool.execute(sql, args); return { affectedRows: r.affectedRows }; };
  const rds = { queryWeaconRows: query, queryOneWeaconRow: async (...args) => (await query(...args))[0] ?? null, executeWeacon: execute,
    withWeaconTransaction: async (fn) => {
      const c = await pool.getConnection();
      try {
        await c.beginTransaction();
        const result = await fn({ query: async (sql, args) => (await c.execute(sql, args))[0], execute: async (sql, args) => { const [r] = await c.execute(sql, args); return { affectedRows: r.affectedRows }; } });
        await c.commit(); return result;
      } catch (error) { await c.rollback(); throw error; } finally { c.release(); }
    } };
  const store = load('module/bot/target-notify-store.ts', { 'node:crypto': crypto, '../rds': rds, './notify-target': contract,
    '../rds/schema': { ensureTargetNotifySchema: async () => {}, targetNotifySchemaAvailable: async () => true } });
  const input = contract.validateTargetNotify({ eventId: crypto.randomUUID(), createdAt: new Date().toISOString(), targetUsersEmail: ['a@example.com', 'b@example.com'], message: '部署完成' });
  await Promise.all([store.enqueueTargetNotify('owner', 'agent', input, {}, ['ou_a', 'ou_b']), store.enqueueTargetNotify('owner', 'agent', input, {}, ['ou_a', 'ou_b'])]);
  assert.equal((await query('SELECT * FROM weacon_agent_notify_requests')).length, 1);
  assert.equal((await query('SELECT * FROM weacon_agent_notify_deliveries')).length, 2);
  await assert.rejects(store.enqueueTargetNotify('owner', 'agent', { ...input, message: 'different' }, {}, ['ou_a', 'ou_b']), (e) => e.status === 409);
  await assert.rejects(store.getTargetNotifyReceipt('other-owner', 'agent', input.eventId), (e) => e.status === 404);
  await assert.rejects(store.getTargetNotifyReceipt('owner', 'different-agent', input.eventId), (e) => e.status === 404);
  const claims = (await Promise.all([store.claimTargetNotifyJobs(), store.claimTargetNotifyJobs()])).flat();
  assert.equal(claims.length, 2); assert.equal(new Set(claims.map((j) => j.id)).size, 2);
  const [first, second] = claims;
  await store.finishTargetNotify(first, 'sent', 'message-a');
  await store.finishTargetNotify(second, 'pending', undefined, 'retry');
  assert.equal((await store.getTargetNotifyReceipt('owner', 'agent', input.eventId)).status, 'queued');
  await execute("UPDATE weacon_agent_notify_deliveries SET next_attempt_at = DATE_SUB(UTC_TIMESTAMP(3), INTERVAL 1 MINUTE) WHERE id = ?", [second.id]);
  const [retry] = await store.claimTargetNotifyJobs();
  assert.equal(retry.id, second.id); assert.equal(retry.attempts, 2);
  assert.notEqual(retry.lease_token, second.lease_token);
  await store.finishTargetNotify(second, 'sent', 'stale-message');
  assert.equal((await query('SELECT status FROM weacon_agent_notify_deliveries WHERE id = ?', [second.id]))[0].status, 'sending');
  // Simulate a worker crash and recover only after its lease expires.
  await execute('UPDATE weacon_agent_notify_deliveries SET lease_expires_at = DATE_SUB(UTC_TIMESTAMP(3), INTERVAL 1 SECOND) WHERE id = ?', [second.id]);
  const [recovered] = await store.claimTargetNotifyJobs();
  assert.equal(recovered.id, second.id);
  await store.finishTargetNotify(recovered, 'failed', undefined, 'permanent rejection');
  assert.equal((await store.getTargetNotifyReceipt('owner', 'agent', input.eventId)).status, 'partial_failed');
  await store.enqueueTargetNotify('owner', 'agent', input, {}, ['ou_a', 'ou_b']);
  assert.equal((await store.claimTargetNotifyJobs()).length, 0); // duplicate enqueue never resets sent/failed rows
  const expiring = { ...input, eventId: crypto.randomUUID() };
  await store.enqueueTargetNotify('owner', 'agent', expiring, {}, ['ou_a', 'ou_b']);
  await execute('UPDATE weacon_agent_notify_requests SET expires_at = DATE_SUB(UTC_TIMESTAMP(3), INTERVAL 1 SECOND) WHERE event_id = ?', [expiring.eventId]);
  assert.equal((await store.getTargetNotifyReceipt('owner', 'agent', expiring.eventId)).status, 'expired');
  assert.equal((await store.claimTargetNotifyJobs()).length, 0);
  await execute('UPDATE weacon_agent_notify_requests SET expires_at = DATE_SUB(UTC_TIMESTAMP(3), INTERVAL 8 DAY)');
  await store.cleanTargetNotifyHistory();
  assert.equal((await query('SELECT * FROM weacon_agent_notify_requests')).length, 0);
  assert.equal((await query('SELECT * FROM weacon_agent_notify_deliveries')).length, 0);
});
