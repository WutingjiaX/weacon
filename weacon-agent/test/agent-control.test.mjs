import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';
import { agentControl } from '../dist/actions/agent-control.js';

test('Restart only forwards the action id, probes the running CLI and reports unsupported CLI', async (t) => {
  const original = process.env.WEACON_CLI_CONTROL_URL;
  t.after(() => {
    if (original === undefined) delete process.env.WEACON_CLI_CONTROL_URL;
    else process.env.WEACON_CLI_CONTROL_URL = original;
  });
  delete process.env.WEACON_CLI_CONTROL_URL;
  assert.equal((await agentControl('restart-agent', {})).ok, false);
  const requests = [];
  let supported = true;
  let updateCodexSupported = false;
  const server = http.createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    requests.push({ path: req.url, method: req.method, body });
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify(req.url === '/health'
      ? { ok: true, capabilities: supported ? ['restart-stack', 'restart-status', ...(updateCodexSupported ? ['restart-update-codex'] : [])] : ['restart-stack'] }
      : req.url === '/restart-status' ? { ok: true, receipt: { actionId: 'request-id', status: 'done', current: true } }
      : { ok: true, restarting: true }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  process.env.WEACON_CLI_CONTROL_URL = `http://127.0.0.1:${server.address().port}`;
  assert.deepEqual((await agentControl('restart-agent', { operation: 'probe' })).result, { supported: true, updateCodexSupported: false });
  updateCodexSupported = true;
  assert.deepEqual((await agentControl('restart-agent', { operation: 'probe' })).result, { supported: true, updateCodexSupported: true });
  supported = false;
  assert.equal((await agentControl('restart-agent', { operation: 'probe' })).result.supported, false);
  assert.equal((await agentControl('restart-agent', {}, undefined)).ok, false);
  const result = await agentControl('restart-agent', { command: 'untrusted shell', auth: 'untrusted secret' }, 'request-id');
  assert.equal(result.ok, true);
  assert.deepEqual(requests.at(-1), { path: '/restart', method: 'POST', body: '{"actionId":"request-id"}' });
  assert.equal((await agentControl('restart-agent', { updateCodex: true, command: 'untrusted shell' }, 'upgrade-id')).ok, true);
  assert.deepEqual(requests.at(-1), { path: '/restart-with-codex-update', method: 'POST', body: '{"actionId":"upgrade-id"}' });
  const status = await agentControl('restart-agent', { operation: 'status', restartActionId: 'request-id', agentPid: 1 });
  assert.equal(status.result.receipt.current, true);
  assert.deepEqual(JSON.parse(requests.at(-1).body), { actionId: 'request-id', agentPid: process.pid });
});

test('loopback connection failure does not claim that a restart was rejected', async () => {
  const original = process.env.WEACON_CLI_CONTROL_URL;
  process.env.WEACON_CLI_CONTROL_URL = 'http://127.0.0.1:1';
  try {
    const result = await agentControl('restart-agent', {}, 'request-id');
    assert.equal(result.ok, false);
    assert.equal(result.result.outcomeUnknown, true);
  } finally {
    if (original === undefined) delete process.env.WEACON_CLI_CONTROL_URL;
    else process.env.WEACON_CLI_CONTROL_URL = original;
  }
});

test('existing Update still validates exact version before forwarding', async () => {
  const original = process.env.WEACON_CLI_CONTROL_URL;
  process.env.WEACON_CLI_CONTROL_URL = 'http://127.0.0.1:1';
  try {
    const result = await agentControl('update-agent', { weaconUrl: 'https://test', auth: 'secret', targetVersion: 'latest' });
    assert.equal(result.ok, false);
    assert.match(result.error, /targetVersion/);
  } finally {
    if (original === undefined) delete process.env.WEACON_CLI_CONTROL_URL;
    else process.env.WEACON_CLI_CONTROL_URL = original;
  }
});

test('Update forwards Codex verification and restart info when the supervisor provides it', async (t) => {
  const original = process.env.WEACON_CLI_CONTROL_URL;
  const results = [
    { codexVersion: '0.173.0', restartRequired: true },
    { codexNotInstalled: true, restartRequired: false },
    {},
  ];
  let index = 0;
  const requests = [];
  const receipt = { actionId: 'original-update', targetVersion: '1.2.3', outcome: { ok: true, codexNotInstalled: true } };
  const server = http.createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    requests.push({ url: req.url, body: JSON.parse(body) });
    res.end(JSON.stringify(req.url === '/update-status' ? { ok: true, receipt }
      : { ok: true, from: '1.2.3', to: '1.2.3', updated: false, ...results[index++] }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  t.after(() => {
    if (original === undefined) delete process.env.WEACON_CLI_CONTROL_URL;
    else process.env.WEACON_CLI_CONTROL_URL = original;
  });
  process.env.WEACON_CLI_CONTROL_URL = `http://127.0.0.1:${server.address().port}`;
  for (const expected of results) {
    const result = await agentControl('update-agent', { weaconUrl: 'https://test', auth: 'secret', targetVersion: '1.2.3' }, 'original-update');
    assert.deepEqual(result.result, { updated: false, from: '1.2.3', to: '1.2.3', targetVersion: '1.2.3', ...expected });
  }
  assert.equal(requests[0].body.actionId, 'original-update');
  assert.match(requests[0].body.sourceInstanceId, /^[a-f0-9-]{36}$/);
  const status = await agentControl('update-agent', { operation: 'status', updateActionId: 'original-update' }, 'status-action');
  assert.deepEqual(requests.at(-1), { url: '/update-status', body: { actionId: 'original-update' } });
  assert.deepEqual(status.result, { receipt });
});
