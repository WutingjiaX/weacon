import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runPlugin } from '../dist/plugin-core/plugin-engine.js';
import { piExtensionSource } from '../dist/local-chats/pi-extension-source.js';

test('Pi installs an owned native extension, preserves configuration and modified files, and revokes offline', async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'weacon-pi-plugin-')); t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const pi = path.join(home, 'custom pi'); fs.mkdirSync(pi);
  const settings = '{"defaultProvider":"user-owned","theme":"dark"}\n'; fs.writeFileSync(path.join(pi, 'settings.json'), settings);
  const agent = { ok: true, protocolVersion: 1, connected: true, visible: true, platformSupported: true, agentId: 'agent', bindingFingerprint: 'binding',
    supportedProviders: ['pi'], providers: [], resources: { hookSource: 'hook', piExtensionSource, skills: [] } };
  let offline = false;
  const deps = { home, env: { PI_CODING_AGENT_DIR: pi }, probe: () => '0.84.1', broker: { status: async () => agent,
    configure: async (provider, providerHome, enabled) => { if (offline) throw new Error('offline'); agent.providers = [{ provider, providerHome, enabled, bindingFingerprint: 'binding' }]; } } };
  const run = action => runPlugin(action, { provider: ['pi'] }, deps);
  assert.equal((await run('install'))[0].status, 'ready');
  const extension = path.join(pi, 'extensions', 'weacon-local.ts');
  const before = fs.statSync(extension).mtimeMs;
  assert.equal((await run('install'))[0].status, 'ready'); assert.equal(fs.statSync(extension).mtimeMs, before);
  assert.equal(fs.readFileSync(path.join(pi, 'settings.json'), 'utf8'), settings);
  fs.appendFileSync(extension, '\n// user change\n');
  assert.equal((await run('install'))[0].status, 'failed');
  assert.equal((await run('doctor'))[0].status, 'installed');
  offline = true;
  const removed = (await run('uninstall'))[0]; assert.equal(removed.cleanupPending, true);
  assert.ok(fs.readFileSync(extension, 'utf8').includes('user change'));
  assert.equal((await run('status'))[0].status, 'uninstalled');
});

test('Pi capability gate writes no extension against an older Platform and preserves dangling symlinks', async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'weacon-pi-old-peer-')); t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const pi = path.join(home, '.pi', 'agent');
  const agent = { ok: true, protocolVersion: 1, connected: true, visible: true, platformSupported: true, agentId: 'agent', bindingFingerprint: 'binding',
    providers: [], resources: { hookSource: 'hook', piExtensionSource, skills: [] } };
  const deps = { home, env: { PI_CODING_AGENT_DIR: pi }, probe: () => '0.84.1', broker: { status: async () => agent, configure: async () => { throw new Error('must not configure'); } } };
  const result = await runPlugin('install', { provider: ['pi'] }, deps);
  assert.equal(result[0].status, 'unsupported'); assert.equal(fs.existsSync(pi), false);
  agent.supportedProviders = ['pi']; fs.mkdirSync(path.join(pi, 'extensions'), { recursive: true });
  const extension = path.join(pi, 'extensions', 'weacon-local.ts'); fs.symlinkSync('/nonexistent-user-extension', extension);
  assert.equal((await runPlugin('install', { provider: ['pi'] }, deps))[0].status, 'failed');
  assert.equal(fs.lstatSync(extension).isSymbolicLink(), true);
});
