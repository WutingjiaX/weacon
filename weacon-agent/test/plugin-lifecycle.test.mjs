import { redirectPluginWorker } from './plugin-worker-fixture.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import ts from 'typescript';
import { pluginAction as initialPluginAction } from '../dist/actions/plugin.js';
import { configureWsCallbackTransport } from '../dist/callback.js';
import { flushActionLogs } from '../dist/logger.js';
import { fingerprint } from '../dist/local-chats/store.js';

const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(check) {
  for (let i = 0; i < 200; i++) { if (check()) return; await pause(10); }
  throw new Error('Plugin lifecycle did not settle');
}

test('real plugin callbacks pass Platform validation and recover an old install before replacing latest', async t => {
  let pluginAction = initialPluginAction;
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'plugin-lifecycle-'));
  const previous = { ...process.env };
  process.env.HOME = home;
  process.env.PATH = home + path.delimiter + process.env.PATH;
  process.env.WEACON_URL = 'https://plugin.test';
  process.env.WEACON_AUTH = 'test-binding';
  t.after(async () => { await flushActionLogs(); process.env = previous; fs.rmSync(home, { recursive: true, force: true }); });
  const received = [], recorded = new Map();
  const modules = {
    'next/server': { NextResponse: { json: (body, init) => Response.json(body, init) } },
    '@/module/agents/registry': { recordCallback: async body => {
      const inserted = !recorded.has(body.eventId);
      recorded.set(body.eventId, body);
      return { id: 1, inserted };
    } },
    '@/module/devbox/keys': { getBoundAuthForAgent: async () => 'test-binding' },
    '@/module/local-chats/callback-policy': { isLocalManagedCallback: async () => false },
  };
  const source = fs.readFileSync(new URL('../../platform/app/api/callback/route.ts', import.meta.url), 'utf8');
  const code = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  const exports = {};
  new Function('exports', 'require', code)(exports, name => modules[name] ?? {});
  configureWsCallbackTransport(async body => {
    const response = await exports.POST(new Request('https://plugin.test/api/callback', {
      method: 'POST', headers: { authorization: 'Bearer test-binding', 'content-type': 'application/json' }, body: JSON.stringify(body),
    }));
    received.push({ body, status: response.status });
    return response.ok;
  });
  const executable = path.join(home, 'weacon-cli');
  fs.writeFileSync(executable, `#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');
const args=process.argv.slice(2);
const operation = args[1];
const output = operation === 'protocol' ? {version:1} : args.slice(args.indexOf('--provider') + 1).map(provider => ({
  provider, providerHome: '/tmp/test-home', status: operation === 'uninstall' ? 'uninstalled' : process.env.PLUGIN_TEST_STATUS || 'ready',
  ...(operation === 'uninstall' && provider === 'codex' ? {cleanupPending:true} : {}),
}));
const print = () => console.log(JSON.stringify(output));
if (operation === 'status' && process.env.PLUGIN_TEST_DELAY_STATUS === '1') {
  const started = path.join(process.env.HOME, 'status-started');
  const release = path.join(process.env.HOME, 'status-release');
  fs.writeFileSync(started, '');
  const stopAt = Date.now() + 3500;
  const timer = setInterval(() => {
    if (!fs.existsSync(release) && Date.now() < stopAt) return;
    clearInterval(timer);
    print();
  }, 10);
} else print();
`, { mode: 0o700 });
  redirectPluginWorker(t, executable);
  const read = name => JSON.parse(fs.readFileSync(path.join(home, '.weacon/plugin-operations', name+'.json'), 'utf8'));
  assert.equal((await pluginAction('plugin-install', { providers: ['codex'] }, 'successful')).ok, true);
  await until(() => received.some(item => item.body.actionId === 'successful' && item.body.type === 'done'));
  assert.equal(read('successful').status, 'done');
  const writeInterrupted = name => {
    const receipt = { actionId: name, binding: fingerprint(), instance: 'old-process', status: 'running', providers: ['codex'], checkedAt: new Date().toISOString() };
    for (const file of [name, 'latest']) fs.writeFileSync(path.join(home, '.weacon/plugin-operations', file+'.json'), JSON.stringify(receipt));
  };
  writeInterrupted('interrupted');
  ({ pluginAction } = await import(`../dist/actions/plugin.js?restart=${Date.now()}`));
  process.env.PLUGIN_TEST_STATUS = 'failed';
  assert.equal((await pluginAction('plugin-install', { providers: ['codex'] }, 'new-install')).ok, true);
  assert.equal(read('interrupted').status, 'unknown', 'old operation must recover before a new latest pointer is written');
  assert.equal(read('latest').actionId, 'new-install');
  await until(() => received.some(item => item.body.actionId === 'new-install' && item.body.type === 'failed'));
  const recovered = received.find(item => item.body.actionId === 'interrupted');
  assert.equal(recovered.body.payload.outcomeUnknown, true);
  process.env.PLUGIN_TEST_STATUS = 'ready';
  process.env.PLUGIN_TEST_DELAY_STATUS = '1';
  const staleCheck = pluginAction('plugin-status', {});
  await until(() => fs.existsSync(path.join(home, 'status-started')));
  const removal = await pluginAction('plugin-uninstall', { providers: ['codex'] }, 'remove-one');
  assert.equal(removal.result.accepted, true);
  const inProgress = (await pluginAction('plugin-status', {})).result.operation;
  assert.equal(inProgress.actionType, 'plugin-uninstall');
  assert.deepEqual(inProgress.providers, ['claude-code', 'codex', 'traex', 'pi']);
  assert.equal((await pluginAction('plugin-install', { providers: ['codex'] }, 'overlap')).ok, false);
  assert.equal((await pluginAction('plugin-install', { providers: ['codex'] }, 'remove-one')).ok, false);
  await until(() => received.some(item => item.body.actionId === 'remove-one' && item.body.type === 'failed'));
  const failedRemoval = received.find(item => item.body.actionId === 'remove-one' && item.body.type === 'failed');
  assert.equal(failedRemoval.body.actionType, 'plugin-uninstall');
  assert.equal(failedRemoval.body.payload.results.find(item => item.provider === 'codex').cleanupPending, true);
  delete process.env.PLUGIN_TEST_DELAY_STATUS;
  process.env.PLUGIN_TEST_STATUS = 'not-installed';
  fs.writeFileSync(path.join(home, 'status-release'), '');
  const statusAfterRemoval = (await staleCheck).result;
  assert.equal(statusAfterRemoval.operation.actionId, 'remove-one');
  assert.equal(statusAfterRemoval.results.find(item => item.provider === 'traex').status, 'not-installed');
  writeInterrupted('interrupted');
  ({ pluginAction } = await import(`../dist/actions/plugin.js?restart=${Date.now()}`));
  fs.unlinkSync(executable);
  assert.equal((await pluginAction('plugin-status', {})).ok, false);
  await until(() => received.filter(item => item.body.actionId === 'interrupted').length === 2);
  const recoveryIds = received.filter(item => item.body.actionId === 'interrupted').map(item => item.body.eventId);
  assert.equal(recoveryIds[0], recoveryIds[1], 'recovery retries must have stable event ids');
  assert.equal(read('interrupted').status, 'unknown', 'CLI failure must not prevent recovery');
  assert.ok(received.every(item => item.status === 200), JSON.stringify(received.map(item => ({ type: item.body.type, status: item.status }))));
  assert.ok(received.every(item => /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(item.body.eventId)));
  assert.ok(received.every(item => !('binding' in JSON.parse(JSON.stringify(item.body.payload)))));
  assert.equal(recorded.size, 7, 'two install results, one uninstall result and one deduplicated recovery');
});
