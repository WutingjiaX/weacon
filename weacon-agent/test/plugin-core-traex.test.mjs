import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { parse, stringify } from 'smol-toml';
import { runPlugin } from '../dist/plugin-core/plugin-engine.js';
import { configTarget, readConfig } from '../dist/plugin-core/plugin-config.js';
import { readTraexHooks } from '../dist/plugin-core/plugin-traex.js';

const json = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const write = (file, data) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, JSON.stringify(data)); };
function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'weacon-plugin-traex-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  let online = true;
  let trust = 'untrusted';
  let enabled = true;
  const agent = { ok: true, protocolVersion: 1, connected: true, visible: true, platformSupported: true,
    supportedProviders: ['claude-code', 'codex', 'traex'], agentId: 'device', bindingFingerprint: 'binding', providers: [],
    resources: { hookSource: '// immutable test adapter', skills: [{ name: 'weacon-chat', version: '1', files: { 'SKILL.md': 'official skill' } }] } };
  const inspect = provider => async providerHome => {
    const { file, format } = configTarget(provider, providerHome);
    const config = readConfig(file, format);
    return { data: [{ hooks: Object.values(config.hooks ?? {}).filter(Array.isArray).flatMap(groups => groups.flatMap(group => group.hooks.map(hook => ({
      sourcePath: file, command: hook.command, enabled, trustStatus: trust,
    })))) }] };
  };
  const deps = { home, env: {}, probe: () => 'available', codexHooks: inspect('codex'), traexHooks: inspect('traex'), broker: {
    status: async () => { if (!online) throw new Error('offline'); return agent; },
    configure: async (provider, providerHome, active) => {
      agent.providers = agent.providers.filter(item => item.provider !== provider || item.providerHome !== providerHome);
      agent.providers.push({ provider, providerHome, enabled: active, bindingFingerprint: agent.bindingFingerprint });
    },
  } };
  return { home, deps, agent, run: (action, provider = 'traex') => runPlugin(action, { provider: [provider] }, deps),
    trust: value => { trust = value; }, online: value => { online = value; }, enabled: value => { enabled = value; } };
}

test('TraeX sidecar install respects TRAE_HOME, keeps user hooks and checks native trust', async t => {
  const f = fixture(t);
  const home = path.join(f.home, 'custom trae home');
  f.deps.env.TRAE_HOME = home;
  const file = path.join(home, 'cli', 'hooks.json');
  const user = { type: 'command', command: 'keep-user-hook' };
  write(file, { hooks: { SessionStart: [{ hooks: [user] }] } });
  const result = (await f.run('install'))[0];
  assert.equal(result.status, 'needs-trust');
  assert.equal(result.providerHome, home);
  assert.deepEqual(json(file).hooks.SessionStart[0].hooks[0], user);
  for (const name of ['SessionStart', 'UserPromptSubmit', 'Stop', 'SessionEnd']) {
    assert.ok(json(file).hooks[name].at(-1).hooks[0].command.includes("'--provider' 'traex'"));
  }
  assert.ok(fs.existsSync(path.join(home, 'skills', 'weacon-chat', 'SKILL.md')));
  assert.ok(!fs.existsSync(path.join(home, 'hooks.json')));
  assert.ok(!fs.existsSync(path.join(f.home, '.codex')));
  assert.ok(!fs.existsSync(path.join(f.home, '.claude')));
  const before = fs.readFileSync(file, 'utf8');
  await f.run('install');
  assert.equal(fs.readFileSync(file, 'utf8'), before);
  f.trust('trusted');
  assert.equal((await f.run('doctor'))[0].status, 'ready');
  f.trust('modified');
  assert.equal((await f.run('doctor'))[0].status, 'needs-trust');
  f.enabled(false);
  assert.equal((await f.run('doctor'))[0].status, 'unsupported');
});

test('TraeX reuses traecli.toml inline source and preserves trust and later edits on uninstall', async t => {
  const f = fixture(t);
  const home = path.join(f.home, '.trae'); fs.mkdirSync(home);
  const file = path.join(home, 'traecli.toml');
  fs.writeFileSync(file, stringify({ model: 'retain', hooks: { state: { user: { trusted_hash: 'do-not-touch' } },
    SessionStart: [{ hooks: [{ type: 'command', command: 'user-before' }] }] } }));
  assert.equal((await f.run('install'))[0].status, 'needs-trust');
  assert.ok(!fs.existsSync(path.join(home, 'cli', 'hooks.json')));
  const config = parse(fs.readFileSync(file, 'utf8'));
  config.model = 'edited-after-install';
  config.hooks.SessionStart.push({ hooks: [{ type: 'command', command: 'user-after' }] });
  fs.writeFileSync(file, stringify(config));
  await f.run('uninstall');
  const after = parse(fs.readFileSync(file, 'utf8'));
  assert.equal(after.model, 'edited-after-install');
  assert.equal(after.hooks.state.user.trusted_hash, 'do-not-touch');
  assert.equal(after.hooks.SessionStart[0].hooks[0].command, 'user-before');
  assert.deepEqual(after.hooks.SessionStart[1].hooks, []);
  assert.equal(after.hooks.SessionStart[2].hooks[0].command, 'user-after');
});

