import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';
import { startControlServer } from '../dist/control.js';

function occupyLoopbackPort() {
  const server = http.createServer();
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address === 'string') {
        reject(new Error('failed to resolve occupied control port'));
        return;
      }
      resolve({
        port: address.port,
        close: () => new Promise((done) => server.close(done)),
      });
    });
  });
}

test('control server falls back to an available loopback port', async (t) => {
  const occupied = await occupyLoopbackPort();
  t.after(() => occupied.close());

  // The health route does not call scheduler/supervisor; lightweight doubles
  // keep this test focused on bind behavior.
  const control = await startControlServer({}, {}, occupied.port);
  t.after(() => control.close());

  assert.notEqual(control.port, occupied.port);
  const health = await fetch(`http://127.0.0.1:${control.port}/health`).then((res) => res.json());
  assert.deepEqual(health, { ok: true, role: 'weacon-cli', pid: process.pid, capabilities: [] });
});

test('control server rejects invalid preferred ports', async () => {
  await assert.rejects(startControlServer({}, {}, Number.NaN), /invalid control port/);
  await assert.rejects(startControlServer({}, {}, 65536), /invalid control port/);
});

test('control server installs the exact Platform target without resolving another version', async (t) => {
  const calls = [];
  const updater = {
    checkAndUpdate: async (...args) => {
      calls.push(args);
      return { updated: false, from: '0.0.58', to: '0.0.58', codexNotInstalled: true };
    },
  };
  const supervisor = {
    updateAgentConnection: () => false,
    restart: async () => { assert.fail('missing Codex and an unchanged Agent must not schedule a restart'); },
  };
  const control = await startControlServer(updater, supervisor, 0);
  t.after(() => control.close());

  const response = await fetch(`http://127.0.0.1:${control.port}/update`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      weaconUrl: 'https://example.test/weacon',
      auth: 'secret',
      targetVersion: '0.0.58',
    }),
  });
  assert.equal(response.status, 200);
  const result = await response.json();
  assert.equal(result.codexNotInstalled, true);
  assert.equal(result.restartRequired, false);
  assert.deepEqual(calls, [['0.0.58', { restart: false }]]);
});

test('control server rejects updates without a Platform target version', async (t) => {
  const control = await startControlServer({}, {}, 0);
  t.after(() => control.close());

  const response = await fetch(`http://127.0.0.1:${control.port}/update`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ weaconUrl: 'https://example.test/weacon', auth: 'secret' }),
  });
  assert.equal(response.status, 400);
  assert.match((await response.json()).error, /targetVersion/);
});
