import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import {
  hasStalledHeartbeat,
  HEARTBEAT_RESTART_COOLDOWN_MS,
  requestAgentHealth,
} from '../dist/agent-health.js';
import { Supervisor } from '../dist/supervisor.js';

const childPid = 12345;
const health = (heartbeat = {}, agentPid = childPid) => ({
  ok: true, agentPid,
  heartbeat: { enabled: true, state: 'waiting', overdueMs: 0, ...heartbeat },
});

async function serverFor(t, handler) {
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });
  return server.address().port;
}

function supervisorFor(port, options = {}) {
  const supervisor = new Supervisor({ port, healthTimeoutMs: 1_000, ...options });
  // Install a child fixture without spawning/killing an actual Agent process.
  supervisor.child = { pid: childPid };
  supervisor.restarts = 0;
  supervisor.restart = async () => { supervisor.restarts += 1; };
  return supervisor;
}

test('network failures with an advancing heartbeat never trigger a scheduler restart', async (t) => {
  const port = await serverFor(t, (_req, res) => res.end(JSON.stringify(health({
    failures: 200, lastSuccessAgeMs: 3_600_000, lastCompletedAgeMs: 1_000,
    state: 'running', overdueMs: 0,
  }))));
  const supervisor = supervisorFor(port);
  for (let i = 0; i < 8; i++) await supervisor.checkHealth();
  assert.equal(supervisor.restarts, 0);
  assert.equal(supervisor.healthFailures, 0);
});

test('a stalled scheduler restarts only after two minutes and respects five minute cooldown', async (t) => {
  let overdueMs = 119_999;
  const port = await serverFor(t, (_req, res) => res.end(JSON.stringify(health({ overdueMs }))));
  const supervisor = supervisorFor(port);
  await supervisor.checkHealth();
  assert.equal(supervisor.restarts, 0);
  overdueMs = 120_000;
  await supervisor.checkHealth();
  assert.equal(supervisor.restarts, 1);
  await supervisor.checkHealth();
  assert.equal(supervisor.restarts, 1);
  supervisor.lastHeartbeatRestartAt -= HEARTBEAT_RESTART_COOLDOWN_MS;
  await supervisor.checkHealth();
  assert.equal(supervisor.restarts, 2);
});

test('old agent responses remain HTTP-only compatible', async (t) => {
  const port = await serverFor(t, (_req, res) => res.end('{"ok":true,"agentId":"old"}'));
  const supervisor = supervisorFor(port);
  supervisor.healthFailures = 5;
  await supervisor.checkHealth();
  assert.equal(supervisor.healthFailures, 0);
  assert.equal(supervisor.restarts, 0);
});

test('disabled, terminal, malformed, and wrong-identity heartbeats cannot restart a child', () => {
  for (const value of [
    health({ enabled: false, overdueMs: 999_999 }),
    health({ state: 'fatal', overdueMs: 999_999 }),
    health({ state: 'stopped', overdueMs: 999_999 }),
    health({ overdueMs: '999999' }),
    health({ overdueMs: Infinity }),
    health({ overdueMs: 999_999 }, childPid + 1),
    { heartbeat: { enabled: true, state: 'running', overdueMs: 999_999 } },
  ]) assert.equal(hasStalledHeartbeat(value, childPid), false);
});

test('a different process on the health port cannot trigger a watchdog restart', async (t) => {
  const port = await serverFor(t, (_req, res) => res.end(JSON.stringify(health({ overdueMs: 999_999 }, childPid + 1))));
  const supervisor = supervisorFor(port, { healthFailureThreshold: 1 });
  await supervisor.checkHealth();
  assert.equal(supervisor.restarts, 0);
});

for (const response of ['stalled', 'failure']) {
  test(`a late ${response} health response cannot affect a replacement child`, async (t) => {
    let entered;
    const received = new Promise((resolve) => { entered = resolve; });
    let release;
    const port = await serverFor(t, (_req, res) => {
      release = () => {
        if (response === 'failure') res.statusCode = 500;
        res.end(JSON.stringify(health({ overdueMs: 999_999 })));
      };
      entered();
    });
    const supervisor = supervisorFor(port, { healthFailureThreshold: 1 });
    const pending = supervisor.checkHealth();
    await received;
    supervisor.child = { pid: childPid + 1 };
    release();
    await pending;
    assert.equal(supervisor.restarts, 0);
    assert.equal(supervisor.healthFailures, 0);
  });
}

test('stopping while health is in flight cannot restart the stopped Agent', async (t) => {
  let entered;
  const received = new Promise((resolve) => { entered = resolve; });
  let release;
  const port = await serverFor(t, (_req, res) => {
    release = () => res.end(JSON.stringify(health({ overdueMs: 999_999 })));
    entered();
  });
  const supervisor = supervisorFor(port);
  const pending = supervisor.checkHealth();
  await received;
  supervisor.stopped = true;
  release();
  await pending;
  assert.equal(supervisor.restarts, 0);
});

test('HTTP failures still require the configured consecutive failure threshold', async (t) => {
  const port = await serverFor(t, (_req, res) => { res.statusCode = 503; res.end(); });
  const supervisor = supervisorFor(port);
  for (let i = 0; i < 5; i++) await supervisor.checkHealth();
  assert.equal(supervisor.restarts, 0);
  await supervisor.checkHealth();
  assert.equal(supervisor.restarts, 1);
});

test('health body reads have a full deadline even while bytes keep arriving', async (t) => {
  const port = await serverFor(t, (_req, res) => {
    res.write('{');
    const timer = setInterval(() => res.write(' '), 5);
    res.on('close', () => clearInterval(timer));
  });
  await assert.rejects(requestAgentHealth(port, 50), /timed out/);
});

test('health body size is bounded and aborted bodies reject', async (t) => {
  let oversized = true;
  const port = await serverFor(t, async (_req, res) => {
    if (oversized) res.end(' '.repeat(65 * 1024));
    else {
      res.write('{');
      await delay(5);
      res.destroy();
    }
  });
  await assert.rejects(requestAgentHealth(port, 1_000), /exceeds 64 KiB/);
  oversized = false;
  await assert.rejects(requestAgentHealth(port, 1_000), /aborted/);
});
