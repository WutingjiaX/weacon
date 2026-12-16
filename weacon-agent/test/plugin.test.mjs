import { redirectPluginWorker } from './plugin-worker-fixture.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pluginAction, validatePluginResults } from '../dist/actions/plugin.js';
import { startServer } from '../dist/server.js';

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
test('remote plugin preserves partial outcomes, serializes installs, deduplicates and fences bindings', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'weacon-plugin-action-'));
  const previous = { ...process.env };
  process.env.HOME = root;
  process.env.PATH = `${root}${path.delimiter}${process.env.PATH}`;
  process.env.WEACON_AUTH = 'test-binding';
  delete process.env.WEACON_URL;
  t.after(() => { process.env = previous; fs.rmSync(root, { recursive: true, force: true }); });
  const executable = path.join(root, 'weacon-cli');
  fs.writeFileSync(executable, `#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
const action = args[1];
if (action === 'protocol') { console.log(JSON.stringify({version:1})); process.exit(0); }
const providers = args.slice(args.indexOf('--provider') + 1);
if (action === 'install') fs.appendFileSync(path.join(process.env.HOME, 'calls'), JSON.stringify(args)+'\\n');
setTimeout(() => {
 console.log(JSON.stringify(providers.map(provider => ({provider, providerHome:path.join(process.env.HOME,provider),status:action==='install'?(provider==='codex'?'failed':'needs-trust'):'not-installed'}))));
 process.exit(action === 'install' ? 1 : 0);
}, action === 'install' ? 150 : 0);
`, { mode: 0o700 });
  redirectPluginWorker(t, executable);
  assert.equal((await pluginAction('plugin-install', { providers: ['dsh'] }, 'invalid')).ok, false);
  assert.equal((await pluginAction('plugin-install', { providers: ['codex'] }, '../escape')).ok, false);
  assert.equal((await pluginAction('plugin-install', { providers: ['codex'] }, 'latest')).ok, false);
  const accepted = await pluginAction('plugin-install', { providers: ['codex', 'traex'] }, 'install-one');
  assert.equal(accepted.result.accepted, true);
  assert.equal((await pluginAction('plugin-status', {})).result.operation.status, 'running');
  assert.equal((await pluginAction('plugin-install', { providers: ['traex'] }, 'install-two')).ok, false);
  assert.equal((await pluginAction('plugin-install', { providers: ['codex'] }, 'install-one')).result.status, 'running');
  let result;
  for (let index = 0; index < 100; index++) {
    await wait(30);
    result = await pluginAction('plugin-status', {});
    if (result.result.operation.status !== 'running') break;
  }
  assert.equal(result.result.operation.status, 'failed');
  assert.deepEqual(result.result.operation.results.map(item => item.status), ['failed', 'needs-trust']);
  assert.equal(result.result.results.length, 4);
  assert.equal((await pluginAction('plugin-install', { providers: ['codex'] }, 'install-one')).result.status, 'failed');
  assert.equal(fs.readFileSync(path.join(root, 'calls'), 'utf8').trim().split('\n').length, 1);
  const latestFile = path.join(root, '.weacon/plugin-operations/latest.json');
  const receipt = JSON.parse(fs.readFileSync(latestFile));
  const interrupted = { ...receipt, instance: 'previous-process', status: 'running' };
  fs.writeFileSync(latestFile, JSON.stringify(interrupted));
  fs.writeFileSync(path.join(root, '.weacon/plugin-operations', receipt.actionId + '.json'), JSON.stringify(interrupted));
  const { pluginAction: recoveredAction } = await import('../dist/actions/plugin.js?restart');
  assert.equal((await recoveredAction('plugin-status', {})).result.operation.status, 'unknown');
  process.env.WEACON_AUTH = 'different-binding';
  assert.equal((await pluginAction('plugin-status', {})).result.operation, undefined);
  fs.writeFileSync(executable, `#!${process.execPath}\nconsole.log('old cli output')\n`, { mode: 0o700 });
  const failed = await pluginAction('plugin-status', {});
  assert.equal(failed.ok, false);
  assert.match(failed.error, /升级/);
});

test('invalid CLI results cannot be mistaken for successful provider checks', () => {
  assert.throws(() => validatePluginResults([], ['codex']), /无效/);
  assert.throws(() => validatePluginResults([{provider:'codex',providerHome:'/tmp',status:'success'}], ['codex']), /无效/);
  assert.throws(() => validatePluginResults([{provider:'codex',providerHome:'/tmp',status:'ready'},{provider:'codex',providerHome:'/tmp',status:'ready'}], ['codex','traex']), /无效/);
});

test('plugin actions always require binding auth on the direct endpoint', async t => {
  const handle = await startServer(0, { auth: 'binding-key' });
  t.after(() => handle.close());
  for (const type of ['plugin-install', 'plugin-status', 'plugin-uninstall']) {
    const response = await fetch(`http://127.0.0.1:${handle.port}/action`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({type}),
    });
    assert.equal(response.status, 401);
  }
});

test('native launcher continuation always requires binding auth on the direct endpoint', async t => {
  const handle = await startServer(0, { auth: 'binding-key' });
  t.after(() => handle.close());
  for (const type of ['task-chat-send-dsh', 'task-chat-send-antigravity']) {
    for (const operation of ['local-control', 'local-send', 'local-receipt']) {
      const url = `http://127.0.0.1:${handle.port}/action`;
      const body = JSON.stringify({ type, payload: { operation } });
      assert.equal((await fetch(url, { method: 'POST', body })).status, 401);
      assert.equal((await fetch(url, { method: 'POST', body, headers: { authorization: 'Bearer binding-key' } })).status, 400);
    }
  }
});
