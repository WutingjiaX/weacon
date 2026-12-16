import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { managedSkillResources, reconcileManagedSkills } from '../dist/managed-skills.js';

function fixture(t, body = '# Managed skill\n') {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'weacon-managed-skills-'));
  const skillsRoot = path.join(home, 'package-skills');
  const source = path.join(skillsRoot, 'weacon-example');
  fs.mkdirSync(source, { recursive: true });
  fs.writeFileSync(path.join(source, 'manifest.json'), '{"name":"weacon-example","version":"1.0.0"}\n');
  fs.writeFileSync(path.join(source, 'SKILL.md'), body);
  const previous = {
    HOME: process.env.HOME,
    WEACON_CLAUDE_CONFIG_DIR: process.env.WEACON_CLAUDE_CONFIG_DIR,
    CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR,
    CODEX_HOME: process.env.CODEX_HOME,
    TRAE_HOME: process.env.TRAE_HOME,
    PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR,
  };
  process.env.HOME = home;
  delete process.env.WEACON_CLAUDE_CONFIG_DIR;
  delete process.env.CLAUDE_CONFIG_DIR;
  delete process.env.CODEX_HOME;
  delete process.env.TRAE_HOME;
  delete process.env.PI_CODING_AGENT_DIR;
  t.after(() => {
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    fs.rmSync(home, { recursive: true, force: true });
  });
  return { home, skillsRoot, source };
}

test('installs packaged skills for Claude Code, Codex, TraeX, Pi, dsh, and Antigravity idempotently', (t) => {
  const { home, skillsRoot } = fixture(t);
  const first = reconcileManagedSkills(skillsRoot);
  assert.deepEqual(first.map((item) => [item.provider, item.status]), [
    ['claude-code', 'installed'],
    ['codex', 'installed'],
    ['traex', 'installed'],
    ['pi', 'installed'],
    ['dsh', 'installed'],
    ['antigravity', 'installed'],
  ]);
  for (const providerHome of ['.claude', '.codex', '.trae', path.join('.pi', 'agent'), '.dsh', path.join('.gemini', 'antigravity-cli')]) {
    const target = path.join(home, providerHome, 'skills', 'weacon-example');
    assert.equal(fs.readFileSync(path.join(target, 'SKILL.md'), 'utf8'), '# Managed skill\n');
    assert.equal(JSON.parse(fs.readFileSync(path.join(target, '.weacon-managed.json'), 'utf8')).managedBy, 'weacon-agent');
  }
  assert.ok(reconcileManagedSkills(skillsRoot).every((item) => item.status === 'unchanged'));
});

test('ships one router and complete internal references through startup reconciliation and plugin resources', (t) => {
  const { home } = fixture(t);
  const skills = ['weacon-cli'];
  const [resource] = managedSkillResources();
  assert.deepEqual(Object.keys(resource.files).filter(name => name.startsWith('references/')).sort(),
    ['agent-config', 'create-scheduled-task', 'lark-bot-notify', 'local-agent', 'orchestrator', 'update-chat-status', 'weacon-chat', 'workspace'].map(name => `references/${name}.md`));
  assert.deepEqual(Object.keys(resource.files).filter(name => name.endsWith('SKILL.md')), ['SKILL.md']);
  const results = reconcileManagedSkills();
  assert.equal(results.length, skills.length * 6);
  assert.ok(results.every((item) => skills.includes(item.skill) && item.status === 'installed'));
  assert.deepEqual(managedSkillResources().map(item => item.name).sort(), skills);
  for (const providerHome of ['.claude', '.codex', '.trae', path.join('.pi', 'agent'), '.dsh', path.join('.gemini', 'antigravity-cli')]) {
    const root = path.join(home, providerHome, 'skills');
    assert.deepEqual(fs.readdirSync(root).sort(), skills);
    for (const skill of skills) {
      const target = path.join(root, skill);
      const marker = JSON.parse(fs.readFileSync(path.join(target, '.weacon-managed.json'), 'utf8'));
      assert.equal(marker.name, skill);
      assert.equal(marker.managedBy, 'weacon-agent');
      assert.equal(fs.readFileSync(path.join(target, 'SKILL.md'), 'utf8'),
        fs.readFileSync(new URL(`../managed-skills/${skill}/SKILL.md`, import.meta.url), 'utf8'));
      for (const [name, content] of Object.entries(resource.files)) assert.equal(fs.readFileSync(path.join(target, name), 'utf8'), content);
    }
  }
  assert.ok(reconcileManagedSkills().every((item) => item.status === 'unchanged'));
});

