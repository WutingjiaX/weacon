import { testSocket } from './test-socket.mjs';
if (!testSocket) throw new Error('Run pnpm run test:sql for a disposable MySQL instance');
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import mysql from 'mysql2/promise';
import { wsPlatform, until } from '../../weacon-agent/test/ws-parity.fixture.mjs';
import { startWsChannel } from '../../weacon-agent/dist/ws-channel.js';
import { getAgentId } from '../../weacon-agent/dist/identity.js';

test('real WS gateway and Agent against an isolated MySQL 8 queue and runtime store', { timeout: 90_000 }, async (t) => {
  const previous = process.env.HOME;
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'weacon-ws-mysql-'));
  process.env.HOME = home;
  let pool, channel, f;
  t.after(async () => {
    channel?.stop(); await f?.close(); await pool?.end();
    if (previous === undefined) delete process.env.HOME; else process.env.HOME = previous;
    fs.rmSync(home, { recursive: true, force: true });
  });
  const admin = await mysql.createConnection({ socketPath: testSocket, user: 'root' });
  try { await admin.query('CREATE DATABASE weacon_ws_test CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci'); }
  finally { await admin.end(); }
  pool = mysql.createPool({ socketPath: testSocket, user: 'root', password: '', database: 'weacon_ws_test', timezone: 'Z', multipleStatements: true });
  await until(async () => { try { await pool.query('SELECT 1'); return true; } catch { return false; } }, 45_000);
  const migration = (file) => fs.readFileSync(new URL(`../module/rds/migrations/${file}`, import.meta.url), 'utf8');
  const baseline = migration('001_weacon_schema.sql');
  for (const table of ['weacon_agents', 'weacon_action_dispatches']) {
    const statement = baseline.match(new RegExp('CREATE TABLE IF NOT EXISTS `' + table + '`[\\s\\S]*?;'))?.[0];
    assert.ok(statement, table); await pool.query(statement);
  }
  for (const file of ['004_local_devices.sql', '062_runtime_schedules_restart.sql']) {
    await pool.query(migration(file).match(/ALTER TABLE `weacon_agents`[\s\S]*?;/)[0]);
  }
  await pool.query(migration('048_agent_ws_transport.sql'));
  const rds = {
    executeWeacon: async (sql, args) => { const [result] = await pool.execute(sql, args); return result; },
    queryOneWeaconRow: async (sql, args) => { const [rows] = await pool.execute(sql, args); return rows[0] ?? null; },
    queryWeaconRows: async (sql, args) => { const [rows] = await pool.execute(sql, args); return rows; },
  };
  f = await wsPlatform(t, getAgentId(), rds);
  let active = ['chat-active'];
  channel = startWsChannel(f.channelUrl, 'binding', { port: 51888, activeChatIds: () => active });
  try { await until(() => f.snapshots.length > 0); }
  catch (error) { throw new Error(`${error}: ${JSON.stringify(f.failures)}; ${f.output()}`); }
  const row = async () => (await pool.execute('SELECT * FROM weacon_agents WHERE agent_id = ?', [getAgentId()]))[0][0];

  await t.test('runtime snapshot JSON, timestamp, endpoint and process identity are stored together', async () => {
    const agent = await row();
    assert.deepEqual(agent.active_chats, ['chat-active']); assert.equal(agent.port, 51888);
    assert.equal(agent.transport_mode, 'reverse-ws'); assert.ok(agent.runtime_report_at); assert.ok(agent.instance_started_at);
    active = []; await until(async () => (await row()).active_chats.length === 0);
  });
  await t.test('success and failure ActionResults traverse the real durable queue', async () => {
    const success = await f.dispatch('echo', { value: 'mysql-backed' });
    assert.equal(success.status, 200); assert.deepEqual(success.body.result, { value: 'mysql-backed' });
    const failed = await f.dispatch('exec', {}); assert.equal(failed.status, 400); assert.match(failed.body.error, /missing/);
    const [rows] = await pool.query('SELECT status FROM weacon_ws_actions ORDER BY delivery_seq');
    assert.deepEqual(rows.map((item) => item.status), ['completed', 'failed']);
  });
  await t.test('duplicate result repairs dispatch state but cannot overwrite a completed callback', async () => {
    const actionId = randomUUID();
    await pool.execute('INSERT INTO weacon_action_dispatches (action_id, agent_id, action_type, status) VALUES (?, ?, ?, ?)', [actionId, getAgentId(), 'echo', 'dispatching']);
    await f.dispatch('echo', { value: 'saved' }, 6000, actionId);
    const [rows] = await pool.execute('SELECT * FROM weacon_ws_actions WHERE action_id = ?', [actionId]);
    const queued = rows[0];
    await pool.execute("UPDATE weacon_action_dispatches SET status = 'unknown' WHERE action_id = ?", [actionId]);
    const [connections] = await pool.query('SELECT connection_id FROM weacon_ws_connections');
    const input = { agentId: getAgentId(), connectionId: connections[0].connection_id, actionId, deliverySeq: queued.delivery_seq, type: 'result', status: 410, body: { error: 'late receipt' } };
    assert.equal(await f.service.recordWsActionEvent(input), true);
    const lifecycle = async () => (await pool.execute('SELECT * FROM weacon_action_dispatches WHERE action_id = ?', [actionId]))[0][0];
    assert.equal((await lifecycle()).status, 'accepted'); assert.equal((await lifecycle()).response_body.result.value, 'saved');
    await pool.execute("UPDATE weacon_action_dispatches SET status = 'done' WHERE action_id = ?", [actionId]);
    await f.service.recordWsActionEvent(input); assert.equal((await lifecycle()).status, 'done');
  });
  await t.test('stale connections cannot overwrite a newer runtime snapshot', async () => {
    assert.equal(await f.service.reportWsAgent(getAgentId(), 'superseded', { activeChatIds: ['forged'], ip: '127.0.0.1', port: 1, instanceStartedAt: new Date().toISOString() }), false);
    assert.deepEqual((await row()).active_chats, []);
  });
});
