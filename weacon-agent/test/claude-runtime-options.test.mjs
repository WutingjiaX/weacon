import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  cachedClaudeRuntimeOptions,
  discoverClaudeCommands,
  mergeClaudeComposerCommands,
  parseClaudeRuntimeOptions,
} from '../dist/actions/tasks.js';

test('parses Claude runtime skills, slash commands, and plugins from init JSONL', () => {
  const stdout = [
    'diagnostic text',
    JSON.stringify({
      type: 'system',
      subtype: 'init',
      slash_commands: ['review', 'plugin:deploy', '../invalid'],
      skills: ['plugin:deploy', 'project-skill', 'invalid name'],
      plugins: ['example-plugin'],
    }),
    JSON.stringify({ type: 'result', subtype: 'success' }),
  ].join('\n');

  assert.deepEqual(parseClaudeRuntimeOptions(stdout), {
    slashCommands: ['review', 'plugin:deploy'],
    skills: ['plugin:deploy', 'project-skill'],
    plugins: ['example-plugin'],
  });
});

test('returns null when Claude emits no init event', () => {
  assert.equal(parseClaudeRuntimeOptions('not json\n{"type":"result"}\n'), null);
});

test('coalesces concurrent Claude runtime probes for the same workspace', async (t) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'weacon-claude-runtime-inflight-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  let calls = 0;
  let finish;
  const result = { slashCommands: ['review'], skills: [], plugins: [] };
  const loader = () => {
    calls += 1;
    return new Promise((resolve) => {
      finish = resolve;
    });
  };

  const first = cachedClaudeRuntimeOptions(cwd, path.join(cwd, 'provider'), loader);
  const second = cachedClaudeRuntimeOptions(cwd, path.join(cwd, 'provider'), loader);
  assert.equal(calls, 1);
  finish(result);
  assert.deepEqual(await Promise.all([first, second]), [result, result]);
});

test('caches completed Claude runtime probes across composer requests', async (t) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'weacon-claude-runtime-cache-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  let calls = 0;
  const result = { slashCommands: ['review'], skills: [], plugins: [] };
  const loader = async () => {
    calls += 1;
    return result;
  };

  assert.deepEqual(await cachedClaudeRuntimeOptions(cwd, path.join(cwd, 'provider'), loader), result);
  assert.deepEqual(await cachedClaudeRuntimeOptions(cwd, path.join(cwd, 'provider'), loader), result);
  assert.equal(calls, 1);
});

test('evicts expired Claude runtime probes instead of retaining stale cache entries', async (t) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'weacon-claude-runtime-expiry-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  let calls = 0;
  const loader = async () => {
    calls += 1;
    return { slashCommands: [`review-${calls}`], skills: [], plugins: [] };
  };

  const first = await cachedClaudeRuntimeOptions(cwd, path.join(cwd, 'provider'), loader, 0);
  const second = await cachedClaudeRuntimeOptions(cwd, path.join(cwd, 'provider'), loader, 0);
  assert.notDeepEqual(second, first);
  assert.equal(calls, 2);
});

test('successful runtime discovery is authoritative and filesystem entries only add metadata', () => {
  const discovered = [
    { name: 'loaded-skill', description: 'Loaded description', kind: 'agent', source: 'skill', dispatch: 'claude' },
    { name: 'disabled-skill', description: 'Must not appear', kind: 'agent', source: 'skill', dispatch: 'claude' },
  ];
  const commands = mergeClaudeComposerCommands(discovered, {
    slashCommands: ['loaded-skill', 'plugin:deploy'],
    skills: ['loaded-skill', 'plugin:deploy'],
    plugins: ['example-plugin'],
  });

  assert.deepEqual(commands, [
    { name: 'loaded-skill', description: 'Loaded description', kind: 'agent', source: 'skill', dispatch: 'claude' },
    { name: 'plan', description: '切换计划模式', kind: 'agent', source: 'builtin', dispatch: 'claude' },
    { name: 'plugin:deploy', description: 'Claude Skill', kind: 'agent', source: 'skill', dispatch: 'claude' },
  ]);
});

test('/compact is hidden from the composer menu (runtime and fallback paths)', () => {
  // Runtime path: CLI's init.slash_commands routinely includes 'compact', but Weacon
  // drives compaction from the context-indicator button so the composer menu should
  // not surface it.
  const withRuntime = mergeClaudeComposerCommands([], {
    slashCommands: ['compact', 'review'],
    skills: [],
    plugins: [],
  });
  assert.equal(withRuntime.some((command) => command.name === 'compact'), false);

  // Fallback path: same guarantee when runtime discovery is missing.
  const fallback = mergeClaudeComposerCommands([
    { name: 'compact', description: 'stale fs entry', kind: 'agent', source: 'skill', dispatch: 'claude' },
  ]);
  assert.equal(fallback.some((command) => command.name === 'compact'), false);
});

test('missing runtime discovery falls back to built-ins and filesystem entries', () => {
  const commands = mergeClaudeComposerCommands([
    { name: 'project-skill', description: 'Project skill', kind: 'agent', source: 'skill', dispatch: 'claude' },
  ]);

  assert.equal(commands.some((command) => command.name === 'model'), true);
  assert.equal(commands.some((command) => command.name === 'plan'), true);
  assert.equal(commands.some((command) => command.name === 'project-skill'), true);
});

test('discovers plugin skills from the Claude plugin cache', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'weacon-claude-plugin-skills-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const cwd = path.join(root, 'repo');
  const providerHome = path.join(root, '.claude');
  const skillDir = path.join(providerHome, 'plugins', 'cache', 'market', 'xdev-fe', '1.2.3', 'skills', 'start-work');
  fs.mkdirSync(cwd, { recursive: true });
  fs.mkdirSync(skillDir, { recursive: true });
  fs.writeFileSync(path.join(skillDir, 'SKILL.md'), '---\nname: start-work\ndescription: Start an xdev workflow\n---\n');

  assert.deepEqual(discoverClaudeCommands(cwd, providerHome), [{
    name: 'start-work',
    description: 'Start an xdev workflow',
    kind: 'agent',
    source: 'plugin',
    dispatch: 'claude',
    origin: { scope: 'user', plugin: true, pluginName: 'xdev-fe' },
  }]);
});

test('keeps installed plugin skills even when Claude omits them from runtime skills', () => {
  const commands = mergeClaudeComposerCommands([
    { name: 'e2e', description: 'Run E2E', kind: 'agent', source: 'plugin', dispatch: 'claude' },
  ], {
    slashCommands: ['review'],
    skills: [],
    plugins: [],
  });

  assert.equal(commands.some((command) => command.name === 'e2e' && command.source === 'plugin'), true);
});

test('Claude turn maps every platform permission mode to its native CLI flag', () => {
  const source = fs.readFileSync(
    path.resolve(import.meta.dirname, '..', 'src', 'actions', 'tasks.ts'),
    'utf8',
  );
  assert.match(source, /permissionMode === 'fullAccess'.*--dangerously-skip-permissions/s);
  for (const mode of ['acceptEdits', 'auto', 'manual', 'plan']) {
    assert.match(source, new RegExp(`\\['acceptEdits', 'auto', 'manual', 'plan'\\]\\.includes\\(permissionMode\\)`));
    assert.match(source, /args\.push\('--permission-mode', permissionMode\)/);
    assert.ok(mode);
  }
});