test('reference-only updates, deletions and missing files reconcile the complete bundle', t => {
  const { home, skillsRoot, source } = fixture(t);
  const reference = path.join(source, 'references', 'action.md');
  fs.mkdirSync(path.dirname(reference));
  fs.writeFileSync(reference, 'version 1');
  reconcileManagedSkills(skillsRoot);
  const target = path.join(home, '.codex', 'skills', 'weacon-example');
  const originalHash = JSON.parse(fs.readFileSync(path.join(target, '.weacon-managed.json'))).contentHash;
  fs.writeFileSync(reference, 'version 2');
  assert.ok(reconcileManagedSkills(skillsRoot).every(item => item.status === 'updated'));
  assert.equal(fs.readFileSync(path.join(target, 'references/action.md'), 'utf8'), 'version 2');
  assert.notEqual(JSON.parse(fs.readFileSync(path.join(target, '.weacon-managed.json'))).contentHash, originalHash);
  fs.unlinkSync(path.join(target, 'references/action.md'));
  assert.equal(reconcileManagedSkills(skillsRoot).find(item => item.provider === 'codex').status, 'updated');
  assert.equal(fs.readFileSync(path.join(target, 'references/action.md'), 'utf8'), 'version 2');
  fs.unlinkSync(reference);
  assert.ok(reconcileManagedSkills(skillsRoot).every(item => item.status === 'updated'));
  assert.equal(fs.existsSync(path.join(target, 'references/action.md')), false);
});

test('router migration retires old managed entries only in Homes where the replacement succeeds', t => {
  const { home } = fixture(t);
  const names = ['weacon-chat', 'create-scheduled-task', 'lark-bot-notify', 'update-chat-status', 'weacon-notify'];
  const roots = ['.claude', '.codex', '.trae', '.pi/agent', '.dsh'].map(name => path.join(home, name, 'skills'));
  for (const root of roots) {
    for (const name of names) {
      const directory = path.join(root, name);
      fs.mkdirSync(directory, { recursive: true });
      fs.writeFileSync(path.join(directory, 'SKILL.md'), `# ${name}`);
      fs.writeFileSync(path.join(directory, '.weacon-managed.json'), JSON.stringify({ managedBy: 'weacon-agent', name, version: '1', contentHash: 'old' }));
    }
  }
  // Preserve an independently maintained same-name user Skill.
  fs.unlinkSync(path.join(roots[0], 'weacon-chat/.weacon-managed.json'));
  const originalRename = fs.renameSync;
  fs.renameSync = (source, target) => {
    if (target === path.join(roots[1], 'weacon-cli')) throw new Error('simulated router install failure');
    return originalRename(source, target);
  };
  try {
    const results = reconcileManagedSkills();
    assert.equal(results.find(item => item.provider === 'codex').status, 'failed');
    assert.ok(results.filter(item => item.provider !== 'codex').every(item => item.status === 'installed'));
  } finally { fs.renameSync = originalRename; }
  for (const root of roots) {
    for (const name of names) {
      assert.equal(fs.existsSync(path.join(root, name)), root === roots[1] || (root === roots[0] && name === 'weacon-chat'));
    }
  }
});

test('rejects symlinked resources and independently discoverable nested Skills', t => {
  const { source, skillsRoot } = fixture(t);
  const reference = path.join(source, 'reference.md');
  fs.symlinkSync(path.join(source, 'SKILL.md'), reference);
  assert.ok(reconcileManagedSkills(skillsRoot).every(item => item.status === 'failed'));
  fs.unlinkSync(reference);
  fs.mkdirSync(path.join(source, 'references'));
  fs.writeFileSync(path.join(source, 'references/SKILL.md'), 'unexpected second skill');
  assert.ok(reconcileManagedSkills(skillsRoot).every(item => item.status === 'failed'));
});

test('disabled skills retire owned installations across all Homes and preserve user skills', (t) => {
  const { home, skillsRoot, source } = fixture(t);
  reconcileManagedSkills(skillsRoot);
  const customCodex = path.join(home, 'custom-codex');
  fs.renameSync(path.join(home, '.codex'), customCodex);
  process.env.CODEX_HOME = customCodex;
  const userSkill = path.join(home, '.claude', 'skills', 'weacon-example');
  fs.unlinkSync(path.join(userSkill, '.weacon-managed.json'));
  fs.writeFileSync(path.join(userSkill, 'SKILL.md'), '# User skill\n');
  fs.writeFileSync(path.join(source, 'manifest.json'), JSON.stringify({ name: 'weacon-example', version: '1.0.1', scope: 'disabled' }));

  assert.deepEqual(reconcileManagedSkills(skillsRoot), []);
  for (const providerHome of [customCodex, ...['.trae', '.pi/agent', '.dsh'].map(name => path.join(home, name))]) {
    assert.equal(fs.existsSync(path.join(providerHome, 'skills', 'weacon-example')), false);
  }
  assert.equal(fs.readFileSync(path.join(userSkill, 'SKILL.md'), 'utf8'), '# User skill\n');
  assert.deepEqual(reconcileManagedSkills(skillsRoot), []);
});