test('TraeX trust-only TOML stays unchanged and offline uninstall revokes the receiver durably', async t => {
  const f = fixture(t);
  const home = path.join(f.home, '.trae'); fs.mkdirSync(home);
  const file = path.join(home, 'traecli.toml');
  const source = stringify({ hooks: { state: { user: { trusted_hash: 'original' } } } });
  fs.writeFileSync(file, source);
  await f.run('install');
  assert.equal(fs.readFileSync(file, 'utf8'), source);
  const root = path.join(f.home, '.weacon', 'plugins');
  const manifest = path.join(root, fs.readdirSync(root).find(name => name.startsWith('traex-') && name.endsWith('.json')));
  f.online(false);
  assert.equal((await f.run('uninstall'))[0].cleanupPending, true);
  assert.equal(json(manifest).disabled, true);
  assert.equal((await f.run('status'))[0].status, 'uninstalled');
  assert.deepEqual(json(path.join(home, 'cli', 'hooks.json')).hooks, {});
  f.online(true);
  assert.equal((await f.run('uninstall'))[0].cleanupPending, undefined);
  assert.ok(!fs.existsSync(manifest));
});

test('older peers reject TraeX before native config writes while existing providers still install', async t => {
  const f = fixture(t);
  for (const supported of [undefined, ['claude-code', 'codex']]) {
    f.agent.supportedProviders = supported;
    const result = (await f.run('install'))[0];
    assert.equal(result.status, 'failed'); assert.match(result.message, /Upgrade Platform and weacon-agent/);
    assert.ok(!fs.existsSync(path.join(f.home, '.trae')));
  }
  assert.equal((await f.run('install', 'claude-code'))[0].status, 'ready');
  f.agent.supportedProviders = ['traex'];
  await f.run('install');
  f.agent.supportedProviders = [];
  assert.equal((await f.run('doctor'))[0].status, 'unsupported');
});

test('upgrading only TraeX preserves installed Codex and Claude scripts and definitions', async t => {
  const f = fixture(t); f.trust('trusted');
  for (const provider of ['claude-code', 'codex', 'traex']) assert.equal((await f.run('install', provider))[0].status, 'ready');
  const root = path.join(f.home, '.weacon', 'plugins');
  const files = fs.readdirSync(root).filter(name => /^(codex|claude-code)-.*\.json$/.test(name)).flatMap(name => {
    const file = path.join(root, name); const manifest = json(file);
    return [file, manifest.configFile, manifest.hookFile];
  });
  const previous = files.map(file => fs.readFileSync(file, 'utf8'));
  f.agent.resources.hookSource += '\n// upgrade';
  await f.run('install');
  assert.deepEqual(files.map(file => fs.readFileSync(file, 'utf8')), previous);
});

const hasTraex = spawnSync('traex', ['-h'], { stdio: 'ignore' }).status === 0;
test('native TraeX loads all installed hooks from the sidecar and inline TOML without granting trust', { skip: !hasTraex }, async t => {
  const f = fixture(t);
  f.deps.traexHooks = readTraexHooks;
  const installation = (await f.run('install'))[0];
  assert.equal(installation.status, 'needs-trust', JSON.stringify(installation));
  const home = path.join(f.home, '.trae');
  let report = await readTraexHooks(home, os.tmpdir());
  assert.equal(report.data.flatMap(item => item.hooks).filter(hook => hook.sourcePath === path.join(home, 'cli', 'hooks.json')).length, 4);
  const hooks = json(path.join(home, 'cli', 'hooks.json'));
  fs.unlinkSync(path.join(home, 'cli', 'hooks.json'));
  fs.writeFileSync(path.join(home, 'traecli.toml'), stringify(hooks));
  report = await readTraexHooks(home, os.tmpdir());
  const native = report.data.flatMap(item => item.hooks).filter(hook => hook.sourcePath === path.join(home, 'traecli.toml'));
  assert.equal(native.length, 4);
  assert.ok(native.every(hook => hook.trustStatus === 'untrusted'));
});
