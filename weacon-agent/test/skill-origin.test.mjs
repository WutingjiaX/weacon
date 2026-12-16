import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { resolveSkillOrigin, simplifyComposerSkills } from '../dist/actions/skill-origin.js';
import { discoverClaudeCommands, mergeClaudeComposerCommands } from '../dist/actions/tasks.js';
import { simplifyTraexSkills } from '../dist/actions/traex-skills.js';
import { simplifyPiSkills } from '../dist/actions/pi-options.js';

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'weacon-skill-origin-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const providerHome = path.join(root, 'global');
  const cwd = path.join(root, 'repo', 'src');
  fs.mkdirSync(cwd, { recursive: true });
  const skill = (directory, name, description = name) => {
    fs.mkdirSync(directory, { recursive: true });
    const file = path.join(directory, 'SKILL.md');
    fs.writeFileSync(file, `---\nname: ${name}\ndescription: ${description}\n---\n`);
    return file;
  };
  return { root, providerHome, cwd, skill };
}

test('native scopes are normalized conservatively without guessing from skill names', () => {
  for (const [scope, expected] of [['repo', 'project'], ['project', 'project'], ['user', 'user'], ['system', 'system'], ['admin', 'system'], ['temporary', 'unknown'], [undefined, 'unknown']]) {
    assert.deepEqual(resolveSkillOrigin({ scope }), { scope: expected });
  }
});

test('official markers survive Task home/global symlinks; same-named personal skills stay personal', (t) => {
  const { root, providerHome, skill } = fixture(t);
  const file = skill(path.join(providerHome, 'skills', 'notify'), 'notify');
  const taskHome = path.join(root, 'task', 'sessions', 'codex');
  fs.mkdirSync(taskHome, { recursive: true });
  fs.symlinkSync(path.join(providerHome, 'skills'), path.join(taskHome, 'skills'));
  const linked = path.join(taskHome, 'skills', 'notify', 'SKILL.md');
  assert.deepEqual(resolveSkillOrigin({ file: linked, providerHome: taskHome }), { scope: 'user' });
  fs.writeFileSync(path.join(path.dirname(file), '.weacon-managed.json'), JSON.stringify({
    managedBy: 'weacon-agent', name: 'notify', version: '1.0.0', contentHash: 'sha256:test',
  }));
  assert.deepEqual(resolveSkillOrigin({ file: linked, scope: 'user', providerHome: taskHome }), { scope: 'system', official: true });
  fs.writeFileSync(path.join(path.dirname(file), '.weacon-managed.json'), '{malformed');
  assert.deepEqual(resolveSkillOrigin({ file: linked, scope: 'user' }), { scope: 'user' });
});

test('Codex and TraeX preserve interface/enabled fields, attach origin and keep absolute paths private', (t) => {
  const { providerHome, cwd, skill } = fixture(t);
  const file = skill(path.join(providerHome, 'plugins', 'cache', 'market', 'demo', '1.0', 'skills', 'search'), 'search');
  for (const simplify of [simplifyComposerSkills, simplifyTraexSkills]) {
    const skills = simplify({ data: [{ skills: [{ name: 'search', path: file, scope: 'user', enabled: false, interface: { displayName: '搜索', shortDescription: '查资料' } }] }] }, { providerHome, cwd });
    assert.deepEqual(skills, [{ name: 'search', label: '搜索', description: '查资料', scope: 'user', enabled: false,
      origin: { scope: 'user', plugin: true, pluginName: 'demo' } }]);
    assert.ok(!JSON.stringify(skills).includes(file));
  }
});

test('path fallback recognizes ancestor project roots but leaves unrelated paths unknown', (t) => {
  const { root, cwd, skill } = fixture(t);
  const file = skill(path.join(root, 'repo', '.agents', 'skills', 'build'), 'build');
  assert.deepEqual(resolveSkillOrigin({ cwd, file }), { scope: 'project' });
  assert.deepEqual(resolveSkillOrigin({ cwd, file: path.join(root, 'other', 'SKILL.md') }), { scope: 'unknown' });
});

test('Claude project metadata wins over a same-named global skill and includes linked global skills', (t) => {
  const { root, cwd, providerHome, skill } = fixture(t);
  skill(path.join(providerHome, 'skills', 'build'), 'build', 'global');
  skill(path.join(root, 'repo', '.claude', 'skills', 'build'), 'build', 'project');
  const external = path.join(root, 'external');
  skill(external, 'linked');
  fs.symlinkSync(external, path.join(providerHome, 'skills', 'linked'));
  const commands = mergeClaudeComposerCommands(discoverClaudeCommands(cwd, providerHome), {
    slashCommands: ['build', 'linked', 'unresolved'], skills: ['build', 'linked', 'unresolved'], plugins: [],
  });
  assert.equal(commands.find((item) => item.name === 'build').description, 'project');
  assert.deepEqual(commands.find((item) => item.name === 'build').origin, { scope: 'project' });
  assert.deepEqual(commands.find((item) => item.name === 'linked').origin, { scope: 'user' });
  assert.equal(commands.find((item) => item.name === 'unresolved').origin, undefined);
});

test('Claude qualified plugin skills retain plugin origin without relabeling project namesakes', (t) => {
  const { cwd, providerHome, skill } = fixture(t);
  skill(path.join(cwd, '.claude', 'skills', 'build'), 'build');
  skill(path.join(providerHome, 'plugins', 'cache', 'market', 'demo', '1.0', 'skills', 'build'), 'build');
  const commands = mergeClaudeComposerCommands(discoverClaudeCommands(cwd, providerHome), {
    slashCommands: ['build', 'demo:build'], skills: ['build', 'demo:build'], plugins: ['demo'],
  });
  assert.deepEqual(commands.find((item) => item.name === 'build').origin, { scope: 'project' });
  assert.deepEqual(commands.find((item) => item.name === 'demo:build').origin, { scope: 'user', plugin: true, pluginName: 'demo' });
});

test('Claude project paths linked to the shared global skill directory remain personal', (t) => {
  const { cwd, providerHome, skill } = fixture(t);
  skill(path.join(providerHome, 'skills', 'shared'), 'shared');
  fs.mkdirSync(path.join(cwd, '.claude'), { recursive: true });
  fs.symlinkSync(path.join(providerHome, 'skills'), path.join(cwd, '.claude', 'skills'));
  const commands = mergeClaudeComposerCommands(discoverClaudeCommands(cwd, providerHome), {
    slashCommands: ['shared'], skills: ['shared'], plugins: [],
  });
  assert.deepEqual(commands.find((item) => item.name === 'shared').origin, { scope: 'user' });
});

test('Pi reads sourceInfo path for official Skills, scope for project Skills and ignores prompt templates', (t) => {
  const { cwd, providerHome, skill } = fixture(t);
  const file = skill(path.join(providerHome, 'skills', 'notify'), 'notify');
  fs.writeFileSync(path.join(path.dirname(file), '.weacon-managed.json'), JSON.stringify({
    managedBy: 'weacon-agent', name: 'notify', version: '1', contentHash: 'hash',
  }));
  const result = simplifyPiSkills([
    { source: 'skill', name: 'skill:notify', sourceInfo: { scope: 'user', path: file } },
    { source: 'skill', name: 'skill:build', sourceInfo: { scope: 'project' } },
    { source: 'skill', name: 'skill:old', location: 'user' },
    { source: 'prompt', name: 'template' },
  ], cwd, providerHome);
  assert.deepEqual(result.map((item) => item.origin), [{ scope: 'system', official: true }, { scope: 'project' }, { scope: 'user' }]);
  assert.ok(!JSON.stringify(result).includes(file));
});
