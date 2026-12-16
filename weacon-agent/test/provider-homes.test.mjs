import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  activatePrewarmedPiDependencies,
  claudeChatSettingsFile,
  claudeGitTrustRoot,
  claudeHomeForSession,
  codexHomeForSession,
  ensureFeatureProviderSessions,
  initializeTaskClaudeState,
  taskClaudeHome,
  taskCodexHome,
  taskPiHome,
  taskTraexHome,
  traexHomeForSession,
  trustClaudeWorkspace,
} from '../dist/actions/provider-homes.js';
import {
  readClaudeChatSettings,
  writeClaudeChatModel,
} from '../dist/actions/claude-chat-settings.js';
import { materializeTaskAgentRuntime } from '../dist/actions/task-agent-runtime.js';
import {
  codexAppServerForHome,
  shutdownAllCodexAppServers,
} from '../dist/codex-app-server.js';

function isolatedHome(t) {
  const previous = {
    home: process.env.HOME,
    weaconClaude: process.env.WEACON_CLAUDE_CONFIG_DIR,
    claude: process.env.CLAUDE_CONFIG_DIR,
    codex: process.env.CODEX_HOME,
    traex: process.env.TRAE_HOME,
  };
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'weacon-provider-homes-'));
  process.env.HOME = home;
  delete process.env.WEACON_CLAUDE_CONFIG_DIR;
  delete process.env.CLAUDE_CONFIG_DIR;
  delete process.env.CODEX_HOME;
  delete process.env.TRAE_HOME;
  t.after(() => {
    setOrDelete('HOME', previous.home);
    setOrDelete('WEACON_CLAUDE_CONFIG_DIR', previous.weaconClaude);
    setOrDelete('CLAUDE_CONFIG_DIR', previous.claude);
    setOrDelete('CODEX_HOME', previous.codex);
    setOrDelete('TRAE_HOME', previous.traex);
    fs.rmSync(home, { recursive: true, force: true });
  });
  return home;
}

