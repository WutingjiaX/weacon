import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import test from 'node:test';
import { parse, stringify } from 'smol-toml';
import { runPlugin } from '../dist/plugin-core/plugin-engine.js';
import { createPluginBroker } from '../dist/plugin-core/plugin-broker.js';
import { configTarget, readManifest, withFileLock } from '../dist/plugin-core/plugin-config.js';

function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'weacon-plugin-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const agent = { ok: true, protocolVersion: 1, connected: true, visible: true, platformSupported: true,
    agentId: 'device-1', bindingFingerprint: 'binding-1', providers: [],
    resources: { hookSource: '// Weacon test adapter\n', skills: [{ name: 'weacon-chat', version: '1', files: { 'SKILL.md': 'Weacon read skill', 'manifest.json': '{"name":"weacon-chat","version":"1"}' } }] } };
  let trust = 'untrusted';
  let online = true;
  const configured = [];
  const deps = { home, env: {}, probe: () => '1.0.0', broker: {
    status: async () => { if (!online) throw new Error('WEACON_NOT_CONNECTED: offline'); return agent; },
    configure: async (provider, providerHome, enabled) => {
      configured.push({ provider, providerHome, enabled });
      agent.providers = agent.providers.filter(item => item.provider !== provider || item.providerHome !== providerHome);
      agent.providers.push({ provider, providerHome, enabled, bindingFingerprint: agent.bindingFingerprint });
    },
  }, codexHooks: async providerHome => {
    const { file, format } = configTarget('codex', providerHome);
    const config = fs.existsSync(file) ? format === 'toml' ? parse(fs.readFileSync(file, 'utf8')) : JSON.parse(fs.readFileSync(file, 'utf8')) : {};
    const hooks = Object.entries(config.hooks || {}).flatMap(([event, groups]) => !Array.isArray(groups) ? [] : groups.flatMap((group, index) => group.hooks.map((hook, hookIndex) => ({ sourcePath: file, command: hook.command,
      key: `${file}:${event.replace(/[A-Z]/g, (letter, offset) => `${offset ? '_' : ''}${letter.toLowerCase()}`)}:${index}:${hookIndex}`, enabled: true, trustStatus: trust }))));
    return { data: [{ hooks }] };
  } };
  const run = (action, provider) => runPlugin(action, provider ? { provider: [provider] } : {}, deps);
  return { home, deps, run, agent, configured, setTrust: value => { trust = value; }, setOnline: value => { online = value; } };
}
function writeJson(file, value) { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, JSON.stringify(value, null, 2)); }
function json(file) { return JSON.parse(fs.readFileSync(file, 'utf8')); }

test('install preserves user and AI report hooks, stays idempotent and reads native Codex trust', async t => {
  const f = fixture(t);
  const file = path.join(f.home, '.claude', 'settings.json');
  const user = { type: 'command', command: 'ai-report-hook-run claude-code sessionStart', timeout: 30 };
  writeJson(file, { env: { USER_MODEL: 'retained' }, hooks: { SessionStart: [{ hooks: [user] }] } });
  let result = await f.run('install');
  assert.deepEqual(result.map(item => item.status), ['ready', 'needs-trust']);
  const after = fs.readFileSync(file, 'utf8');
  assert.equal(json(file).env.USER_MODEL, 'retained');
  assert.deepEqual(json(file).hooks.SessionStart[0].hooks[0], user);
  result = await f.run('install');
  assert.equal(fs.readFileSync(file, 'utf8'), after);
  assert.equal(json(file).hooks.SessionStart.length, 2);
  assert(fs.readdirSync(path.dirname(file)).some(name => name.endsWith('.bak')));
  f.setTrust('trusted');
  assert.deepEqual((await f.run('doctor')).map(item => item.status), ['ready', 'ready']);
  f.agent.bindingFingerprint = 'new-owner-binding';
  assert((await f.run('status')).every(item => item.status === 'installed'));
});

test('one provider invalid configuration does not conceal another provider success', async t => {
  const f = fixture(t);
  fs.mkdirSync(path.join(f.home, '.claude'), { recursive: true });
  fs.writeFileSync(path.join(f.home, '.claude', 'settings.json'), '{broken');
  assert.deepEqual((await f.run('install')).map(item => item.status), ['failed', 'needs-trust']);
  assert.equal(fs.readFileSync(path.join(f.home, '.claude', 'settings.json'), 'utf8'), '{broken');
  assert.equal(f.configured.length, 1);
  assert.equal(f.configured[0].provider, 'codex');
});

