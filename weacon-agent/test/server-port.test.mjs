import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';
import { startServer } from '../dist/server.js';

function occupyPort() {
  const server = http.createServer();
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address === 'string') {
        reject(new Error('failed to resolve occupied port'));
        return;
      }
      resolve({
        port: address.port,
        close: () => new Promise((done) => server.close(done)),
      });
    });
  });
}

test('startServer falls back atomically when the preferred port is occupied', async (t) => {
  const occupied = await occupyPort();
  t.after(() => occupied.close());

  const handle = await startServer(occupied.port);
  t.after(() => handle.close());

  assert.notEqual(handle.port, occupied.port);
  const health = await fetch(`http://127.0.0.1:${handle.port}/health`).then((res) => res.json());
  assert.equal(health.ok, true);
});

test('startServer strict mode preserves fail-fast fixed-port behavior', async (t) => {
  const occupied = await occupyPort();
  t.after(() => occupied.close());

  await assert.rejects(startServer(occupied.port, { strictPort: true }), { code: 'EADDRINUSE' });
});

test('startServer rejects invalid ports', async () => {
  await assert.rejects(startServer(Number.NaN), /invalid listen port/);
  await assert.rejects(startServer(65536), /invalid listen port/);
});

test('a bound agent requires authentication before the first report', async (t) => {
  const handle = await startServer(0, { auth: 'bound-agent-key' });
  t.after(() => handle.close());
  const request = (type, authorization) => fetch(`http://127.0.0.1:${handle.port}/action`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(authorization ? { authorization } : {}) },
    body: JSON.stringify({ type }),
  });

  assert.equal((await request('ping')).status, 401);
  assert.equal((await request('terminal-ticket')).status, 401);
  assert.equal((await request('ping', 'Bearer invalid')).status, 401);
  assert.equal((await request('ping', 'Bearer bound-agent-key')).status, 200);
});

test('a server with no binding cannot execute actions even from loopback', async (t) => {
  const handle = await startServer(0);
  t.after(() => handle.close());
  for (const authorization of ['', 'Bearer undefined', 'Bearer invalid']) {
    const response = await fetch(`http://127.0.0.1:${handle.port}/action`, {
      method: 'POST', headers: { authorization }, body: JSON.stringify({ type: 'ping' }),
    });
    assert.equal(response.status, 401);
  }
});
