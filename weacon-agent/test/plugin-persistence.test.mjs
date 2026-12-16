import { redirectPluginWorker } from './plugin-worker-fixture.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { configureWsCallbackTransport } from '../dist/callback.js';
import { flushActionLogs } from '../dist/logger.js';

const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(check) {
  for (let i = 0; i < 200; i++) { if (check()) return; await pause(10); }
  throw new Error('Plugin persistence did not settle');
}
async function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'plugin-persistence-'));
  const previous = { ...process.env }, originalRename = fs.renameSync;
  process.env.HOME = home;
  process.env.PATH = home + path.delimiter + process.env.PATH;
  process.env.WEACON_URL = 'https://plugin.test';
  process.env.WEACON_AUTH = 'test-binding';
  const delivered = [], attempts = [];
  let fault = () => false;
  fs.renameSync = (from, to) => {
    let value;
    try { value = JSON.parse(fs.readFileSync(from, 'utf8')); } catch { return originalRename(from, to); }
    if (fault(String(to), value)) {
      if (value.body) attempts.push(value.body.eventId);
      throw Object.assign(new Error('injected write failure'), { code: 'ENOSPC' });
    }
    return originalRename(from, to);
  };
  configureWsCallbackTransport(async body => { delivered.push(body); return true; });
  fs.writeFileSync(path.join(home, 'weacon-cli'), `#!${process.execPath}
const args=process.argv.slice(2);
console.log(JSON.stringify(args[1]==='protocol'?{version:1}:args.slice(args.indexOf('--provider')+1).map(provider=>({provider,providerHome:'/tmp/fixture-home',status:'ready'}))));
`, { mode: 0o700 });
  redirectPluginWorker(t, path.join(home, 'weacon-cli'));
  const agent = await import(`../dist/actions/plugin.js?fixture=${home}`);
  t.after(async () => {
    fs.renameSync = originalRename;
    await agent.flushPluginReceipts();
    await flushActionLogs();
    for (const key of Object.keys(process.env)) if (!(key in previous)) delete process.env[key];
    Object.assign(process.env, previous);
    fs.rmSync(home, { recursive: true, force: true });
  });
  return { home, agent, delivered, attempts, fault: fn => { fault = fn; },
    read: name => JSON.parse(fs.readFileSync(path.join(home, '.weacon/plugin-operations', name + '.json'), 'utf8')) };
}

for (const failure of ['latest', 'all-receipts']) {
  test(`terminal ${failure} failure preserves a queryable completion and repairs disk`, async t => {
    const f = await fixture(t);
    let failures = 0;
    f.fault((file, value) => {
      const fail = file.includes('/plugin-operations/') && value.status === 'done'
        && (failure === 'all-receipts' || file.endsWith('/latest.json'));
      if (fail) failures++;
      return fail;
    });
    assert.equal((await f.agent.pluginAction('plugin-install', { providers: ['codex'] }, 'receipt-failure')).ok, true);
    await until(() => failures > 0 && f.delivered.some(body => body.type === 'done'));
    const status = await f.agent.pluginAction('plugin-status', {});
    assert.equal(status.result.operation.status, 'done');
    assert.match(status.result.operation.error, /持久化/);
    assert.equal(f.read('latest').status, 'running');
    if (failure === 'latest') {
      const restarted = await import(`../dist/actions/plugin.js?partial=${f.home}`);
      assert.equal((await restarted.pluginAction('plugin-status', {})).result.operation.status, 'done', 'restart must prefer canonical completion over stale latest');
      await restarted.flushPluginReceipts();
    }
    f.fault(() => false);
    await f.agent.flushPluginReceipts();
    assert.equal(f.read('latest').status, 'done');
    assert.equal(f.read('receipt-failure').terminalReported, true);
  });
}

test('failed outbox write stays pending, then startup retries without a page request', async t => {
  const f = await fixture(t);
  f.fault((file, value) => file.includes('/ws/outbox/') && value.body?.type === 'done');
  assert.equal((await f.agent.pluginAction('plugin-install', { providers: ['codex'] }, 'outbox-failure')).ok, true);
  await until(() => f.attempts.length > 0);
  assert.equal(f.read('latest').status, 'done');
  assert.equal(f.read('latest').terminalReported, false);
  assert.equal(f.delivered.filter(body => body.type === 'done').length, 0);
  f.fault(() => false);
  const restarted = await import(`../dist/actions/plugin.js?recovery=${f.home}`);
  const stop = restarted.startPluginRecovery();
  t.after(stop);
  await until(() => f.read('outbox-failure').terminalReported === true);
  const terminal = f.delivered.find(body => body.type === 'done');
  assert.equal(terminal.eventId, f.attempts[0], 'retries keep the exact event identity');
  assert.equal(f.read('latest').status, 'done');
});

test('startup repairs the crash window after terminal receipt but before callback enqueue', async t => {
  const f = await fixture(t);
  assert.equal((await f.agent.pluginAction('plugin-install', { providers: ['codex'] }, 'crash-window')).ok, true);
  await until(() => f.read('latest').terminalReported === true);
  for (const name of ['latest', 'crash-window']) {
    const value = f.read(name);
    value.terminalReported = false;
    fs.writeFileSync(path.join(f.home, '.weacon/plugin-operations', name + '.json'), JSON.stringify(value));
  }
  const restarted = await import(`../dist/actions/plugin.js?crash=${f.home}`);
  const stop = restarted.startPluginRecovery();
  t.after(stop);
  await until(() => f.delivered.filter(body => body.type === 'done').length === 2);
  assert.equal(f.delivered.filter(body => body.type === 'done')[0].eventId, f.delivered.filter(body => body.type === 'done')[1].eventId);
  await until(() => f.read('crash-window').terminalReported === true);
});


test('retrying an older completion never replaces the newer installation pointer', async t => {
  const f = await fixture(t);
  f.fault((file, value) => file.includes('/ws/outbox/') && value.body?.type === 'done' && value.body.actionId === 'older-install');
  await f.agent.pluginAction('plugin-install', { providers: ['codex'] }, 'older-install');
  await until(() => f.attempts.length > 0);
  await f.agent.pluginAction('plugin-install', { providers: ['traex'] }, 'newer-install');
  await until(() => f.read('latest').status === 'done' && f.read('latest').actionId === 'newer-install');
  f.fault(() => false);
  await f.agent.flushPluginReceipts();
  assert.equal(f.read('latest').actionId, 'newer-install');
  assert.equal(f.read('older-install').terminalReported, true);
  assert.equal(f.read('newer-install').terminalReported, true);
});
