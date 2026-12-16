import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { reportToWeacon } from '../dist/report.js';
import { writeConnectionStatus } from '../dist/connection-status.js';
import { startServer } from '../dist/server.js';

function setup(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'weacon-report-recovery-'));
  t.mock.method(os, 'homedir', () => home);
  const supervised = process.env.WEACON_CLI_SUPERVISED;
  process.env.WEACON_CLI_SUPERVISED = '1';
  t.after(() => {
    if (supervised === undefined) delete process.env.WEACON_CLI_SUPERVISED;
    else process.env.WEACON_CLI_SUPERVISED = supervised;
    fs.rmSync(home, { recursive: true, force: true });
  });
  return () => JSON.parse(fs.readFileSync(path.join(home, '.weacon', 'weacon-agent-connection.json'), 'utf8'));
}

test('network-interface construction errors become retryable reports', async (t) => {
  const status = setup(t);
  t.mock.method(os, 'networkInterfaces', () => { throw new Error('getifaddrs unavailable'); });
  t.mock.method(globalThis, 'fetch', () => { assert.fail('construction must fail before fetch'); });
  assert.equal(await reportToWeacon('http://platform', 51888, 'auth', true), false);
  assert.equal(status().state, 'retrying');
  assert.match(status().message, /getifaddrs unavailable/);
});

test('a cancelled fetch cannot publish fatal registration state or enforce auth late', async (t) => {
  const status = setup(t);
  let release;
  t.mock.method(globalThis, 'fetch', () => new Promise((resolve) => { release = resolve; }));
  let fatal = false;
  const controller = new AbortController();
  const pending = reportToWeacon('http://platform', 51888, 'auth', true, false, undefined, undefined,
    { signal: controller.signal, onFatal: () => { fatal = true; } });
  controller.abort();
  writeConnectionStatus('visible', 'newer successful attempt');
  release(new Response('{}', { status: 401 }));
  assert.equal(await pending, false);
  assert.equal(fatal, false);
  assert.equal(status().state, 'visible');
  assert.equal(status().message, 'newer successful attempt');
});

test('cancellation while reading the response body fences connection and auth effects', async (t) => {
  const status = setup(t);
  let release;
  let reading;
  const entered = new Promise((resolve) => { reading = resolve; });
  t.mock.method(globalThis, 'fetch', async () => ({
    ok: true,
    json: () => { reading(); return new Promise((resolve) => { release = resolve; }); },
  }));
  const controller = new AbortController();
  let policyCalls = 0;
  const pending = reportToWeacon('http://platform', 51888, 'auth', true, false,
    () => { policyCalls += 1; }, undefined, { signal: controller.signal });
  await entered;
  controller.abort();
  writeConnectionStatus('retrying', 'newer attempt');
  release({ actionAuthRequired: true });
  assert.equal(await pending, false);
  assert.equal(policyCalls, 0);
  assert.equal(status().state, 'retrying');
  assert.equal(status().message, 'newer attempt');
});

test('successful and fatal reports preserve the startup and auth handshake contracts', async (t) => {
  const status = setup(t);
  let sent;
  let rejected = false;
  t.mock.method(globalThis, 'fetch', async (_url, options) => {
    if (rejected) return new Response('{}', { status: 403 });
    sent = JSON.parse(options.body);
    return new Response('{"actionAuthRequired":true}', { status: 200 });
  });
  let required = false;
  assert.equal(await reportToWeacon('http://platform', 51888, 'auth', true, false,
    (value) => { required = value; }), true);
  assert.equal(required, true);
  assert.deepEqual(sent.activeChatIds, []);
  assert.equal(status().state, 'visible');
  rejected = true;
  let fatal = false;
  assert.equal(await reportToWeacon('http://platform', 51888, 'auth', true, false, undefined, undefined,
    { signal: new AbortController().signal, onFatal: () => { fatal = true; } }), false);
  assert.equal(fatal, true);
  assert.equal(status().state, 'fatal');
});

test('health exposes scheduler ages and process identity without changing HTTP liveness', async (t) => {
  setup(t);
  const snapshot = { enabled: true, state: 'running', attempt: 2, failures: 1,
    lastStartedAgeMs: 12, lastCompletedAgeMs: 1000, lastSuccessAgeMs: null,
    nextDueInMs: null, overdueMs: 0, recoveries: 0 };
  const handle = await startServer(0, { heartbeat: () => snapshot });
  t.after(() => handle.close());
  const response = await fetch(`http://127.0.0.1:${handle.port}/health`);
  assert.equal(response.status, 200);
  const health = await response.json();
  assert.equal(health.ok, true);
  assert.equal(health.agentPid, process.pid);
  assert.deepEqual(health.heartbeat, snapshot);
});
