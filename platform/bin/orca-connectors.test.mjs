import { testSocket } from './test-socket.mjs';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { hostname, tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import mysql from 'mysql2/promise';
import { registerPlugin } from '../../orca-plugin/worker.mjs';
import { groupInitializationLoader } from './group-initialization-test-loader.mjs';
import { load } from './digital-employee-fixture.mjs';

test('Orca download exposes only the distribution files from the root plugin directory', async t => {
  const platform = path.resolve(import.meta.dirname, '..');
  t.mock.method(process, 'cwd', () => platform);
  const route = load('app/orca-plugin/[file]/route.ts', {
    'node:fs/promises': { readFile }, 'node:path': path,
    '@/module/orca/plugin-files': load('module/orca/plugin-files.ts'),
  });
  const params = route.generateStaticParams();
  assert.deepEqual(params.map(p => p.file).sort(), ['dispatch.mjs', 'orca-plugin.json', 'panel.html', 'panel.mjs', 'worker.mjs']);
  for (const { file } of params) {
    const response = await route.GET(null, { params: { file } });
    assert.equal(response.status, 200);
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), readFileSync(path.join(platform, '..', 'orca-plugin', file)));
  }
  for (const file of ['weacon.json', 'README.md', '../package.json']) {
    assert.equal((await route.GET(null, { params: { file } })).status, 404);
  }
});

const endpoint = 'https://example.test/custom/api/orca/connection';
const plugin = (send, storage = new Map(), secrets = new Map(), options = {}) => {
  const methods = {};
  const orca = {
    storage: { ...adapter(storage), keys: async () => [...storage.keys()] },
    secrets: adapter(secrets),
    host: { has: () => true, call: async () => ({ status: 'os-keyring' }) },
    panels: { handle: (name, handler) => { methods[name.slice('weacon.'.length)] = handler; } },
  };
  const stop = registerPlugin(orca, endpoint, {
    discover: async () => [{ id: 'local-id', name: 'Builder' }], send, ...options,
  });
  return { ...methods, stop };
};
function adapter(values) {
  return {
    set: async (key, value) => values.set(key, value), get: async key => values.get(key),
    delete: async key => values.delete(key),
  };
}

test('Orca plugin pins the platform and keeps registration and worker secrets out of panel state', async t => {
  const calls = [];
  const storage = new Map(), secrets = new Map();
  const workerToken = 'w'.repeat(43);
  const registration = 'r'.repeat(43);
  const send = async (url, options) => {
    assert.equal(url, endpoint);
    assert.equal(options.redirect, 'error');
    calls.push(options);
    return Response.json({ ok: true, id: '1'.repeat(64), team: 'Weacon', workerToken });
  };
  const first = plugin(send, storage, secrets);
  t.after(first.stop);
  const input = { botId: 'local-id', link: endpoint + '#' + registration };
  for (const link of [input.link.replace('example.test', 'other.test'), input.link.replace('/custom', ''), input.link + '#']) {
    await assert.rejects(first.connect({ ...input, link }), /注册链接/);
  }
  await assert.rejects(first.connect({ ...input, botId: 'not-local' }), /本机 Bot/);
  assert.equal(calls.length, 0);
  const state = await first.connect(input);
  assert.equal(state.connections[0].name, 'Builder');
  assert.deepEqual(Object.keys(JSON.parse(calls[0].body)).sort(), ['device', 'name']);
  assert.equal(calls[0].headers.Authorization, 'Bearer ' + registration);
  assert.equal([...storage.values()][0].botId, 'local-id');
  assert.doesNotMatch(JSON.stringify(state), /local-id/);
  assert.doesNotMatch(JSON.stringify([state, ...storage.values()]), /r{43}|w{43}/);
  assert.deepEqual([...secrets.values()], [workerToken]);
  first.stop();
  // 0.1.0 saved the bot ID without a device or environment.
  const legacy = [...storage.values()][0];
  delete legacy.device;
  delete legacy.environment;
  const restored = plugin(send, storage, secrets);
  t.after(restored.stop);
  assert.equal((await restored.status()).connections[0].device, hostname());
  assert.equal(calls[1].method, 'PUT');
  assert.equal(calls[1].headers.Authorization, 'Bearer ' + workerToken);
  await restored.disconnect(state.connections[0]);
  assert.equal(calls[2].method, 'DELETE');
  assert.equal(secrets.size + storage.size, 0);
});