test('updates managed content and backs up an unmanaged name collision', (t) => {
  const { home, skillsRoot, source } = fixture(t);
  const collision = path.join(home, '.claude', 'skills', 'weacon-example');
  fs.mkdirSync(collision, { recursive: true });
  fs.writeFileSync(path.join(collision, 'SKILL.md'), '# User skill\n');

  const first = reconcileManagedSkills(skillsRoot);
  assert.equal(first.find((item) => item.provider === 'claude-code')?.status, 'updated');
  const backups = path.join(home, '.weacon', 'backups', 'managed-skills', 'claude-code', 'weacon-example');
  const backup = fs.readdirSync(backups).at(0);
  assert.equal(fs.readFileSync(path.join(backups, backup, 'SKILL.md'), 'utf8'), '# User skill\n');

  fs.writeFileSync(path.join(source, 'manifest.json'), '{"name":"weacon-example","version":"1.1.0"}\n');
  fs.writeFileSync(path.join(source, 'SKILL.md'), '# Updated skill\n');
  const updated = reconcileManagedSkills(skillsRoot);
  assert.ok(updated.every((item) => item.status === 'updated'));
  assert.equal(fs.readFileSync(path.join(collision, 'SKILL.md'), 'utf8'), '# Updated skill\n');
});

test('isolates a provider write failure', (t) => {
  const { home, skillsRoot } = fixture(t);
  const blocked = path.join(home, 'blocked-codex-home');
  fs.writeFileSync(blocked, 'not a directory');
  process.env.CODEX_HOME = blocked;

  const results = reconcileManagedSkills(skillsRoot);
  assert.equal(results.find((item) => item.provider === 'codex')?.status, 'failed');
  assert.equal(results.find((item) => item.provider === 'claude-code')?.status, 'installed');
  assert.equal(results.find((item) => item.provider === 'traex')?.status, 'installed');
});

test('restores an unmanaged skill when installing its replacement fails', (t) => {
  const { home, skillsRoot } = fixture(t);
  const collision = path.join(home, '.claude', 'skills', 'weacon-example');
  fs.mkdirSync(collision, { recursive: true });
  fs.writeFileSync(path.join(collision, 'SKILL.md'), '# User skill\n');

  const originalRename = fs.renameSync;
  fs.renameSync = (source, target) => {
    if (path.basename(source).startsWith('.weacon-example.weacon-') && source.endsWith('.tmp')) {
      const error = new Error('simulated install failure');
      error.code = 'EIO';
      throw error;
    }
    return originalRename(source, target);
  };
  try {
    const results = reconcileManagedSkills(skillsRoot);
    assert.equal(results.find((item) => item.provider === 'claude-code')?.status, 'failed');
  } finally {
    fs.renameSync = originalRename;
  }

  assert.equal(fs.readFileSync(path.join(collision, 'SKILL.md'), 'utf8'), '# User skill\n');
  const backupRoot = path.join(home, '.weacon', 'backups', 'managed-skills', 'claude-code', 'weacon-example');
  assert.deepEqual(fs.readdirSync(backupRoot), []);
});

test('falls back to copy and remove when a user-skill backup crosses filesystems', (t) => {
  const { home, skillsRoot } = fixture(t);
  const collision = path.join(home, '.claude', 'skills', 'weacon-example');
  fs.mkdirSync(collision, { recursive: true });
  fs.writeFileSync(path.join(collision, 'SKILL.md'), '# User skill\n');

  const originalRename = fs.renameSync;
  let simulated = false;
  fs.renameSync = (source, target) => {
    if (!simulated && source === collision && target.includes(`${path.sep}backups${path.sep}`)) {
      simulated = true;
      const error = new Error('simulated cross-device move');
      error.code = 'EXDEV';
      throw error;
    }
    return originalRename(source, target);
  };
  try {
    const results = reconcileManagedSkills(skillsRoot);
    assert.equal(results.find((item) => item.provider === 'claude-code')?.status, 'updated');
  } finally {
    fs.renameSync = originalRename;
  }

  assert.equal(simulated, true);
  assert.equal(fs.readFileSync(path.join(collision, 'SKILL.md'), 'utf8'), '# Managed skill\n');
  const backupRoot = path.join(home, '.weacon', 'backups', 'managed-skills', 'claude-code', 'weacon-example');
  const backup = fs.readdirSync(backupRoot).at(0);
  assert.equal(fs.readFileSync(path.join(backupRoot, backup, 'SKILL.md'), 'utf8'), '# User skill\n');
});

test('removes only Weacon-managed skills replaced by a renamed official skill', (t) => {
  const { home, skillsRoot, source } = fixture(t);
  reconcileManagedSkills(skillsRoot);
  const unmanaged = path.join(home, '.claude', 'skills', 'legacy-user-skill');
  fs.mkdirSync(unmanaged, { recursive: true });
  fs.writeFileSync(path.join(unmanaged, 'SKILL.md'), '# User skill\n');

  fs.writeFileSync(path.join(source, 'manifest.json'), JSON.stringify({
    name: 'lark-example',
    version: '1.0.0',
    replaces: ['weacon-example', 'legacy-user-skill'],
  }));
  const results = reconcileManagedSkills(skillsRoot);

  assert.ok(results.every((item) => item.skill === 'lark-example' && item.status === 'installed'));
  for (const providerHome of ['.claude', '.codex', '.trae']) {
    assert.equal(fs.existsSync(path.join(home, providerHome, 'skills', 'weacon-example')), false);
    assert.equal(fs.existsSync(path.join(home, providerHome, 'skills', 'lark-example')), true);
  }
  assert.equal(fs.readFileSync(path.join(unmanaged, 'SKILL.md'), 'utf8'), '# User skill\n');
});
