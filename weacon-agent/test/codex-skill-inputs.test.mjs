import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { isCodexPlatformCommand, resolveSkillInputs } from '../dist/actions/codex-skill-inputs.js';
import { isCodexPlatformCommand as platformCommand } from '../../platform/app/lib/composerSubmitIntent.mjs';

const name = 'xdev-fullstack:fullstack-prepare';
const skill = { name, path: '/skills/fullstack-prepare/SKILL.md' };
const server = (skills) => ({ request: async () => ({ data: [{ skills }] }) });

test('automatic namespaced skill resolves at dispatch with no browser mentions', async () => {
  assert.deepEqual(await resolveSkillInputs(server([skill]), '.', [], `/${name} args`), [{ type: 'skill', ...skill }]);
});

test('removed, disabled, malformed and partial matches all fall back to prompt', async () => {
  for (const skills of [[], [{ ...skill, enabled: false }], [{ name }], [{ ...skill, name: `${name}-extra` }]]) {
    assert.deepEqual(await resolveSkillInputs(server(skills), '.', [], `/${name}`), []);
  }
});

test('failed optional discovery does not block a slash prompt and uses a short timeout', async () => {
  const app = { request: async (method, params, timeout) => {
    assert.equal(method, 'skills/list');
    assert.deepEqual(params, { cwds: ['/cwd'] });
    assert.equal(timeout, 2_000);
    throw new Error('unavailable');
  } };
  assert.deepEqual(await resolveSkillInputs(app, '/cwd', [], `/${name}`), []);
});

test('explicit skill references retain validation and are not duplicated', async () => {
  const mentions = [{ kind: 'skill', name }];
  assert.deepEqual(await resolveSkillInputs(server([skill, skill]), '.', mentions, `/${name}`), [{ type: 'skill', ...skill }]);
  await assert.rejects(resolveSkillInputs(server([]), '.', mentions, `/${name}`), /not found or disabled/);
  await assert.rejects(resolveSkillInputs({ request: async () => { throw new Error('unavailable'); } }, '.', mentions), /unavailable/);
});

test('ordinary prompts and platform commands do not trigger optional skill discovery', async () => {
  const app = { request: assert.fail };
  for (const text of ['hello', '/goal build', '/compact', '/model', '/']) {
    assert.deepEqual(await resolveSkillInputs(app, '.', [], text), []);
  }
});

test('Agent and Platform command boundaries match the Codex command registry', () => {
  const registry = fs.readFileSync(new URL('../../platform/app/tasks-composer-options.ts', import.meta.url), 'utf8').split('] as const')[0];
  const names = [...registry.matchAll(/name: '([^']+)'/g)].map((match) => match[1]);
  for (const command of names) {
    for (const text of [`/${command}`, `  /${command} args`]) {
      assert.equal(isCodexPlatformCommand(text), true);
      assert.equal(platformCommand(text), true);
    }
  }
  for (const text of [`/${name}`, '/unknown', '/compact-extra', '/model:skill', 'text /compact']) {
    assert.equal(isCodexPlatformCommand(text), false);
    assert.equal(platformCommand(text), false);
  }
});

test('normal turns and steering both resolve slash skills at the Agent boundary', () => {
  const source = fs.readFileSync(new URL('../src/actions/tasks.ts', import.meta.url), 'utf8');
  assert.equal(source.match(/resolveSkillInputs\(appServer, cwd, mentions, text\)/g)?.length, 2);
  assert.match(source, /modern && isCodexPlatformCommand\(text\)/);
});