test('Orca rechecks remote pairing and bot before consuming a link, without local fallback', async t => {
  const requests = [], lookups = [];
  let paired = true, available = true;
  const panel = plugin(async (_url, { body }) => {
    requests.push(JSON.parse(body));
    return Response.json({ ok: true, id: 'a'.repeat(64), team: 'One', workerToken: 'w'.repeat(43) });
  }, new Map(), new Map(), {
    listEnvironments: async () => paired ? [{ id: 'remote-1', name: 'Build host' }] : [],
    discover: async environment => {
      lookups.push(environment);
      return available || environment === 'local' ? [{ id: 'shared-id', name: 'Builder' }] : [];
    },
  });
  t.after(panel.stop);
  const selected = { environment: 'remote-1', botId: 'shared-id', link: endpoint + '#' + 'r'.repeat(43) };
  assert.deepEqual(await panel.environments(), [{ id: 'remote-1', name: 'Build host' }]);
  assert.equal((await panel.bots(selected))[0].name, 'Builder');
  await assert.rejects(panel.bots({ environment: 'unknown' }), /远端环境/);
  paired = false;
  await assert.rejects(panel.connect(selected), /远端环境/);
  paired = true;
  available = false;
  await assert.rejects(panel.connect(selected), /远端 Bot/);
  assert.deepEqual(lookups, ['remote-1', 'remote-1']);
  assert.deepEqual(requests, []);
  available = true;
  await panel.connect({ ...selected, device: 'spoofed' });
  assert.deepEqual(requests, [{ device: 'Build host', name: 'Builder' }]);
});


async function localDatabase(t) {
  const dir = mkdtempSync(path.join(tmpdir(), 'orca-test-'));
  const socketPath = testSocket;
  let pool;
  t.after(async () => {
    await pool?.end();
    rmSync(dir, { recursive: true, force: true });
  });
  let connection;
  for (let i = 0; i < 100; i++) {
    try { connection = await mysql.createConnection({ socketPath, user: 'root', multipleStatements: true }); break; }
    catch { await delay(100); }
  }
  assert.ok(connection);
  await connection.query('CREATE DATABASE orca_test; USE orca_test');
  for (const file of ['001_weacon_schema', '063_chat_sharing', '064_chat_message_origins', '089_chat_lineage_message_source']) {
    const sql = readFileSync(new URL('../module/rds/migrations/' + file + '.sql', import.meta.url), 'utf8');
    await connection.query(sql);
    await connection.execute('INSERT INTO weacon_schema_migrations (version, name, checksum) VALUES (?, ?, ?)',
      [file.slice(0, 3), file, createHash('sha256').update(sql).digest('hex')]);
  }
  await connection.query(`
    INSERT INTO weacon_teams (id,name,created_by) VALUES (1,'One','admin'),(2,'Two','admin');
    INSERT INTO weacon_team_members (team_id,user_id,role) VALUES (1,'owner','member'),(1,'peer','member'),
      (1,'read','observer'),(1,'admin','admin'),(2,'admin','admin');
  `);
  await connection.end();
  pool = mysql.createPool({ socketPath, user: 'root', database: 'orca_test', timezone: 'Z' });
  const adapter = c => ({
    query: async (...args) => (await c.execute(...args))[0], execute: async (...args) => (await c.execute(...args))[0],
    queryOne: async (...args) => (await c.execute(...args))[0][0] ?? null,
  });
  const { query, queryOne, execute } = adapter(pool);
  return {
    queryWeaconRows: query, queryOneWeaconRow: queryOne, executeWeacon: execute,
    withWeaconTransaction: async fn => {
      const c = await pool.getConnection();
      try { await c.beginTransaction(); const value = await fn(adapter(c)); await c.commit(); return value; }
      catch (error) { await c.rollback(); throw error; } finally { c.release(); }
    },
  };
}

