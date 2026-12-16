import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, statSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseEnv } from 'node:util';
import { makeAccount, accounts, authenticate, loginBody } from '../shared/accounts.mjs';
import { configureServer, trustedRequest } from '../platform/bin/configure-server.mjs';
import { plugins, pluginForPath, checkPluginConfig } from '../platform/module/integrations/plugins.mjs';
import { databaseSettings } from '../platform/module/db/settings.mjs';
import { sanitizePostLoginPath } from '../platform/app/lib/loginReturn.ts';
import { random, testDatabase } from './fixture.mjs';

const user = await makeAccount('Demo+Workspace@Example.Test');
const env = () => ({
  WEACON_ACCOUNTS: user.record, WEACON_SESSION_SECRET: random(), WEACON_AGENT_WS_GATEWAY_SECRET: random(),
});
const configure = (extra = {}) => configureServer({ ...env(), ...extra }, '/weacon', '1.0.0');

test('setup uses a private file and fresh keys, and never clobbers an installation', async t => {
  const init = fileURLToPath(new URL('../scripts/init.mjs', import.meta.url));
  const run = (cwd, ...args) => spawnSync(process.execPath, [init, ...args], { cwd, encoding: 'utf8' });
  const keys = new Set();
  for (let i = 0; i < 2; i++) {
    const dir = mkdtempSync(join(tmpdir(), 'weacon-init-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const file = join(dir, '.env');
    const setup = run(dir, user.email);
    assert.equal(setup.status, 0);
    if (process.platform !== 'win32') assert.equal(statSync(file).mode & 0o777, 0o600);
    const saved = readFileSync(file, 'utf8');
    const config = parseEnv(saved);
    assert.equal(config.WEACON_SUPER_ADMIN_EMAILS, user.email);
    assert.equal(config.WEACON_PUBLIC_URL, 'http://127.0.0.1:4600/weacon');
    for (const key of ['SESSION_SECRET', 'AGENT_WS_GATEWAY_SECRET', 'BOT_CREDENTIAL_KEY', 'DB_PASSWORD', 'DB_ROOT_PASSWORD']) {
      const secret = config['WEACON_' + key];
      assert.match(secret, /^[a-f0-9]{64}$/);
      assert.ok(!keys.has(secret) && !setup.stdout.includes(secret));
      keys.add(secret);
    }
    const password = setup.stdout.trimEnd().split('\n').at(-1);
    assert.ok(!saved.includes(password));
    assert.equal((await authenticate(config.WEACON_ACCOUNTS, { email: user.email, password })).ssoId, user.email);
    assert.equal(run(dir).status, 1);
    const extra = run(dir, 'peer@example.test', '--account-only');
    assert.equal(extra.status, 0);
    assert.equal(accounts(extra.stdout.split('\n')[1]).size, 1);
    assert.equal(readFileSync(file, 'utf8'), saved);
  }
});

test('authentication derives identity from operator records and ignores caller claims', async () => {
  const same = await makeAccount(user.email, user.password);
  assert.notEqual(user.record, same.record);
  assert.throws(() => accounts(user.record + ',' + same.record), /duplicate/);
  assert.throws(() => accounts('owner@example.test:plaintext'), /Malformed/);
  await assert.rejects(makeAccount('bad\nWEACON_ADMIN=1'), /Invalid/);
  const input = { email: ' DEMO+WORKSPACE@example.test ', password: user.password, role: 'admin', ssoId: 'other' };
  assert.deepEqual(await authenticate(user.record, input), {
    email: user.email, ssoId: user.email, username: 'demo+workspace',
  });
  for (const override of [{ password: 'bad' }, { password: {} }, { password: '' }, { email: 'missing@example.test' }]) {
    assert.equal(await authenticate(user.record, { ...input, ...override }), null);
  }
  assert.equal(await authenticate('', input), null);
});

test('login limits streamed requests by UTF-8 bytes before parsing', async () => {
  const body = value => new Request('http://localhost', { method: 'POST', body: value });
  assert.deepEqual(await loginBody(body('{"email":"test"}')), { email: 'test' });
  assert.equal(await loginBody(body('{')), null);
  assert.equal(await loginBody(body(JSON.stringify('中'.repeat(1500)))), null);
  assert.equal(await loginBody(body(null)), null);
});

test('plugin flags come only from complete operator configuration', () => {
  assert.ok(Object.values(plugins(env())).every(value => value === false));
  const all = checkPluginConfig({
    ...env(), LARK_APP_ID: 'sample', LARK_APP_SECRET: random(),
    LARK_VERIFICATION_TOKEN: random(), LARK_ENCRYPT_KEY: random(), WEACON_LARK_CARD_WORKER_ENABLED: '1',
    WEACON_USER_BOT_GATEWAY_ENABLED: '1', WEACON_BOT_CREDENTIAL_KEY: random(), WEACON_ORCA_ENABLED: '1',
    WEACON_WEBHOOK_SECRET: random(), WEACON_MEEGO_WEBHOOK_SECRET: random(), WEACON_PUBLIC_SESSION_EXPORTS: '1',
    WEACON_OIDC_ISSUER: 'https://id.example.test', WEACON_OIDC_CLIENT_ID: 'sample',
    WEACON_OIDC_CLIENT_SECRET: random(), WEACON_OIDC_EMAILS: user.email,
  });
  assert.ok(Object.values(all).every(Boolean));
  assert.ok(!JSON.stringify(all).includes('sample'));
  for (const [path, key] of Object.entries({
    '/api/teams/2/bots': 'bots', '/api/user/bots/12': 'bots', '/team-bots': 'bots',
    '/api/lark/card-callback': 'cards', '/orca-plugin': 'orca', '/api/teams/1/orca-connectors': 'orca',
    '/api/webhook/bot-notify': 'webhooks', '/meego-webhook': 'meego', '/api/auth/oidc/start': 'oidc',
    '/api/public/chat-session-exports/job': 'sessionExports', '/api/teams/1': null,
    '/api/notifications': null, '/api/tasks': null, '/api/user/bots-other': null,
  })) assert.equal(pluginForPath(path), key, path);
  const key = random();
  for (const invalid of [
    { WEACON_USER_BOT_GATEWAY_ENABLED: '1' }, { WEACON_LARK_CARD_WORKER_ENABLED: '1' },
    { WEACON_USER_BOT_GATEWAY_ENABLED: '1', WEACON_BOT_CREDENTIAL_KEY: key, WEACON_SESSION_SECRET: key },
    { WEACON_WEBHOOK_SECRET: key, WEACON_MEEGO_WEBHOOK_SECRET: key }, { WEACON_WEBHOOK_SECRET: 'short' },
  ]) assert.throws(() => checkPluginConfig(invalid));
});

test('startup rejects insecure and mismatched public endpoints and incomplete authentication', () => {
  const key = random();
  const base = 'https://work.example.test/weacon';
  for (const extra of [
    { WEACON_PORT: '0' }, { WEACON_ACCOUNTS: '' }, { WEACON_SESSION_SECRET: 'short' },
    { WEACON_SESSION_SECRET: key, WEACON_AGENT_WS_GATEWAY_SECRET: key },
    { WEACON_PUBLIC_URL: 'http://work.example.test/weacon' }, { WEACON_PUBLIC_URL: base + '/extra' },
    { WEACON_PUBLIC_URL: 'https://owner:pass@work.example.test/weacon' },
    { WEACON_PUBLIC_URL: base, WEACON_OIDC_ISSUER: 'https://id.example.test' },
    { WEACON_DESKTOP_URL: base }, { WEACON_DATABASE_MODE: 'unsupported' },
  ]) assert.throws(() => configure(extra));
  const cfg = configure({ WEACON_PUBLIC_URL: base, WEACON_DESKTOP_URL: base, WEACON_BIND_HOST: '0.0.0.0' });
  assert.equal(cfg.internalHost, '127.0.0.1:4600');
  assert.equal(configureServer(env(), '', '1').endpoint.pathname, '/');
});

test('origin and host checks apply to writes, upgrades, internal callbacks and proxy headers', () => {
  const cfg = configure({ WEACON_PUBLIC_URL: 'https://work.example.test/weacon' });
  const req = (headers, url = '/weacon/api/tasks', method = 'POST') => ({
    headers: { host: cfg.endpoint.host, ...headers }, url, method, socket: { remoteAddress: '127.0.0.1' },
  });
  const request = req({ 'x-forwarded-host': 'other.example', 'x-middleware-subrequest': 'spoof', forwarded: 'spoof' });
  assert.equal(trustedRequest(request, cfg), true);
  assert.equal(request.headers['x-forwarded-host'], cfg.endpoint.host);
  assert.equal(request.headers['x-forwarded-proto'], 'https');
  assert.ok(!request.headers.forwarded && !request.headers['x-middleware-subrequest']);
  const origin = 'https://other.example';
  assert.equal(trustedRequest(req({ origin }), cfg), false);
  assert.equal(trustedRequest(req({ origin, upgrade: 'websocket' }, '/weacon/terminal-ws', 'GET'), cfg), false);
  assert.equal(trustedRequest(req({ host: cfg.internalHost }), cfg), false);
  assert.equal(trustedRequest(req({ host: cfg.internalHost }, '/weacon/api/agents/ws-callback'), cfg), true);
  assert.equal(trustedRequest(req({}, '//other.example'), cfg), false);
});

test('only the validated desktop continuation can return to an auth API', () => {
  const state = 'a'.repeat(43);
  for (const prefix of ['', '/weacon']) {
    const fallback = prefix + '/devbox';
    const safe = prefix + '/api/auth/desktop/complete?state=' + state;
    const sanitize = raw => sanitizePostLoginPath(raw, prefix, fallback);
    assert.equal(sanitize(safe), safe);
    for (const path of [safe + '&next=foo', safe + '#bad', safe.slice(0, -1), '//other.test', '/\\evil',
      'https://other.test', prefix + '/login', prefix + '/api/auth/logout', prefix + '/tasks/../login']) {
      assert.equal(sanitize(path), fallback, path);
    }
    assert.equal(sanitize(prefix + '/tasks?id=12#chat'), prefix + '/tasks?id=12#chat');
  }
});

test('database defaults, TLS and local end-to-end test boundaries', t => {
  assert.throws(() => databaseSettings({}), /PASSWORD/);
  assert.throws(() => databaseSettings({ WEACON_DB_PORT: '-1' }), /PORT/);
  const config = databaseSettings({ WEACON_DB_PASSWORD: random() });
  assert.equal(config.host, '127.0.0.1');
  assert.equal(config.allowPublicKeyRetrieval, false);
  const tls = databaseSettings({ WEACON_DB_PASSWORD: random(), WEACON_DB_CA_FILE: fileURLToPath(import.meta.url) });
  assert.equal(tls.ssl.rejectUnauthorized, true);
  const saved = process.env;
  t.after(() => { process.env = saved; });
  process.env = { WEACON_DB_HOST: 'db.example.test', WEACON_DB_DATABASE: 'weacon_test' };
  assert.throws(testDatabase, /loopback/);
  process.env.WEACON_DB_HOST = '127.0.0.1';
  process.env.WEACON_DB_DATABASE = 'weacon';
  assert.throws(testDatabase, /disposable/);
});
