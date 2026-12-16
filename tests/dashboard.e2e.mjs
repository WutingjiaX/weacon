import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';
import { makeAccount } from '../shared/accounts.mjs';
import { freePort, random, sandbox, startServer, testDatabase } from './fixture.mjs';

test('dashboard accepts its own account and reads reports with a separate SQL grant', async t => {
  const db = testDatabase();
  const { DASHBOARD_DB_USER, DASHBOARD_DB_PASSWORD } = process.env;
  assert.ok(DASHBOARD_DB_USER && DASHBOARD_DB_PASSWORD && DASHBOARD_DB_USER !== db.WEACON_DB_USER,
    'Provide a separate read-only account in DASHBOARD_DB_USER and DASHBOARD_DB_PASSWORD');
  const port = await freePort();
  const path = JSON.parse(readFileSync('dashboard/.next/routes-manifest.json', 'utf8')).basePath;
  const base = 'http://127.0.0.1:' + port + path;
  const account = await makeAccount('viewer@example.test');
  const { env, clean } = sandbox();
  const server = startServer(['node_modules/next/dist/bin/next', 'start', '-H', '127.0.0.1', '-p', String(port)], {
    ...env, DASHBOARD_DB_USER, DASHBOARD_DB_PASSWORD, DASHBOARD_DB_HOST: db.WEACON_DB_HOST,
    DASHBOARD_DB_PORT: db.WEACON_DB_PORT, DASHBOARD_DB_DATABASE: db.WEACON_DB_DATABASE,
    DASHBOARD_DB_ALLOW_PUBLIC_KEY_RETRIEVAL: '1', DASHBOARD_PUBLIC_URL: base,
    DASHBOARD_ACCOUNTS: account.record, DASHBOARD_SESSION_SECRET: random(),
  }, resolve('dashboard'));
  t.after(async () => { await server.stop(); clean(); });
  await server.ready(base + '/login');
  const get = (route, cookie = '') => fetch(base + '/api/' + route, { headers: { cookie }, redirect: 'manual' });
  const login = password => fetch(base + '/api/auth/exchange', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: account.email, password }),
  });
  assert.equal((await get('report')).status, 401);
  assert.equal((await fetch(base + '/api/auth/exchange', {
    method: 'POST', headers: { 'content-type': 'application/json', origin: 'https://other.example.test' }, body: '{}',
  })).status, 403);
  assert.equal((await login('incorrect')).status, 401);
  const response = await login(account.password);
  assert.equal(response.status, 200);
  const cookie = response.headers.get('set-cookie')?.split(';')[0];
  assert.ok(cookie?.startsWith('weacon_dashboard_session='));
  assert.equal((await get('report', cookie.replace('weacon_dashboard_session=', 'weacon_session='))).status, 401);
  for (const route of ['auth/me', 'report?days=7', 'user-bot-records?days=3']) {
    const result = await get(route, cookie);
    assert.equal(result.status, 200, route + ' ' + (server.logs().match(/(?:failed:|Error:)[^\n]*/)?.[0] || ''));
    assert.equal((await result.json()).ok, true);
  }
});
