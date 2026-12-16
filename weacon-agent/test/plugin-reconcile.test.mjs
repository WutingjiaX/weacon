import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import test from 'node:test';
import { runPlugin } from '../dist/plugin-core/plugin-engine.js';
import { hash } from '../dist/plugin-core/plugin-config.js';

const exec = promisify(execFile);
test('Agent worker upgrades existing custom Homes without global CLI and preserves revoked/binding-mismatched installs', async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-reconcile-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const homes = ['enabled', 'disabled', 'wrong-binding', 'not-registered'].map(name => path.join(home, name));
  const agent = { ok: true, protocolVersion: 1, connected: true, visible: true, platformSupported: true, agentId: 'test-agent',
    bindingFingerprint: 'test-binding', supportedProviders: ['claude-code'], providers: [], resources: { hookSource: '// v1', skills: [] } };
  const broker = { status: async () => agent, configure: async (provider, providerHome) => {
    agent.providers.push({ provider, providerHome, enabled: true, bindingFingerprint: agent.bindingFingerprint });
  } };
  for (const providerHome of homes) {
    assert.equal((await runPlugin('install', { provider: ['claude-code'] }, { home, env: { WEACON_CLAUDE_CONFIG_DIR: providerHome }, broker, probe: () => '2.1.0' }))[0].status, 'ready');
  }
  const manifest = providerHome => path.join(home, '.weacon/plugins', `claude-code-${hash(providerHome).slice(0, 16)}.json`);
  const disable = JSON.parse(fs.readFileSync(manifest(homes[1]))); disable.disabled = true;
  fs.writeFileSync(manifest(homes[1]), JSON.stringify(disable));
  const wrong = JSON.parse(fs.readFileSync(manifest(homes[2]))); wrong.bindingFingerprint = 'old-binding';
  fs.writeFileSync(manifest(homes[2]), JSON.stringify(wrong));
  agent.providers = agent.providers.filter(item => item.providerHome !== homes[3]);
  const config = path.join(homes[0], 'settings.json');
  const userHook = { hooks: [{ type: 'command', command: 'user-hook' }] };
  const before = JSON.parse(fs.readFileSync(config));
  before.userSetting = 'keep';
  before.hooks.Stop.push(userHook);
  fs.writeFileSync(config, JSON.stringify(before));
  const server = http.createServer(async (req, res) => {
    assert.equal(req.headers.authorization, 'Bearer local-token');
    let body = ''; for await (const chunk of req) body += chunk;
    res.setHeader('content-type', 'application/json');
    if (req.method === 'GET') res.end(JSON.stringify(agent));
    else {
      const input = JSON.parse(body);
      assert.equal(input.providerHome, homes[0]);
      if (!input.enabled) agent.providers = agent.providers.filter(item => item.providerHome !== input.providerHome);
      res.end(JSON.stringify({ ok: true }));
    }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  fs.writeFileSync(path.join(home, '.weacon/agent-local-control.json'), JSON.stringify({ url: `http://127.0.0.1:${server.address().port}`, token: 'local-token', pid: process.pid }));
  fs.mkdirSync(path.join(home, 'bin'));
  fs.writeFileSync(path.join(home, 'bin/claude'), `#!${process.execPath}\nconsole.log('2.1.0');\n`, { mode: 0o700 });
  const env = { ...process.env, HOME: home, PATH: path.join(home, 'bin'), CODEX_HOME: path.join(home, 'isolated-task-codex') };
  agent.resources.hookSource = '// v2';
  const call = async action => JSON.parse((await exec(process.execPath, [new URL('../dist/plugin-worker.js', import.meta.url).pathname, action], { env })).stdout);
  const results = await call('reconcile');
  assert.equal(results.find(item => item.providerHome === homes[0]).status, 'ready');
  assert.equal(results.find(item => item.providerHome === homes[2]).status, 'installed');
  assert.equal(results.some(item => [homes[1], homes[3]].includes(item.providerHome)), false);
  assert.equal(JSON.parse(fs.readFileSync(config)).userSetting, 'keep');
  assert.equal(JSON.parse(fs.readFileSync(manifest(homes[0]))).hookHash, hash('// v2'));
  for (const providerHome of homes.slice(1)) assert.equal(JSON.parse(fs.readFileSync(manifest(providerHome))).hookHash, hash('// v1'));
  const stat = fs.statSync(config).mtimeMs;
  await call('reconcile'); assert.equal(fs.statSync(config).mtimeMs, stat, 'unchanged update does not rewrite trusted definitions');
  agent.resources.hookSource = '// v3';
  assert.equal((await call('inspect-installed')).find(item => item.providerHome === homes[0]).status, 'installed');
  assert.equal(JSON.parse(fs.readFileSync(manifest(homes[0]))).hookHash, hash('// v2'), 'verification must not install');
  assert.equal(fs.existsSync(path.join(home, '.codex')), false);

  const uninstall = async providerHome => {
    const args = [new URL('../dist/plugin-worker.js', import.meta.url).pathname, 'uninstall', 'claude-code'];
    const result = await exec(process.execPath, args, { env: { ...env, PATH: '', WEACON_CLAUDE_CONFIG_DIR: providerHome } }).catch(error => {
      assert.equal(error.code, 1);
      return error;
    });
    return JSON.parse(result.stdout)[0];
  };
  assert.equal((await uninstall(homes[2])).status, 'failed');
  assert.equal(JSON.parse(fs.readFileSync(manifest(homes[2]))).disabled, undefined);
  assert.equal((await uninstall(homes[0])).status, 'uninstalled');
  assert.equal((await uninstall(homes[0])).status, 'uninstalled');
  assert.equal(fs.existsSync(manifest(homes[0])), false);
  assert.deepEqual(JSON.parse(fs.readFileSync(config)), { hooks: { Stop: [userHook] }, userSetting: 'keep' });
  assert.ok(fs.existsSync(manifest(homes[1])), 'other Provider Homes are untouched');
});
