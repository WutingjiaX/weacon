import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { runPlugin } from '../dist/plugin-core/plugin-engine.js';
import { configTarget, hash } from '../dist/plugin-core/plugin-config.js';
import { managedSkillResources } from '../dist/managed-skills.js';

for (const provider of ['claude-code', 'codex', 'traex', 'pi']) {
  test(`${provider} plugin upgrade installs the router before retiring legacy and bot-only skills in a custom Home`, async t => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'weacon-skill-retirement-'));
    t.after(() => fs.rmSync(home, { recursive: true, force: true }));
    const providerHome = path.join(home, 'custom-home');
    const resources = managedSkillResources();
    const retired = ['weacon-chat', 'create-scheduled-task', 'lark-bot-notify', 'update-chat-status', 'weacon-notify', 'weacon-bot-context'];
    const agent = { connected: true, visible: true, platformSupported: true, agentId: 'agent', bindingFingerprint: 'binding',
      supportedProviders: [provider], providers: [], resources: { hookSource: '// hook', piExtensionSource: '// extension',
        skills: [] } };
    const nativeHooks = async () => {
      const { file } = configTarget(provider, providerHome);
      if (!fs.existsSync(file)) return { data: [] };
      const config = JSON.parse(fs.readFileSync(file, 'utf8'));
      return { data: [{ hooks: Object.values(config.hooks).flatMap(groups => groups.flatMap(group =>
        group.hooks.map(hook => ({ sourcePath: file, command: hook.command, enabled: true, trustStatus: 'trusted' })))) }] };
    };
    const envName = { 'claude-code': 'WEACON_CLAUDE_CONFIG_DIR', codex: 'CODEX_HOME', traex: 'TRAE_HOME', pi: 'PI_CODING_AGENT_DIR' }[provider];
    const deps = { home, env: { [envName]: providerHome }, probe: () => '2.1.0', codexHooks: nativeHooks, traexHooks: nativeHooks,
      broker: { status: async () => agent, configure: async () => {
        agent.providers = [{ provider, providerHome, enabled: true, bindingFingerprint: 'binding' }];
      } } };
    assert.equal((await runPlugin('install', { provider: [provider] }, deps))[0].status, 'ready');
    agent.resources.skills = resources;
    // Recreate a former global installation of the bot-only resource.
    const manifestFile = path.join(home, '.weacon', 'plugins', `${provider}-${hash(providerHome).slice(0, 16)}.json`);
    const manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
    for (const name of retired) {
      const target = path.join(providerHome, 'skills', name);
      fs.mkdirSync(target, { recursive: true });
      fs.writeFileSync(path.join(target, 'SKILL.md'), `# ${name}`);
      fs.writeFileSync(path.join(target, '.weacon-managed.json'), JSON.stringify({ managedBy: 'weacon-agent', name, version: '1', contentHash: 'old' }));
      manifest.skills.push({ directory: target, hash: 'old', created: false });
    }
    fs.writeFileSync(manifestFile, JSON.stringify(manifest));
    const userSkill = path.join(providerHome, 'skills', 'user-notify');
    fs.mkdirSync(userSkill, { recursive: true });
    fs.writeFileSync(path.join(userSkill, 'SKILL.md'), '# User-owned notification skill');
    assert.equal((await runPlugin('status', { provider: [provider] }, deps))[0].status, 'installed');
    assert.equal(fs.existsSync(path.join(providerHome, 'skills', 'weacon-bot-context')), true, 'status is read-only');
    assert.equal(fs.existsSync(path.join(providerHome, 'skills', 'weacon-cli')), false, 'status does not install the router');
    const conflict = path.join(providerHome, 'skills', 'weacon-cli');
    fs.mkdirSync(conflict);
    fs.writeFileSync(path.join(conflict, 'SKILL.md'), '# User-owned router');
    assert.equal((await runPlugin('install', { provider: [provider] }, deps))[0].status, 'failed');
    for (const name of retired) assert.ok(fs.existsSync(path.join(providerHome, 'skills', name)), 'failed router installation preserves the old entry');
    assert.equal(fs.readFileSync(path.join(conflict, 'SKILL.md'), 'utf8'), '# User-owned router');
    fs.rmSync(conflict, { recursive: true });
    assert.equal((await runPlugin('install', { provider: [provider] }, deps))[0].status, 'ready');
    for (const name of retired) assert.equal(fs.existsSync(path.join(providerHome, 'skills', name)), false);
    assert.equal(fs.readFileSync(path.join(userSkill, 'SKILL.md'), 'utf8'), '# User-owned notification skill');
    for (const resource of resources) {
      const directory = path.join(providerHome, 'skills', resource.name);
      assert.equal(fs.readFileSync(path.join(directory, 'SKILL.md'), 'utf8'), resource.files['SKILL.md']);
      for (const [name, content] of Object.entries(resource.files)) assert.equal(fs.readFileSync(path.join(directory, name), 'utf8'), content);
    }
    assert.equal((await runPlugin('install', { provider: [provider] }, deps))[0].status, 'ready');
    const reference = path.join(providerHome, 'skills/weacon-cli/references/weacon-chat.md');
    fs.unlinkSync(reference);
    assert.equal((await runPlugin('status', { provider: [provider] }, deps))[0].status, 'installed');
    assert.equal(fs.existsSync(reference), false, 'status is read-only when a reference is missing');
    assert.equal((await runPlugin('install', { provider: [provider] }, deps))[0].status, 'ready');
    assert.equal(fs.readFileSync(reference, 'utf8'), resources[0].files['references/weacon-chat.md']);
    fs.appendFileSync(reference, '\nuser edit');
    assert.equal((await runPlugin('install', { provider: [provider] }, deps))[0].status, 'failed');
    assert.ok(fs.readFileSync(reference, 'utf8').endsWith('user edit'), 'preserve modified references');
  });
}