test('native Agent tools install as owned configuration, preserve separate approvals and uninstall without regranting', async t => {
  const f = fixture(t);
  f.agent.agentTools = 1;
  f.setTrust('trusted');
  const codexFile = path.join(f.home, '.codex', 'config.toml');
  const claudeState = path.join(f.home, '.claude.json');
  writeJson(claudeState, { mcpServers: { existing: { command: '/bin/true' } } });
  const [claude, codex] = await f.run('install');
  assert.equal(claude.localAgentTools, 'configured');
  assert.equal(codex.localAgentTools, 'configured');
  const claudeSettings = json(path.join(f.home, '.claude', 'settings.json'));
  assert.match(claudeSettings.hooks.PreToolUse[0].matcher, /weacon_local_agent/);
  assert.equal(json(claudeState).mcpServers.existing.command, '/bin/true');
  const original = parse(fs.readFileSync(codexFile, 'utf8'));
  assert.match(original.mcp_servers.weacon_local_agent.args[0], /dist\/mcp\/local-agent-server\.js$/);
  assert.equal(original.mcp_servers.weacon_local_agent.default_tools_approval_mode, undefined);
  original.mcp_servers.weacon_local_agent.default_tools_approval_mode = 'prompt';
  original.mcp_servers.weacon_local_agent.enabled = false;
  fs.writeFileSync(codexFile, stringify(original));
  const [disabled] = await f.run('install', 'codex');
  assert.equal(disabled.localAgentTools, 'unavailable');
  assert.equal(parse(fs.readFileSync(codexFile, 'utf8')).mcp_servers.weacon_local_agent.enabled, false);
  await f.run('uninstall', 'claude-code');
  assert.deepEqual(json(claudeState).mcpServers, { existing: { command: '/bin/true' } });
  await f.run('uninstall', 'codex');
  assert.equal(parse(fs.readFileSync(codexFile, 'utf8')).mcp_servers.weacon_local_agent.default_tools_approval_mode, 'prompt');
});

test('uninstall removes only owned handlers and preserves later config and Skill edits', async t => {
  const f = fixture(t);
  await f.run('install', 'claude-code');
  const file = path.join(f.home, '.claude', 'settings.json');
  const settings = json(file);
  settings.permissions = { allow: ['Read'] };
  settings.hooks.SessionStart[0].hooks.push({ type: 'command', command: 'user-after-install' });
  settings.hooks.Stop[0].hooks[0].command += ' --user-edit';
  writeJson(file, settings);
  fs.appendFileSync(path.join(f.home, '.claude', 'skills', 'weacon-chat', 'SKILL.md'), '\nuser edit');
  assert.equal((await f.run('uninstall', 'claude-code'))[0].status, 'uninstalled');
  assert.equal(json(file).hooks.SessionStart[0].hooks[0].command, 'user-after-install');
  assert(json(file).hooks.Stop[0].hooks[0].command.endsWith('--user-edit'));
  assert.deepEqual(json(file).permissions, { allow: ['Read'] });
  assert(fs.readFileSync(path.join(f.home, '.claude', 'skills', 'weacon-chat', 'SKILL.md'), 'utf8').includes('user edit'));
  assert.equal((await f.run('uninstall', 'claude-code'))[0].status, 'uninstalled');
});

test('custom home and inline TOML reuse existing source without creating hooks.json', async t => {
  const f = fixture(t);
  const codexHome = path.join(f.home, 'custom codex home');
  f.deps.env.CODEX_HOME = codexHome;
  fs.mkdirSync(codexHome);
  fs.writeFileSync(path.join(codexHome, 'config.toml'), stringify({ model: 'retain-model', hooks: { SessionStart: [{ matcher: 'startup', hooks: [{ type: 'command', command: 'user-hook' }] }] } }));
  const result = await f.run('install', 'codex');
  assert.equal(result[0].status, 'needs-trust');
  assert.equal(result[0].providerHome, codexHome);
  assert(!fs.existsSync(path.join(codexHome, 'hooks.json')));
  const config = parse(fs.readFileSync(path.join(codexHome, 'config.toml'), 'utf8'));
  assert.equal(config.model, 'retain-model');
  assert.equal(config.hooks.SessionStart[0].hooks[0].command, 'user-hook');
  config.model = 'edited-later';
  fs.writeFileSync(path.join(codexHome, 'config.toml'), stringify(config));
  await f.run('uninstall', 'codex');
  const after = parse(fs.readFileSync(path.join(codexHome, 'config.toml'), 'utf8'));
  assert.equal(after.model, 'edited-later');
  assert.equal(after.hooks.SessionStart.length, 1);
});