test('Orca links are one-time, isolated by membership and invalidated on removal', { skip: !testSocket }, async t => {
  const rds = await localDatabase(t);
  const modules = groupInitializationLoader({ 'module/rds': rds, 'module/rds/index': rds });
  const service = modules('module/orca/service.ts');
  const route = load('app/api/orca/connection/route.ts', {
    '@/module/local-chats/http': { readBoundedBody: req => req.text() },
    '@/module/orca/service': service, '@/module/orca/errors': modules('module/orca/errors.ts'),
  });
  const query = rds.executeWeacon;
  const send = (url, options) => route[options.method](new Request(url, options));
  const owner = ['owner@example.test', 'owner'];
  const issue = () => service.issueRegistration(1, owner);
  const list = () => service.listConnectors(1, owner);
  const register = ({ token }, name = 'Bot') => send(endpoint, {
    method: 'POST', headers: { authorization: 'Bearer ' + token }, body: JSON.stringify({ name, device: 'local', teamId: 2 }),
  });
  await assert.rejects(service.issueRegistration(1, ['read']), { status: 403 });
  await assert.rejects(service.listConnectors(2, owner), { status: 403 });
  assert.equal((await send(endpoint, { method: 'POST' })).status, 401);
  const expired = await issue();
  await query('UPDATE weacon_orca_connectors SET expires_at = UTC_TIMESTAMP(3) - INTERVAL 1 SECOND');
  assert.equal((await register(expired)).status, 401);
  const replaced = await issue(), active = await issue();
  assert.equal((await register(replaced)).status, 401);
  assert.equal((await register(active, ' ')).status, 400);
  assert.deepEqual(await list(), []);
  const results = await Promise.all(Array.from({ length: 6 }, () => register(active)));
  assert.deepEqual(results.map(r => r.status).sort(), [200, 401, 401, 401, 401, 401]);
  const { workerToken, team } = await results.find(r => r.ok).json();
  assert.equal(team, 'One');
  const [row] = await list();
  assert.equal(row.id, active.id);
  assert.equal(row.owner, 'owner');
  assert.equal(row.online && row.canRemove, true);
  assert.deepEqual(await service.listConnectors(2, ['admin']), []);
  assert.equal((await service.listConnectors(1, ['read']))[0].canRemove, false);
  const stored = await rds.queryOneWeaconRow('SELECT * FROM weacon_orca_connectors WHERE id = ?', [active.id]);
  assert.equal(stored.expires_at, null);
  assert.equal(stored.id, createHash('sha256').update(active.token).digest('hex'));
  assert.equal((await register(active)).status, 401);
  assert.equal((await register({ token: stored.id })).status, 401);
  assert.equal(stored.worker_hash, createHash('sha256').update(workerToken).digest('hex'));
  assert.doesNotMatch(JSON.stringify(row), /token|hash/i);
  await assert.rejects(service.heartbeat(active.token), { status: 401 });
  await assert.rejects(service.removeConnector(1, ['peer'], row.id), { status: 404 });
  await assert.rejects(service.removeConnector(2, ['admin'], row.id), { status: 404 });
  await query('UPDATE weacon_orca_connectors SET last_seen_at = UTC_TIMESTAMP(3) - INTERVAL 61 SECOND');
  assert.equal((await list())[0].online, false);
  await service.heartbeat(workerToken);
  assert.equal((await list())[0].online, true);
  const pending = await issue();
  assert.equal((await register(pending)).status, 409);
  await query('UPDATE weacon_teams SET archived_at = UTC_TIMESTAMP(3) WHERE id = 1');
  assert.equal((await register(pending, 'Another')).status, 401);
  await assert.rejects(service.heartbeat(workerToken), { status: 401 });
  await assert.rejects(service.disconnect(workerToken), { status: 401 });
  await query('UPDATE weacon_teams SET archived_at = NULL WHERE id = 1');
  await service.removeConnector(1, ['admin'], row.id);
  await assert.rejects(service.heartbeat(workerToken), { status: 401 });
  const panel = plugin(send);
  t.after(panel.stop);
  const state = await panel.connect({ link: endpoint + '#' + pending.token, botId: 'local-id' });
  assert.equal((await list())[0].name, 'Builder');
  const storage = new Map(), secrets = new Map();
  const remote = plugin(send, storage, secrets, {
    listEnvironments: async () => [{ id: 'remote-id', name: '远端开发机' }],
    discover: async environment => {
      assert.equal(environment, 'remote-id');
      return [{ id: 'local-id', name: 'Builder' }];
    },
  });
  t.after(remote.stop);
  const link = await issue();
  const registered = await remote.connect({ link: endpoint + '#' + link.token, environment: 'remote-id', botId: 'local-id' });
  assert.equal(registered.connections[0].device, '远端开发机');
  assert.equal([...storage.values()][0].environment, 'remote-id');
  assert.deepEqual((await list()).map(row => row.device).sort(), [hostname(), '远端开发机'].sort());
  remote.stop();
  const restored = plugin(send, storage, secrets);
  t.after(restored.stop);
  assert.equal((await restored.status()).connections[0].device, '远端开发机');
  await panel.disconnect(state.connections[0]);
  assert.equal((await list())[0].id, link.id);
  await restored.disconnect(registered.connections[0]);
  assert.deepEqual(await list(), []);
  const removed = await issue();
  await query("UPDATE weacon_team_members SET role = 'observer' WHERE user_id = 'owner'");
  assert.equal((await register(removed)).status, 401);
  await query("DELETE FROM weacon_team_members WHERE user_id = 'owner'");
  await query("INSERT INTO weacon_team_members (team_id,user_id) VALUES (1,'owner')");
  assert.equal((await register(removed)).status, 401);
  assert.deepEqual(await rds.queryWeaconRows('SELECT id FROM weacon_orca_connectors'), []);
});
