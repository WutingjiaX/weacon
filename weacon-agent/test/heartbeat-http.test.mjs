import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { createHeartbeat } from '../dist/heartbeat.js';
import { reportToWeacon } from '../dist/report.js';
import { startServer } from '../dist/server.js';

test('an unfinished HTTP body times out and reporting resumes while health stays responsive', { timeout: 30_000 }, async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'weacon-heartbeat-http-'));
  t.mock.method(os, 'homedir', () => home);
  let received = 0;
  let heartbeat;
  const platform = http.createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    assert.deepEqual(JSON.parse(raw).activeChatIds, []);
    received += 1;
    res.writeHead(200, { 'content-type': 'application/json' });
    if (received === 1) res.write('{'); // Headers succeed; the first body never ends.
    else res.end('{"ok":true,"actionAuthRequired":true}');
  });
  await new Promise((resolve) => platform.listen(0, '127.0.0.1', resolve));
  const handle = await startServer(0, { auth: 'bound-key', heartbeat: () => heartbeat?.snapshot() });
  t.after(async () => {
    heartbeat?.stop();
    platform.closeAllConnections();
    await handle.close();
    await new Promise((resolve) => platform.close(resolve));
    fs.rmSync(home, { recursive: true, force: true });
  });
  const weaconUrl = `http://127.0.0.1:${platform.address().port}`;
  heartbeat = createHeartbeat({
    report: async (signal, quiet) => ({ connected: await reportToWeacon(
      weaconUrl, handle.port, 'bound-key', quiet, false,
      undefined, undefined, { signal },
    ) }),
  });
  heartbeat.start();
  const deadline = Date.now() + 25_000;
  while (!received && Date.now() < deadline) await delay(25);
  const healthUrl = `http://127.0.0.1:${handle.port}/health`;
  const before = await fetch(healthUrl, { signal: AbortSignal.timeout(1000) }).then((r) => r.json());
  assert.equal(before.heartbeat.state, 'running');
  while ((heartbeat.snapshot().attempt < 3 || heartbeat.snapshot().state !== 'waiting') && Date.now() < deadline) {
    await delay(25);
  }
  const after = await fetch(healthUrl, { signal: AbortSignal.timeout(1000) }).then((r) => r.json());
  assert.equal(received, 3, 'the failed report must be followed by two successful reports');
  assert.equal(after.agentPid, before.agentPid);
  assert.equal(after.heartbeat.recoveries, 1);
  assert.equal(after.heartbeat.failures, 0);
  assert(after.heartbeat.lastSuccessAgeMs < 1000);
  // The recovered report still applies the platform's authentication handshake.
  const ping = await fetch(`http://127.0.0.1:${handle.port}/action`, {
    method: 'POST', body: '{"type":"ping"}',
  });
  assert.equal(ping.status, 401);
});