test('hooks.state metadata alone does not create a TOML hook source or alter native trust', async t => {
  const f = fixture(t);
  const dir = path.join(f.home, '.codex');
  fs.mkdirSync(dir);
  const original = stringify({ hooks: { state: { existing: { trusted_hash: 'keep-existing-trust' } } } });
  fs.writeFileSync(path.join(dir, 'config.toml'), original);
  await f.run('install', 'codex');
  assert(fs.existsSync(path.join(dir, 'hooks.json')));
  assert.equal(fs.readFileSync(path.join(dir, 'config.toml'), 'utf8'), original);
});

test('offline, changed binding and absent receiver configuration never report ready', async t => {
  const f = fixture(t);
  await f.run('install', 'claude-code');
  f.setOnline(false);
  assert.equal((await f.run('status', 'claude-code'))[0].status, 'offline');
  await assert.rejects(f.run('install', 'claude-code'), /NOT_CONNECTED/);
  f.setOnline(true);
  f.agent.providers = [];
  assert.equal((await f.run('doctor', 'claude-code'))[0].status, 'installed');
  f.agent.platformSupported = false;
  await assert.rejects(f.run('install', 'claude-code'), /Platform/);
});

test('failure after config mutation leaves an owned and uninstallable installation', async t => {
  const f = fixture(t);
  f.deps.broker.configure = async () => { throw new Error('receiver failure'); };
  assert.equal((await f.run('install', 'claude-code'))[0].status, 'failed');
  const root = path.join(f.home, '.weacon', 'plugins');
  const manifestFile = fs.readdirSync(root).find(file => file.startsWith('claude-code-') && file.endsWith('.json'));
  assert(readManifest(path.join(root, manifestFile)));
  f.setOnline(false);
  assert.equal((await f.run('uninstall', 'claude-code'))[0].status, 'uninstalled');
  assert.deepEqual(json(path.join(f.home, '.claude', 'settings.json')).hooks, {});
});

test('shared lock remains held through asynchronous broker operations', async t => {
  const f = fixture(t);
  const file = path.join(f.home, '.weacon', 'plugins', 'manifest');
  let finish;
  const operation = withFileLock(file, () => new Promise(resolve => { finish = resolve; }));
  assert.throws(() => withFileLock(file, () => undefined), /locked/);
  finish();
  await operation;
  assert.doesNotThrow(() => withFileLock(file, () => undefined));
});