function setOrDelete(name, value) {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

test('new sessions use task-local provider homes with global provider config', (t) => {
  const home = isolatedHome(t);
  fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
  fs.mkdirSync(path.join(home, '.codex'), { recursive: true });
  fs.mkdirSync(path.join(home, '.trae', 'cli'), { recursive: true });
  fs.writeFileSync(path.join(home, '.claude', 'settings.json'), '{}');
  fs.writeFileSync(path.join(home, '.codex', 'auth.json'), '{}');
  fs.writeFileSync(path.join(home, '.codex', 'config.toml'), 'model = "global"\n');
  fs.writeFileSync(path.join(home, '.trae', 'traecli.toml'), 'model = "trae-global"\n');
  fs.writeFileSync(path.join(home, '.trae', 'cli', 'auth.json'), '{}');

  const claudeHome = taskClaudeHome('task-one');
  const codexHome = taskCodexHome('task-one');
  const traexHome = taskTraexHome('task-one');
  assert.equal(claudeHome, path.join(home, '.weacon', 'tasks', 'task-one', 'sessions', 'claude'));
  assert.equal(codexHome, path.join(home, '.weacon', 'tasks', 'task-one', 'sessions', 'codex'));
  assert.equal(traexHome, path.join(home, '.weacon', 'tasks', 'task-one', 'sessions', 'traex'));
  assert.equal(fs.realpathSync(path.join(claudeHome, 'settings.json')), path.join(home, '.claude', 'settings.json'));
  assert.equal(fs.realpathSync(path.join(codexHome, 'auth.json')), path.join(home, '.codex', 'auth.json'));
  assert.equal(fs.realpathSync(path.join(codexHome, 'config.toml')), path.join(home, '.codex', 'config.toml'));
  assert.equal(fs.realpathSync(path.join(traexHome, 'traecli.toml')), path.join(home, '.trae', 'traecli.toml'));
  assert.equal(fs.realpathSync(path.join(traexHome, 'cli', 'auth.json')), path.join(home, '.trae', 'cli', 'auth.json'));
  fs.writeFileSync(path.join(home, '.claude', 'settings.json'), '{"global":true}');
  assert.equal(fs.readFileSync(path.join(claudeHome, 'settings.json'), 'utf8'), '{"global":true}');
  assert.equal(claudeHomeForSession('task-one'), claudeHome);
  assert.equal(codexHomeForSession('task-one'), codexHome);
  assert.equal(traexHomeForSession('task-one'), traexHome);
});

test('task Agent runtime overlays global skills without modifying repository skills', (t) => {
  const home = isolatedHome(t);
  const taskId = 'task-agent-runtime';
  const globalHomes = [path.join(home, '.claude'), path.join(home, '.codex'), path.join(home, '.trae'), path.join(home, '.pi', 'agent')];
  for (const root of globalHomes) {
    fs.mkdirSync(path.join(root, 'skills', 'global-skill'), { recursive: true });
    fs.writeFileSync(path.join(root, 'skills', 'global-skill', 'SKILL.md'), 'global');
  }
  const repositorySkill = path.join(home, '.weacon', 'tasks', taskId, 'worktree', '.agents', 'skills', 'repo-skill', 'SKILL.md');
  fs.mkdirSync(path.dirname(repositorySkill), { recursive: true });
  fs.writeFileSync(repositorySkill, 'repository');

  materializeTaskAgentRuntime(taskId, {
    agentConfigId: 42,
    revision: 'v1',
    skills: [{ path: 'bound-skill/SKILL.md', content: 'bound v1' }],
  });
  for (const providerHome of [taskClaudeHome(taskId), taskCodexHome(taskId), taskTraexHome(taskId), taskPiHome(taskId)]) {
    assert.equal(fs.readFileSync(path.join(providerHome, 'skills', 'global-skill', 'SKILL.md'), 'utf8'), 'global');
    assert.equal(fs.readFileSync(path.join(providerHome, 'skills', 'bound-skill', 'SKILL.md'), 'utf8'), 'bound v1');
  }
  assert.equal(fs.readFileSync(repositorySkill, 'utf8'), 'repository');

  fs.mkdirSync(path.join(home, '.claude', 'skills', 'new-global-skill'), { recursive: true });
  fs.writeFileSync(path.join(home, '.claude', 'skills', 'new-global-skill', 'SKILL.md'), 'new global');
  assert.equal(fs.readFileSync(path.join(taskClaudeHome(taskId), 'skills', 'new-global-skill', 'SKILL.md'), 'utf8'), 'new global');

  materializeTaskAgentRuntime(taskId, {
    agentConfigId: 42,
    revision: 'v2',
    skills: [{ path: 'next-skill/SKILL.md', content: 'bound v2' }],
  });
  const claudeHome = taskClaudeHome(taskId);
  assert.equal(fs.existsSync(path.join(claudeHome, 'skills', 'bound-skill')), false);
  assert.equal(fs.readFileSync(path.join(claudeHome, 'skills', 'next-skill', 'SKILL.md'), 'utf8'), 'bound v2');
  assert.equal(fs.readFileSync(repositorySkill, 'utf8'), 'repository');
});

test('feature chats isolate provider homes under the feature requirement root', (t) => {
  const home = isolatedHome(t);
  const taskId = 'feature-task-one';
  const taskRoot = path.join(home, '.weacon', 'tasks', taskId);
  const chatRoot = path.join(home, '.weacon', 'feature', '42', 'chat');
  fs.mkdirSync(chatRoot, { recursive: true });
  fs.mkdirSync(taskRoot, { recursive: true });
  fs.symlinkSync(chatRoot, path.join(taskRoot, 'worktree'), 'dir');
  fs.mkdirSync(path.join(taskRoot, 'sessions', 'claude'), { recursive: true });
  fs.writeFileSync(path.join(taskRoot, 'sessions', 'claude', 'legacy.jsonl'), 'legacy');

  const target = ensureFeatureProviderSessions(taskId, '42');
  assert.equal(target, path.join(home, '.weacon', 'feature', '42', 'provider-sessions'));
  assert.equal(fs.realpathSync(path.join(taskRoot, 'sessions')), target);
  assert.equal(fs.readFileSync(path.join(target, 'claude', 'legacy.jsonl'), 'utf8'), 'legacy');
  assert.equal(fs.realpathSync(claudeHomeForSession(taskId)), path.join(target, 'claude'));
  assert.equal(fs.existsSync(path.join(taskRoot, 'sessions.pre-feature-migration')), false);
  assert.equal(fs.readdirSync(taskRoot).filter((name) => name.startsWith('sessions')).join(','), 'sessions');

  const ordinary = taskClaudeHome('ordinary-task');
  assert.equal(ordinary, path.join(home, '.weacon', 'tasks', 'ordinary-task', 'sessions', 'claude'));
});

test('new task Claude state copies only global defaults once', (t) => {
  const home = isolatedHome(t);
  fs.writeFileSync(path.join(home, '.claude.json'), JSON.stringify({
    autoConnectIde: true,
    diffTool: 'terminal',
    mcpServers: { shared: { type: 'http', url: 'https://mcp.example.com' } },
    projects: { '/secret': { hasTrustDialogAccepted: true } },
    machineID: 'global-machine',
  }));

  const target = initializeTaskClaudeState('task-seed');
  assert.deepEqual(JSON.parse(fs.readFileSync(target, 'utf8')), {
    autoConnectIde: true,
    diffTool: 'terminal',
    mcpServers: { shared: { type: 'http', url: 'https://mcp.example.com' } },
  });

  fs.writeFileSync(target, '{"taskOwned":true}\n');
  initializeTaskClaudeState('task-seed');
  assert.deepEqual(JSON.parse(fs.readFileSync(target, 'utf8')), { taskOwned: true });
});

test('invalid global Claude state fails instead of persisting an empty snapshot', (t) => {
  const home = isolatedHome(t);
  fs.writeFileSync(path.join(home, '.claude.json'), '{invalid');
  assert.throws(
    () => initializeTaskClaudeState('task-invalid-global'),
    /cannot initialize task Claude state from/,
  );
  assert.equal(
    fs.existsSync(path.join(home, '.weacon', 'tasks', 'task-invalid-global', 'sessions', 'claude', '.claude.json')),
    false,
  );
});

test('missing global Claude state initializes an empty task state', (t) => {
  const home = isolatedHome(t);
  const target = initializeTaskClaudeState('task-missing-global');
  assert.deepEqual(JSON.parse(fs.readFileSync(target, 'utf8')), {});
});

test('provider homes link global config directories', (t) => {
  const home = isolatedHome(t);
  const sharedSkills = path.join(home, '.claude', 'skills');
  fs.mkdirSync(path.join(sharedSkills, 'shared'), { recursive: true });

  const claudeHome = taskClaudeHome('task-skills');
  assert.equal(fs.realpathSync(path.join(claudeHome, 'skills')), sharedSkills);
  assert.equal(fs.realpathSync(path.join(claudeHome, 'skills', 'shared')), path.join(sharedSkills, 'shared'));
});

test('existing task config is backed up before switching to global config', (t) => {
  const home = isolatedHome(t);
  const globalClaude = path.join(home, '.claude');
  const globalCodex = path.join(home, '.codex');
  const claudeHome = path.join(home, '.weacon', 'tasks', 'task-migrate', 'sessions', 'claude');
  const codexHome = path.join(home, '.weacon', 'tasks', 'task-migrate', 'sessions', 'codex');
  fs.mkdirSync(path.join(globalClaude, 'skills'), { recursive: true });
  fs.mkdirSync(globalCodex, { recursive: true });
  fs.writeFileSync(path.join(globalClaude, 'settings.json'), '{"scope":"global"}');
  fs.writeFileSync(path.join(globalCodex, 'hooks.json'), '{"scope":"global"}');
  fs.mkdirSync(path.join(claudeHome, 'skills', 'task-only'), { recursive: true });
  fs.writeFileSync(path.join(claudeHome, 'settings.json'), '{"scope":"task"}');
  fs.writeFileSync(path.join(claudeHome, 'env.json'), '{"TASK_ONLY":"1"}');
  fs.mkdirSync(codexHome, { recursive: true });
  fs.writeFileSync(path.join(codexHome, 'hooks.json'), '{"scope":"task"}');

  taskClaudeHome('task-migrate');
  taskCodexHome('task-migrate');

  assert.equal(fs.realpathSync(path.join(claudeHome, 'settings.json')), path.join(globalClaude, 'settings.json'));
  assert.equal(fs.readFileSync(path.join(claudeHome, 'settings.json.task-backup'), 'utf8'), '{"scope":"task"}');
  assert.ok(fs.statSync(path.join(claudeHome, 'skills.task-backup', 'task-only')).isDirectory());
  assert.equal(fs.readFileSync(path.join(claudeHome, 'env.json.task-backup'), 'utf8'), '{"TASK_ONLY":"1"}');
  assert.equal(fs.realpathSync(path.join(codexHome, 'hooks.json')), path.join(globalCodex, 'hooks.json'));
  assert.equal(fs.readFileSync(path.join(codexHome, 'hooks.json.task-backup'), 'utf8'), '{"scope":"task"}');

  taskClaudeHome('task-migrate');
  taskCodexHome('task-migrate');
  assert.equal(fs.existsSync(path.join(claudeHome, 'settings.json.task-backup.1')), false);
  assert.equal(fs.existsSync(path.join(codexHome, 'hooks.json.task-backup.1')), false);
});

test('existing task Pi dependency store is backed up before sharing the prewarmed global store', (t) => {
  const home = isolatedHome(t);
  const globalNpm = path.join(home, '.pi', 'agent', 'npm');
  const globalGit = path.join(home, '.pi', 'agent', 'git');
  const taskPi = path.join(home, '.weacon', 'tasks', 'task-pi-migrate', 'sessions', 'pi');
  fs.mkdirSync(path.join(globalNpm, 'node_modules', 'global-extension'), { recursive: true });
  fs.mkdirSync(path.join(globalGit, 'example.com', 'global-extension'), { recursive: true });
  fs.mkdirSync(path.join(taskPi, 'npm', 'node_modules', 'task-extension'), { recursive: true });

  activatePrewarmedPiDependencies('task-pi-migrate');

  assert.equal(fs.realpathSync(path.join(taskPi, 'npm')), globalNpm);
  assert.equal(fs.realpathSync(path.join(taskPi, 'git')), globalGit);
  assert.ok(fs.statSync(path.join(taskPi, 'npm.task-backup', 'node_modules', 'task-extension')).isDirectory());

  activatePrewarmedPiDependencies('task-pi-migrate');
  assert.equal(fs.existsSync(path.join(taskPi, 'npm.task-backup.1')), false);
});

test('missing global Pi dependency store never displaces a task-local store', (t) => {
  const home = isolatedHome(t);
  const taskPi = path.join(home, '.weacon', 'tasks', 'task-pi-local', 'sessions', 'pi');
  fs.mkdirSync(path.join(taskPi, 'npm', 'node_modules', 'task-extension'), { recursive: true });

  activatePrewarmedPiDependencies('task-pi-local');
  activatePrewarmedPiDependencies('task-pi-local');

  assert.ok(fs.statSync(path.join(taskPi, 'npm', 'node_modules', 'task-extension')).isDirectory());
  assert.equal(fs.existsSync(path.join(taskPi, 'npm.task-backup')), false);
});

test('Claude chat model settings are isolated by chat under the task-local home', (t) => {
  const home = isolatedHome(t);
  const expected = path.join(home, '.weacon', 'tasks', 'task-model', 'sessions', 'claude', 'chats', 'chat-one.json');
  assert.equal(claudeChatSettingsFile('task-model', 'chat-one'), expected);
  assert.equal(readClaudeChatSettings('task-model', 'chat-one').model, undefined);

  const selected = writeClaudeChatModel('task-model', 'chat-one', 'Sonnet');
  assert.equal(selected.model, 'sonnet');
  assert.equal(readClaudeChatSettings('task-model', 'chat-one').model, 'sonnet');
  assert.equal(JSON.parse(fs.readFileSync(expected, 'utf8')).model, 'sonnet');
  assert.equal(fs.statSync(expected).mode & 0o777, 0o600);

  const reset = writeClaudeChatModel('task-model', 'chat-one', 'default');
  assert.equal(reset.model, undefined);
  assert.equal(readClaudeChatSettings('task-model', 'chat-one').model, undefined);
  assert.throws(() => writeClaudeChatModel('task-model', 'chat-one', 'unknown'), /unsupported Claude model/);
  assert.throws(() => claudeChatSettingsFile('task-model', '../escape'), /invalid chatId/);
});

test('existing global sessions retain their legacy provider homes', (t) => {
  const home = isolatedHome(t);
  const claudeId = '11111111-1111-4111-8111-111111111111';
  const codexId = '22222222-2222-4222-8222-222222222222';
  const traexId = '23232323-2323-4232-8232-232323232323';
  const claudeProject = path.join(home, '.claude', 'projects', '-tmp-project');
  const codexSessions = path.join(home, '.codex', 'sessions', '2026', '07', '20');
  const traexSessions = path.join(home, '.trae', 'cli', 'sessions', '2026', '07', '20');
  fs.mkdirSync(claudeProject, { recursive: true });
  fs.mkdirSync(codexSessions, { recursive: true });
  fs.mkdirSync(traexSessions, { recursive: true });
  fs.writeFileSync(path.join(claudeProject, `${claudeId}.jsonl`), '{}\n');
  fs.writeFileSync(path.join(codexSessions, `rollout-now-${codexId}.jsonl`), '{}\n');
  fs.writeFileSync(path.join(traexSessions, `rollout-now-${traexId}.jsonl`), '{}\n');

  assert.equal(claudeHomeForSession('task-two', claudeId), path.join(home, '.claude'));
  assert.equal(codexHomeForSession('task-two', codexId), path.join(home, '.codex'));
  assert.equal(traexHomeForSession('task-two', traexId), path.join(home, '.trae'));
});

test('task-local sessions take precedence and Codex managers are isolated by home', async (t) => {
  const home = isolatedHome(t);
  const claudeId = '33333333-3333-4333-8333-333333333333';
  const codexId = '44444444-4444-4444-8444-444444444444';
  const claudeHome = taskClaudeHome('task-three');
  const codexHome = taskCodexHome('task-three');
  const claudeProject = path.join(claudeHome, 'projects', '-tmp-project');
  const codexSessions = path.join(codexHome, 'sessions', '2026', '07', '20');
  fs.mkdirSync(claudeProject, { recursive: true });
  fs.mkdirSync(codexSessions, { recursive: true });
  fs.writeFileSync(path.join(claudeProject, `${claudeId}.jsonl`), '{}\n');
  fs.writeFileSync(path.join(codexSessions, `rollout-now-${codexId}.jsonl`), '{}\n');

  assert.equal(claudeHomeForSession('task-three', claudeId), claudeHome);
  assert.equal(codexHomeForSession('task-three', codexId), codexHome);
  assert.equal(codexAppServerForHome(codexHome), codexAppServerForHome(codexHome));
  assert.notEqual(codexAppServerForHome(codexHome), codexAppServerForHome(path.join(home, '.codex')));
  assert.notEqual(codexAppServerForHome(codexHome, 'task-three'), codexAppServerForHome(codexHome, 'task-four'));
  await shutdownAllCodexAppServers();
});

test('trustClaudeWorkspace marks a task-local workspace as trusted', (t) => {
  const home = isolatedHome(t);
  const cwd = path.join(home, '.weacon', 'tasks', 'task-trust', 'worktree', 'sample-app', 'packages', 'devbox');
  const claudeHome = taskClaudeHome('task-trust');
  const target = initializeTaskClaudeState('task-trust'); // .claude.json in the task-local home

  trustClaudeWorkspace(claudeHome, cwd);

  const state = JSON.parse(fs.readFileSync(target, 'utf8'));
  assert.equal(state.projects[cwd].hasTrustDialogAccepted, true);
  assert.equal(fs.statSync(target).mode & 0o777, 0o600);
});

test('trustClaudeWorkspace preserves existing project fields and is idempotent', (t) => {
  const home = isolatedHome(t);
  const cwd = path.join(home, '.weacon', 'tasks', 'task-keep', 'worktree', 'repo');
  const claudeHome = taskClaudeHome('task-keep');
  const target = path.join(claudeHome, '.claude.json');
  fs.writeFileSync(target, JSON.stringify({
    taskOwned: true,
    projects: { [cwd]: { allowedTools: ['Bash'], hasTrustDialogAccepted: false } },
  }));

  trustClaudeWorkspace(claudeHome, cwd);
  const state = JSON.parse(fs.readFileSync(target, 'utf8'));
  assert.equal(state.taskOwned, true);
  assert.deepEqual(state.projects[cwd].allowedTools, ['Bash']);
  assert.equal(state.projects[cwd].hasTrustDialogAccepted, true);

  // Second call is a no-op once already trusted.
  const before = fs.readFileSync(target, 'utf8');
  trustClaudeWorkspace(claudeHome, cwd);
  assert.equal(fs.readFileSync(target, 'utf8'), before);
});

test('trustClaudeWorkspace never writes the shared/global Claude home', (t) => {
  const home = isolatedHome(t);
  const globalHome = path.join(home, '.claude');
  fs.mkdirSync(globalHome, { recursive: true });
  const globalState = path.join(globalHome, '.claude.json');
  // legacyClaudeHome() resolves to ~/.claude; its state file lives at ~/.claude.json.
  const rootState = path.join(home, '.claude.json');
  fs.writeFileSync(rootState, '{}');

  trustClaudeWorkspace(globalHome, path.join(home, 'some', 'workspace'));

  assert.equal(fs.existsSync(globalState), false);
  assert.deepEqual(JSON.parse(fs.readFileSync(rootState, 'utf8')), {});
});

function git(cwd, ...args) {
  execFileSync('git', ['-C', cwd, ...args], { stdio: 'ignore' });
}

test('claudeGitTrustRoot resolves the main repo root from a worktree subdir', (t) => {
  const home = isolatedHome(t);
  // Main repo with a nested package dir.
  const repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'weacon-git-repo-')));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  git(repo, 'init', '-q');
  git(repo, 'config', 'user.email', 'test@example.com');
  git(repo, 'config', 'user.name', 'test');
  git(repo, 'commit', '-q', '--allow-empty', '-m', 'init');
  // Add a linked worktree, then a subdir inside it (mirrors packages/devbox).
  const wt = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'weacon-git-wt-')));
  fs.rmSync(wt, { recursive: true, force: true });
  git(repo, 'worktree', 'add', '-q', wt, 'HEAD');
  const subdir = path.join(wt, 'packages', 'devbox');
  fs.mkdirSync(subdir, { recursive: true });

  // From inside the worktree subdir, the trust root is the MAIN repo, not the worktree.
  assert.equal(claudeGitTrustRoot(subdir), repo);
  // A plain (non-worktree) repo dir resolves to itself.
  assert.equal(claudeGitTrustRoot(repo), repo);
  // Outside any git repo, no extra root.
  assert.equal(claudeGitTrustRoot(home), null);

  execFileSync('git', ['-C', repo, 'worktree', 'remove', '--force', wt], { stdio: 'ignore' });
});

test('trustClaudeWorkspace trusts both the cwd and the git repo root', (t) => {
  const home = isolatedHome(t);
  const repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'weacon-git-repo2-')));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  git(repo, 'init', '-q');
  git(repo, 'config', 'user.email', 'test@example.com');
  git(repo, 'config', 'user.name', 'test');
  git(repo, 'commit', '-q', '--allow-empty', '-m', 'init');
  const cwd = path.join(repo, 'packages', 'devbox');
  fs.mkdirSync(cwd, { recursive: true });

  const claudeHome = taskClaudeHome('task-worktree');
  const target = initializeTaskClaudeState('task-worktree');
  trustClaudeWorkspace(claudeHome, cwd);

  const state = JSON.parse(fs.readFileSync(target, 'utf8'));
  assert.equal(state.projects[cwd].hasTrustDialogAccepted, true, 'cwd trusted');
  assert.equal(state.projects[repo].hasTrustDialogAccepted, true, 'git repo root trusted');
});
