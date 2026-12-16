import { testSocket } from './test-socket.mjs';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import mysql from 'mysql2/promise';
import ts from 'typescript';
import jwt from 'jsonwebtoken';
import * as loginPolicy from '../module/desktop/login-policy.mjs';
import { wsPlatform, until } from '../../weacon-agent/test/ws-parity.fixture.mjs';
import { startWsChannel } from '../../weacon-agent/dist/ws-channel.js';
import { getAgentId } from '../../weacon-agent/dist/identity.js';
import { publishLocalControl } from '../../weacon-agent/dist/local-control.js';
import { link } from '../../weacon-mac/runtime/device.mjs';

const read = (file) => fs.readFileSync(new URL('../' + file, import.meta.url), 'utf8');
function load(file, deps = {}, scope = {}) {
  const exports = {};
  const js = ts.transpileModule(read(file), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
  }).outputText;
  new Function('exports', 'require', ...Object.keys(scope), js)(exports, name => {
    if (name === 'server-only') return {};
    assert.ok(Object.hasOwn(deps, name), `unconfigured test import ${name}`);
    return deps[name];
  }, ...Object.values(scope));
  return exports;
}


test('desktop onboarding uses its reserved owner and real WS, and confirmed binding verifies online and offline without issuing again',
  { skip: !testSocket, timeout: process.env.WEACON_TEST_MAC_PLUGINS === '1' ? 210_000 : 60_000 }, async (t) => {
    const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'weacon-desktop-device-')));
    const socketPath = testSocket;
    t.mock.method(os, 'homedir', () => home);
    let pool, channel, gateway;
    t.after(async () => {
      channel?.stop();
      await gateway?.close();
      await pool?.end();
      fs.rmSync(home, { recursive: true, force: true });
    });
    let admin;
    await until(async () => {
      try { admin = await mysql.createConnection({ socketPath, user: 'root', multipleStatements: true }); return true; }
      catch { return false; }
    });
    await admin.query('CREATE DATABASE desktop_device_test');
    await admin.changeUser({ database: 'desktop_device_test' });
    for (const name of ['001_weacon_schema.sql', '004_local_devices.sql', '048_agent_ws_transport.sql',
      '068_local_terminal_chats.sql', '082_desktop_terminal.sql']) {
      await admin.query(read('module/rds/migrations/' + name));
    }
    const runtimeSnapshot = read('module/rds/migrations/062_runtime_schedules_restart.sql').match(/ALTER TABLE `weacon_agents`[\s\S]*?;/)?.[0];
    assert.ok(runtimeSnapshot);
    await admin.query(runtimeSnapshot);
    await admin.end();
    pool = mysql.createPool({ socketPath, user: 'root', database: 'desktop_device_test', timezone: 'Z' });
    const executor = c => ({
      query: async (sql, args) => (await c.execute(sql, args))[0],
      queryOne: async (sql, args) => (await c.execute(sql, args))[0][0] ?? null,
      execute: async (sql, args) => (await c.execute(sql, args))[0],
    });
    const rds = {
      queryWeaconRows: executor(pool).query, queryOneWeaconRow: executor(pool).queryOne, executeWeacon: executor(pool).execute,
      withWeaconTransaction: async work => {
        const c = await pool.getConnection();
        try { await c.beginTransaction(); const value = await work(executor(c)); await c.commit(); return value; }
        catch (error) { await c.rollback(); throw error; } finally { c.release(); }
      },
    };
    const loginKey = () => 'desktop-session-fixture';
    const config = { SESSION_TTL_SECONDS: 3600, sessionSecret: loginKey, sessionSigningSecret: loginKey };
    const schema = { desktopDeviceLinkSchemaAvailable: async () => true, ensureAgentWsSchema() {}, ensureAgentRuntimeSnapshotSchema() {} };
    const env = { WEACON_DESKTOP_URL: 'https://weacon.test/weacon', NEXT_PUBLIC_BASE_PATH: '/weacon',
      WEACON_AGENT_WS_ENABLED: '1', WEACON_AGENT_WS_GATEWAY_SECRET: 'ws-test-secret' };
    const deps = { '../rds': rds, '../rds/schema': schema, 'node:crypto': crypto };
    const ws = load('module/agents/ws-channel.ts', { ...deps, './session-chunk-retention': {
      isTransientSessionResult: () => false, sessionChunkRetention: { record: async () => null },
    } });
    const devices = load('module/devbox/desktop-link.ts', { ...deps, '../desktop/login-policy.mjs': loginPolicy, '../auth/config': config,
      '../agents/ws-channel': ws }, { process: { env } });
    const keys = load('module/devbox/keys.ts', deps);
    const gatewayRoute = load('app/api/agents/ws-gateway/route.ts', {
      'node:crypto': crypto, '@/module/devbox/keys': keys, '@/module/agents/ws-channel': ws,
      '@/module/devbox/desktop-link': devices, '@/module/agents/restart': { resumeAgentRestarts() {} },
    }, { process: { env } });
    const auth = load('module/auth/session.ts', { 'jsonwebtoken': jwt, './config': config });
    const identity = { ssoId: 'owner', username: '', email: '' };
    let cookie = auth.signSession(identity, loginPolicy.loginToken());
    const apiDeps = {
      'next/headers': { cookies: () => ({ get: () => ({ value: cookie }) }) },
      'next/server': { NextResponse: Response },
      '@/module/auth': { ...auth, SESSION_COOKIE_NAME: 'weacon_session' },
      '@/module/devbox/desktop-link': devices, '@/module/devbox/keys': keys,
      '@/module/super-admin': { getAgentRelease: async () => ({ target_version: '0.0.208' }) },
      '@/module/local-chats/http': { readBoundedBody: req => req.text() },
    };
    const status = load('app/api/auth/desktop-device/route.ts', apiDeps);
    const issue = load('app/api/devbox/keys/route.ts', apiDeps);
    const post = (route, body, headers) => route.POST(new Request('https://weacon.test/weacon', {
      method: 'POST', body: JSON.stringify(body), headers,
    }));
    const agentId = getAgentId();
    const requestId = crypto.randomUUID();
    const intake = { deviceType: 'local', desktop: { agentId, requestId } };
    const query = rds.queryWeaconRows;

    let result = await post(status, { capability: true });
    assert.deepEqual(await result.json(), { ok: true, state: 'new' });
    assert.equal((await query('SELECT * FROM weacon_desktop_device_links')).length, 0);
    env.WEACON_AGENT_WS_ENABLED = '0';
    assert.equal((await (await post(status, { capability: true })).json()).code, 'DESKTOP_WS_DISABLED');
    assert.equal((await post(issue, intake)).status, 503);
    env.WEACON_AGENT_WS_ENABLED = '1';
    assert.equal((await post(issue, intake, { origin: 'https://weacon.test' })).status, 403);
    const desktopCookie = cookie;
    cookie = auth.signSession(identity);
    assert.equal((await post(status, { capability: true })).status, 401);
    assert.equal((await post(issue, intake)).status, 403);
    const oldPage = await (await post(issue, { deviceType: 'local' })).json();
    assert.equal(oldPage.deviceType, 'local');
    assert.ok(oldPage.key && oldPage.bindingId && oldPage.expiresAt);
    cookie = desktopCookie;
    await pool.execute(`INSERT INTO weacon_agents (agent_id, ip, port, owner_sso_id, status, device_type, transport_mode)
      VALUES ('other-owner-mac', '127.0.0.1', 1, 'other', 'offline', 'local', 'reverse-ws'),
             ('old-sse-mac', '127.0.0.1', 1, 'owner', 'offline', 'local', 'reverse-sse')`);
    for (const [id, code] of [['other-owner-mac', 'DESKTOP_OWNER_CONFLICT'], ['old-sse-mac', 'DESKTOP_TRANSPORT_CONFLICT']]) {
      assert.equal((await (await post(status, { agentId: id })).json()).code, code);
      assert.equal((await (await post(issue, { ...intake, desktop: { agentId: id, requestId } })).json()).code, code);
    }
    result = await post(issue, intake);
    assert.equal(result.status, 200);
    assert.equal(result.headers.get('Cache-Control'), 'no-store');
    const grant = await result.json();
    assert.equal(grant.agentVersion, '0.0.208');
    assert.deepEqual(await (await post(issue, intake)).json(), grant);
    assert.deepEqual(await devices.issueDesktopDeviceKey('owner', agentId, requestId, undefined),
      { key: grant.key, agentVersion: grant.agentVersion });
    const competing = await devices.issueDesktopDeviceKey('owner', 'race-mac', crypto.randomUUID(), '0.0.208');
    await pool.execute(`INSERT INTO weacon_agents (agent_id, ip, port, owner_sso_id, status, device_type, transport_mode)
      VALUES ('race-mac', '127.0.0.1', 1, 'other', 'offline', 'local', 'reverse-ws')`);
    await assert.rejects(devices.registerDesktopWsLink(competing.key, { agentId: 'race-mac', instanceId: 'new' }),
      error => error.code === 'DESKTOP_OWNER_CONFLICT');
    assert.equal((await query("SELECT owner_sso_id FROM weacon_agents WHERE agent_id = 'race-mac'"))[0].owner_sso_id, 'other');
    assert.equal((await (await post(status, { agentId })).json()).state, 'new');
    assert.equal((await keys.resolveOwnerForReport(grant.key, agentId, 'local')).ok, false);
    await assert.rejects(devices.registerDesktopWsLink(grant.key, { agentId: 'other-agent', instanceId: 'wrong' }), e => e.status === 401);

    gateway = await wsPlatform(t, agentId, rds, { gateway: gatewayRoute.POST });
    const binding = crypto.createHash('sha256').update(JSON.stringify([agentId, env.WEACON_DESKTOP_URL, grant.key])).digest('hex');
    // Feed the Mac launcher the real route responses, WS lease, and broker discovery
    // file. Only the installed supervisor and loopback HTTP status are simulated.
    const base = env.WEACON_DESKTOP_URL;
    const root = path.join(home, '.weacon');
    let starts = 0;
    let local;
    const runApp = op => link({ base, owner: 'owner', cookie: 'weacon_session=' + cookie, op }, {
      root,
      send: async (url, opts) => {
        const body = JSON.parse(opts.body);
        if (local && url === local.url + '/internal/local-chats/desktop-terminal') {
          assert.equal(opts.headers.authorization, 'Bearer ' + local.token);
          assert.equal(opts.headers.cookie, undefined);
          return Response.json({ ok: true, connected: true, binding, agentId, ownerSsoId: 'owner', environment: base });
        }
        assert.equal(opts.headers.cookie, 'weacon_session=' + cookie);
        if (url === base + '/api/auth/desktop-device') return post(status, body, opts.headers);
        assert.equal(url, base + '/api/devbox/keys');
        return post(issue, body, opts.headers);
      },
      launch: async args => {
        starts++;
        assert.equal(args.agentVersion, grant.agentVersion);
        assert.equal(args.key, grant.key);
        channel = startWsChannel(gateway.channelUrl, args.key, { port: 51888, activeChatIds: () => [] });
        await until(() => gateway.snapshots.length > 0);
        local = publishLocalControl(51888, { transport: 'reverse-ws', weaconUrl: base }, binding);
      },
    });
    assert.deepEqual(await runApp('probe'), { state: 'unbound' });
    // The previous issue request is still pending on the platform.
    const receipts = path.join(root, 'mac-links');
    fs.mkdirSync(receipts);
    const receipt = crypto.createHash('sha256').update(JSON.stringify([base, 'owner', agentId])).digest('hex');
    fs.writeFileSync(path.join(receipts, receipt), requestId, { mode: 0o600 });
    const ready = { state: 'ready', agentId, binding };
    assert.deepEqual(await runApp('connect'), ready, JSON.stringify(gateway.failures));
    assert.deepEqual(await runApp('probe'), ready);
    assert.equal(starts, 1);
    const before = (await query('SELECT agent_id FROM weacon_desktop_device_links')).length;
    assert.deepEqual(await (await post(status, { agentId, binding, port: 51888 })).json(), { ok: true, state: 'connected' });
    assert.deepEqual(await (await post(status, { agentId, binding, port: 51889 })).json(), { ok: true, state: 'bound' });
    assert.equal((await query('SELECT expected_device_type FROM weacon_devbox_keys WHERE agent_id = ?', [agentId]))[0].expected_device_type, 'local');
    if (process.env.WEACON_TEST_MAC_PLUGINS === '1') {
      const { verifyPluginStartup } = await import('../../weacon-mac/test/onboarding.integration.mjs');
      await verifyPluginStartup({ home, gateway, base, agentId, binding, key: grant.key,
        verify: async () => (await post(status, { agentId, binding, port: 51888 })).json() });
    }
    channel.stop();
    await until(async () => (await query('SELECT status FROM weacon_ws_connections WHERE agent_id = ?', [agentId]))[0].status === 'disconnected');
    assert.equal((await runApp('probe')).state, 'error');
    assert.equal(starts, 1);
    env.WEACON_AGENT_WS_ENABLED = '0';
    assert.deepEqual(await (await post(status, { agentId, binding })).json(), { ok: true, state: 'bound' });
    assert.equal((await query('SELECT agent_id FROM weacon_desktop_device_links')).length, before);
    assert.equal((await post(status, { agentId, binding: 'a'.repeat(64) })).status, 409);
    env.WEACON_AGENT_WS_ENABLED = '1';
    assert.deepEqual(await (await post(issue, intake)).json(), grant, 'an explicit retry reuses the original grant');
    assert.equal((await post(issue, { ...intake, desktop: { agentId, requestId: crypto.randomUUID() } })).status, 409);
    cookie = auth.signSession({ ...identity, ssoId: 'other' }, loginPolicy.loginToken());
    assert.equal((await (await post(status, { agentId, binding })).json()).code, 'DESKTOP_OWNER_CONFLICT');
  });