test('broker authenticates live loopback and rejects stale PID or nonloopback discovery', async t => {
  const f = fixture(t);
  const server = http.createServer((req, res) => {
    assert.equal(req.headers.authorization, 'Bearer private-token');
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(f.agent));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const stateFile = path.join(f.home, '.weacon', 'agent-local-control.json');
  writeJson(stateFile, { url: `http://127.0.0.1:${server.address().port}`, pid: process.pid, token: 'private-token' });
  assert.equal((await createPluginBroker(f.home).status()).agentId, 'device-1');
  writeJson(stateFile, { url: 'http://127.0.0.1.evil.invalid:1234', pid: process.pid, token: 'private-token' });
  await assert.rejects(createPluginBroker(f.home).status(), /NOT_CONNECTED/);
  writeJson(stateFile, { url: `http://127.0.0.1:${server.address().port}`, pid: 2147483647, token: 'private-token' });
  await assert.rejects(createPluginBroker(f.home).status(), /NOT_CONNECTED/);
});

test('reinstall and adapter upgrade preserve user hook positions and change only Weacon definition', async t => {
  const f = fixture(t);
  await f.run('install', 'codex');
  const file = path.join(f.home, '.codex', 'hooks.json');
  const config = json(file);
  config.hooks.SessionStart.push({ hooks: [{ type: 'command', command: 'added-after-weacon' }] });
  writeJson(file, config);
  const weaconBefore = config.hooks.SessionStart[0].hooks[0].command;
  await f.run('install', 'codex');
  assert.equal(json(file).hooks.SessionStart[1].hooks[0].command, 'added-after-weacon');
  f.agent.resources.hookSource += '// adapter upgrade\n';
  assert.equal((await f.run('status', 'codex'))[0].status, 'needs-trust');
  await f.run('install', 'codex');
  const after = json(file);
  assert.notEqual(after.hooks.SessionStart[0].hooks[0].command, weaconBefore);
  assert.equal(after.hooks.SessionStart[1].hooks[0].command, 'added-after-weacon');
});

test('preexisting official Skills are reused and retained by uninstall', async t => {
  const f = fixture(t);
  const directory = path.join(f.home, '.claude', 'skills', 'weacon-chat');
  fs.mkdirSync(directory, { recursive: true });
  for (const [name, content] of Object.entries(f.agent.resources.skills[0].files)) fs.writeFileSync(path.join(directory, name), content);
  assert.equal((await f.run('install', 'claude-code'))[0].status, 'ready');
  await f.run('uninstall', 'claude-code');
  assert(fs.existsSync(path.join(directory, 'SKILL.md')));
  assert(!fs.existsSync(path.join(f.home, '.weacon', 'plugins', 'hook.cjs')));
});

test('plugin-created Skill upgrades are atomic and edited user Skills are preserved', async t => {
  const f = fixture(t);
  await f.run('install', 'claude-code');
  f.agent.resources.skills[0].files['SKILL.md'] = 'official upgrade';
  assert.equal((await f.run('install', 'claude-code'))[0].status, 'ready');
  const file = path.join(f.home, '.claude', 'skills', 'weacon-chat', 'SKILL.md');
  assert.equal(fs.readFileSync(file, 'utf8'), 'official upgrade');
  fs.appendFileSync(file, '\nuser customization');
  assert.equal((await f.run('status', 'claude-code'))[0].status, 'installed');
  assert.equal((await f.run('install', 'claude-code'))[0].status, 'failed');
  assert(fs.readFileSync(file, 'utf8').endsWith('user customization'));
});

test('Skill preflight failure leaves no partially installed earlier Skill', async t => {
  const f = fixture(t);
  f.agent.resources.skills.push({ name: 'other-skill', version: '1', files: { 'SKILL.md': 'official' } });
  const conflict = path.join(f.home, '.claude', 'skills', 'other-skill');
  fs.mkdirSync(conflict, { recursive: true });
  fs.writeFileSync(path.join(conflict, 'SKILL.md'), 'user-owned');
  assert.equal((await f.run('install', 'claude-code'))[0].status, 'failed');
  assert(!fs.existsSync(path.join(f.home, '.claude', 'skills', 'weacon-chat')));
  assert.equal(fs.readFileSync(path.join(conflict, 'SKILL.md'), 'utf8'), 'user-owned');
});

test('uninstall retains empty Codex source slots so later user hook trust indices stay stable', async t => {
  const f = fixture(t);
  await f.run('install', 'codex');
  const file = path.join(f.home, '.codex', 'hooks.json');
  const config = json(file);
  config.hooks.SessionStart.push({ hooks: [{ type: 'command', command: 'later-user-hook' }] });
  writeJson(file, config);
  await f.run('uninstall', 'codex');
  assert.deepEqual(json(file).hooks.SessionStart[0].hooks, []);
  assert.equal(json(file).hooks.SessionStart[1].hooks[0].command, 'later-user-hook');
});

test('unavailable native binary and user-disabled hooks cannot be ready', async t => {
  const f = fixture(t);
  await f.run('install', 'claude-code');
  const file = path.join(f.home, '.claude', 'settings.json');
  writeJson(file, { ...json(file), disableAllHooks: true });
  assert.equal((await f.run('doctor', 'claude-code'))[0].status, 'unsupported');
  f.deps.probe = () => { throw new Error('Native binary is missing'); };
  assert.equal((await f.run('doctor', 'claude-code'))[0].status, 'failed');
});

function manifestPath(f, provider = 'claude-code') {
  const root = path.join(f.home, '.weacon', 'plugins');
  return path.join(root, fs.readdirSync(root).find(name => name.startsWith(`${provider}-`) && name.endsWith('.json')));
}

test('offline uninstall persists revocation through status and permits online receiver cleanup', async t => {
  const f = fixture(t);
  await f.run('install', 'claude-code');
  const file = manifestPath(f);
  const installed = json(file);
  const configuredBefore = f.configured.length;
  f.setOnline(false);
  const result = (await f.run('uninstall', 'claude-code'))[0];
  assert.equal(result.status, 'uninstalled');
  assert.equal(result.cleanupPending, true);
  assert.equal(f.configured.length, configuredBefore);
  assert.deepEqual(json(file), { ...installed, disabled: true });
  assert.deepEqual(json(path.join(f.home, '.claude', 'settings.json')).hooks, {});
  for (const action of ['status', 'doctor', 'uninstall']) {
    const status = (await f.run(action, 'claude-code'))[0];
    assert.equal(status.status, 'uninstalled');
    assert.equal(status.cleanupPending, true);
    assert.equal(json(file).disabled, true);
  }
  // Agent-side restart/registration tests consume this same persistent marker;
  // the old receiver state is intentionally still enabled until acknowledged.
  assert.equal(f.agent.providers[0].enabled, true);
  f.setOnline(true);
  const onlineStatus = (await f.run('status', 'claude-code'))[0];
  assert.equal(onlineStatus.status, 'uninstalled');
  assert.equal(onlineStatus.cleanupPending, true);
  const cleanup = (await f.run('uninstall', 'claude-code'))[0];
  assert.equal(cleanup.status, 'uninstalled');
  assert.equal(cleanup.cleanupPending, undefined);
  assert.deepEqual(f.configured.at(-1), { provider: 'claude-code', providerHome: installed.providerHome, enabled: false });
  assert(!fs.existsSync(file));
  assert.equal((await f.run('status', 'claude-code'))[0].status, 'not-installed');
  assert.equal((await f.run('install', 'claude-code'))[0].status, 'ready');
  assert.equal(json(file).disabled, undefined);
  assert.equal(f.agent.providers[0].enabled, true);
});

test('receiver disable failure retains durable revocation and cleanup is retryable', async t => {
  const f = fixture(t);
  await f.run('install', 'claude-code');
  const file = manifestPath(f);
  const configure = f.deps.broker.configure;
  f.deps.broker.configure = async (provider, providerHome, enabled) => {
    if (!enabled) {
      assert.equal(json(file).disabled, true, 'revocation must precede the receiver request');
      throw new Error('local broker request failed');
    }
    await configure(provider, providerHome, enabled);
  };
  const result = (await f.run('uninstall', 'claude-code'))[0];
  assert.equal(result.status, 'uninstalled');
  assert.equal(result.cleanupPending, true);
  assert.match(result.message, /local broker request failed/);
  assert.equal(json(file).disabled, true);
  assert.deepEqual(json(path.join(f.home, '.claude', 'settings.json')).hooks, {});
  f.deps.broker.configure = configure;
  assert.equal((await f.run('uninstall', 'claude-code'))[0].cleanupPending, undefined);
  assert(!fs.existsSync(file));
});

test('reinstall after offline uninstall clears revocation only after native hooks are restored', async t => {
  const f = fixture(t);
  await f.run('install', 'claude-code');
  const file = manifestPath(f);
  f.setOnline(false);
  await f.run('uninstall', 'claude-code');
  assert.equal(json(file).disabled, true);
  f.setOnline(true);
  const configure = f.deps.broker.configure;
  f.deps.broker.configure = async (provider, providerHome, enabled) => {
    if (enabled) {
      assert.equal(json(file).disabled, undefined);
      assert.equal(json(path.join(providerHome, 'settings.json')).hooks.SessionStart.length, 1);
    }
    await configure(provider, providerHome, enabled);
  };
  assert.equal((await f.run('install', 'claude-code'))[0].status, 'ready');
  assert.equal(json(file).disabled, undefined);
  assert.equal(f.agent.providers[0].enabled, true);
});

test('failed native cleanup and failed reinstall keep the durable revocation effective', async t => {
  const f = fixture(t);
  await f.run('install', 'claude-code');
  const file = manifestPath(f);
  const config = path.join(f.home, '.claude', 'settings.json');
  const original = fs.readFileSync(config, 'utf8');
  fs.writeFileSync(config, '{invalid-user-edit');
  f.setOnline(false);
  assert.equal((await f.run('uninstall', 'claude-code'))[0].status, 'failed');
  assert.equal(json(file).disabled, true);
  assert.equal((await f.run('doctor', 'claude-code'))[0].status, 'uninstalled');
  f.setOnline(true);
  assert.equal((await f.run('install', 'claude-code'))[0].status, 'failed');
  assert.equal(json(file).disabled, true);
  fs.writeFileSync(config, original);
  assert.equal((await f.run('uninstall', 'claude-code'))[0].status, 'uninstalled');
  assert(!fs.existsSync(file));
});

test('upgrading only Claude leaves Codex immutable script, native definition and manifest unchanged', async t => {
  const f = fixture(t);
  f.setTrust('trusted');
  assert.deepEqual((await f.run('install')).map(item => item.status), ['ready', 'ready']);
  const claudeManifestFile = manifestPath(f, 'claude-code');
  const codexManifestFile = manifestPath(f, 'codex');
  const claudeManifest = json(claudeManifestFile);
  const codexManifest = json(codexManifestFile);
  assert.notEqual(claudeManifest.hookFile, codexManifest.hookFile);
  const codexScriptBefore = fs.readFileSync(codexManifest.hookFile, 'utf8');
  const codexManifestBefore = fs.readFileSync(codexManifestFile, 'utf8');
  const codexConfigBefore = fs.readFileSync(codexManifest.configFile, 'utf8');
  f.agent.resources.hookSource += '// new adapter release\n';
  assert.equal((await f.run('install', 'claude-code'))[0].status, 'ready');
  const upgraded = json(claudeManifestFile);
  assert.notEqual(upgraded.hookFile, claudeManifest.hookFile);
  assert.equal(fs.readFileSync(upgraded.hookFile, 'utf8'), f.agent.resources.hookSource);
  assert.equal(fs.readFileSync(claudeManifest.hookFile, 'utf8'), codexScriptBefore);
  assert.equal(fs.readFileSync(codexManifest.hookFile, 'utf8'), codexScriptBefore);
  assert.equal(fs.readFileSync(codexManifestFile, 'utf8'), codexManifestBefore);
  assert.equal(fs.readFileSync(codexManifest.configFile, 'utf8'), codexConfigBefore);
  assert.deepEqual((await f.run('status')).map(item => item.status), ['ready', 'ready']);
  assert.match((await f.run('status', 'codex'))[0].message, /remains active/);
});

test('legacy manifests retain shared hook.cjs fallback until explicitly upgraded', async t => {
  const f = fixture(t);
  await f.run('install', 'claude-code');
  const file = manifestPath(f, 'claude-code');
  const manifest = json(file);
  const modernScript = manifest.hookFile;
  const legacyScript = path.join(f.home, '.weacon', 'plugins', 'hook.cjs');
  const source = fs.readFileSync(modernScript, 'utf8');
  fs.writeFileSync(legacyScript, source, { mode: 0o600 });
  const settings = json(manifest.configFile);
  for (const groups of Object.values(settings.hooks)) for (const group of groups) for (const hook of group.hooks) {
    hook.command = hook.command.replace(modernScript, legacyScript);
  }
  for (const entry of manifest.entries) entry.handler.command = entry.handler.command.replace(modernScript, legacyScript);
  delete manifest.hookFile;
  writeJson(manifest.configFile, settings);
  writeJson(file, manifest);
  assert.equal((await f.run('status', 'claude-code'))[0].status, 'ready');
  f.agent.resources.hookSource += '// next adapter\n';
  await f.run('install', 'codex');
  assert.equal(fs.readFileSync(legacyScript, 'utf8'), source);
  assert.equal(json(file).hookFile, undefined);
  assert.equal((await f.run('status', 'claude-code'))[0].status, 'ready');
  await f.run('install', 'claude-code');
  assert(path.isAbsolute(json(file).hookFile));
  assert.notEqual(json(file).hookFile, legacyScript);
  assert.equal(fs.readFileSync(legacyScript, 'utf8'), source);
});

test('immutable resource collisions preserve modified scripts and private revocation permissions are repaired', async t => {
  const f = fixture(t);
  await f.run('install', 'claude-code');
  const file = manifestPath(f);
  const manifest = json(file);
  fs.writeFileSync(manifest.hookFile, 'user edited the cached script');
  assert.equal((await f.run('install', 'claude-code'))[0].status, 'failed');
  assert.equal(fs.readFileSync(manifest.hookFile, 'utf8'), 'user edited the cached script');
  assert.equal((await f.run('status', 'claude-code'))[0].status, 'installed');
  const root = path.dirname(file);
  fs.chmodSync(root, 0o755);
  f.setOnline(false);
  assert.equal((await f.run('uninstall', 'claude-code'))[0].status, 'uninstalled');
  assert.equal(fs.statSync(root).mode & 0o777, 0o700);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  fs.chmodSync(file, 0o644);
  assert.equal((await f.run('uninstall', 'claude-code'))[0].status, 'uninstalled');
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
});
