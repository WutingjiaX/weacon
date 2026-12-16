import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const originalHome = process.env.HOME;
const testHome = fs.mkdtempSync(path.join(os.tmpdir(), 'weacon-repo-link-'));
process.env.HOME = testHome;
const { runAction } = await import('../dist/actions/index.js');

test.after(() => {
  process.env.HOME = originalHome;
  fs.rmSync(testHome, { recursive: true, force: true });
});

function createRepository(name) {
  const directory = path.join(testHome, 'work', name);
  fs.mkdirSync(directory, { recursive: true });
  execFileSync('git', ['init', '-b', 'main', directory], { stdio: 'ignore' });
  execFileSync('git', ['-C', directory, 'config', 'user.email', 'weacon@example.com']);
  execFileSync('git', ['-C', directory, 'config', 'user.name', 'Weacon Test']);
  fs.writeFileSync(path.join(directory, 'file.txt'), 'hello\n');
  execFileSync('git', ['-C', directory, 'add', '.']);
  execFileSync('git', ['-C', directory, 'commit', '-m', 'initial'], { stdio: 'ignore' });
  return directory;
}

test('discovers direct child repositories and marks managed entries unavailable', async () => {
  const scanRoot = path.join(testHome, 'scan-root');
  const first = path.join(scanRoot, 'scan-first');
  const second = path.join(scanRoot, 'scan-second');
  const ordinary = path.join(scanRoot, 'ordinary');
  fs.mkdirSync(ordinary, { recursive: true });
  for (const directory of [first, second]) {
    fs.mkdirSync(directory, { recursive: true });
    execFileSync('git', ['init', '-b', 'main', directory], { stdio: 'ignore' });
  }
  const nested = path.join(ordinary, 'nested-repository');
  fs.mkdirSync(nested);
  execFileSync('git', ['init', '-b', 'main', nested], { stdio: 'ignore' });

  const discovered = await runAction({ type: 'repo-scan', payload: { path: '~/scan-root' } });
  assert.equal(discovered.ok, true);
  assert.deepEqual(discovered.result.repositories.map((repo) => repo.name), ['scan-first', 'scan-second']);
  assert.deepEqual(discovered.result.repositories.map((repo) => repo.available), [true, true]);

  assert.equal((await runAction({ type: 'repo-link', payload: { path: first } })).ok, true);
  const rescanned = await runAction({ type: 'repo-scan', payload: { path: scanRoot } });
  const managed = rescanned.result.repositories.find((repo) => repo.name === 'scan-first');
  assert.equal(managed.available, false);
  assert.match(managed.unavailableReason, /已关联/);
  assert.equal((await runAction({ type: 'repo-unlink', payload: { name: 'scan-first' } })).ok, true);
});

test('repository discovery yields the event loop while inspecting Git repositories', async () => {
  const scanRoot = path.join(testHome, 'async-scan-root');
  const repository = path.join(scanRoot, 'async-repository');
  fs.mkdirSync(repository, { recursive: true });
  execFileSync('git', ['init', '-b', 'main', repository], { stdio: 'ignore' });

  let eventLoopAdvanced = false;
  setImmediate(() => { eventLoopAdvanced = true; });
  const result = await runAction({ type: 'repo-scan', payload: { path: scanRoot } });
  assert.equal(result.ok, true);
  assert.equal(eventLoopAdvanced, true);
});

test('rejects relative repository scan paths', async () => {
  const result = await runAction({ type: 'repo-scan', payload: { path: 'relative/repos' } });
  assert.equal(result.ok, false);
  assert.match(result.error, /absolute or start with ~\//);
});

test('links, lists and unlinks without deleting the repository', async () => {
  const directory = createRepository('existing');
  const linked = await runAction({ type: 'repo-link', payload: { path: directory, name: 'linked-repo' } });
  assert.equal(linked.ok, true);

  const listed = await runAction({ type: 'repo-list' });
  const details = listed.result.repoDetails;
  assert.deepEqual(details.map((repo) => repo.name), ['linked-repo']);
  assert.equal(details[0].source, 'linked');
  assert.equal(details[0].status, 'ready');
  assert.equal(details[0].defaultBranch, 'main');

  const deletion = await runAction({ type: 'repo-delete', payload: { name: 'linked-repo' } });
  assert.equal(deletion.ok, false);
  assert.match(deletion.error, /must be unlinked/);

  const unlinked = await runAction({ type: 'repo-unlink', payload: { name: 'linked-repo' } });
  assert.equal(unlinked.ok, true);
  assert.equal(fs.existsSync(directory), true);
});

test('rejects repository subdirectories and duplicate paths', async () => {
  const directory = createRepository('validation');
  fs.mkdirSync(path.join(directory, 'nested'));
  const nested = await runAction({ type: 'repo-link', payload: { path: path.join(directory, 'nested') } });
  assert.equal(nested.ok, false);
  assert.match(nested.error, /Git top-level/);

  assert.equal((await runAction({ type: 'repo-link', payload: { path: directory, name: 'first' } })).ok, true);
  const duplicate = await runAction({ type: 'repo-link', payload: { path: directory, name: 'second' } });
  assert.equal(duplicate.ok, false);
  assert.match(duplicate.error, /already managed/);

  const unsafe = await runAction({ type: 'repo-link', payload: { path: directory, name: '../../escape' } });
  assert.equal(unsafe.ok, false);
  assert.match(unsafe.error, /invalid repo name/);
});

test('rejects two worktrees backed by the same Git common directory', async () => {
  const directory = createRepository('common-dir');
  const worktree = path.join(testHome, 'work', 'common-dir-worktree');
  execFileSync('git', ['-C', directory, 'worktree', 'add', '-b', 'secondary', worktree], { stdio: 'ignore' });

  assert.equal((await runAction({ type: 'repo-link', payload: { path: directory, name: 'common-main' } })).ok, true);
  const duplicate = await runAction({ type: 'repo-link', payload: { path: worktree, name: 'common-secondary' } });
  assert.equal(duplicate.ok, false);
  assert.match(duplicate.error, /already managed/);
});

test('creates a task worktree from a linked repository without origin', async () => {
  const directory = createRepository('local-only');
  assert.equal((await runAction({ type: 'repo-link', payload: { path: directory, name: 'local-only' } })).ok, true);
  const taskId = 'linked-local-task';
  const created = await runAction({
    type: 'task-create',
    payload: { taskId, featureId: 'linked-local-feature', repos: [{ name: 'local-only', branch: 'main' }] },
  });
  assert.equal(created.ok, true);

  const worktree = path.join(testHome, '.weacon', 'tasks', taskId, 'worktree', 'local-only');
  const deadline = Date.now() + 5_000;
  let branch = '';
  while (Date.now() < deadline) {
    if (fs.existsSync(worktree)) {
      try { branch = execFileSync('git', ['-C', worktree, 'branch', '--show-current'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); }
      catch { /* Accepted creation can still be initializing the Git worktree. */ }
      if (branch === 'linked-local-feature') break;
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.equal(fs.existsSync(worktree), true);
  assert.equal(branch, 'linked-local-feature');
});

test('archives a task idempotently while preserving provider sessions and commit metadata', async () => {
  const directory = createRepository('archive-source');
  assert.equal((await runAction({ type: 'repo-link', payload: { path: directory, name: 'archive-source' } })).ok, true);
  const taskId = 'archive-task';
  assert.equal((await runAction({
    type: 'task-create',
    payload: { taskId, repos: [{ name: 'archive-source', branch: 'main' }] },
  })).ok, true);

  const taskRoot = path.join(testHome, '.weacon', 'tasks', taskId);
  const worktree = path.join(taskRoot, 'worktree', 'archive-source');
  const manifest = path.join(taskRoot, 'worktree-repos.json');
  const deadline = Date.now() + 5_000;
  // Git creates the worktree directory before its HEAD is initialized. Wait for
  // the materialized manifest so a busy full suite cannot capture a zero HEAD.
  while (!fs.existsSync(manifest) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 25));
  assert.equal(fs.existsSync(manifest), true);
  assert.equal(fs.existsSync(worktree), true);
  const expectedCommit = execFileSync('git', ['-C', worktree, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  const sessionMarker = path.join(taskRoot, 'sessions', 'claude', 'history.jsonl');
  fs.mkdirSync(path.dirname(sessionMarker), { recursive: true });
  fs.writeFileSync(sessionMarker, '{"message":"kept"}\n');

  const [first, concurrent] = await Promise.all([
    runAction({ type: 'task-archive', payload: { taskId } }),
    runAction({ type: 'task-archive', payload: { taskId } }),
  ]);
  assert.equal(first.ok, true);
  assert.deepEqual(first.result.commits, [{ name: 'archive-source', targetPath: 'archive-source', commit: expectedCommit }]);
  assert.deepEqual(concurrent.result.commits, first.result.commits);
  assert.equal(fs.existsSync(path.join(taskRoot, 'worktree')), false);
  assert.equal(fs.readFileSync(sessionMarker, 'utf8'), '{"message":"kept"}\n');

  const retry = await runAction({ type: 'task-archive', payload: { taskId } });
  assert.equal(retry.ok, true);
  assert.deepEqual(retry.result.commits, first.result.commits);
  assert.equal(retry.result.alreadyRemoved, true);
});

test('creates nested target paths with one shared generated branch name', async () => {
  const parent = createRepository('target-parent');
  const child = createRepository('target-child');
  assert.equal((await runAction({ type: 'repo-link', payload: { path: parent, name: 'target-parent' } })).ok, true);
  assert.equal((await runAction({ type: 'repo-link', payload: { path: child, name: 'target-child' } })).ok, true);

  const taskId = 'nested-target-task';
  const created = await runAction({
    type: 'task-create',
    payload: {
      taskId,
      repos: [
        { name: 'target-child', branch: 'main', targetPath: './target-parent/packages/target-child' },
        { name: 'target-parent', branch: 'main', targetPath: './target-parent' },
      ],
    },
  });
  assert.equal(created.ok, true);
  assert.equal(created.result.branchName, 'weacon/nested-t');

  const worktreeRoot = path.join(testHome, '.weacon', 'tasks', taskId, 'worktree');
  const parentWorktree = path.join(worktreeRoot, 'target-parent');
  const childWorktree = path.join(parentWorktree, 'packages', 'target-child');
  const manifest = path.join(testHome, '.weacon', 'tasks', taskId, 'worktree-repos.json');
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    if (fs.existsSync(manifest)) {
      const repos = JSON.parse(fs.readFileSync(manifest, 'utf8')).repos;
      if (Array.isArray(repos) && repos.length === 2) break;
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.equal(JSON.parse(fs.readFileSync(manifest, 'utf8')).repos.length, 2);
  assert.equal(fs.existsSync(childWorktree), true);
  assert.equal(fs.existsSync(path.join(worktreeRoot, 'target-child')), false);
  assert.equal(execFileSync('git', ['-C', parentWorktree, 'branch', '--show-current'], { encoding: 'utf8' }).trim(), created.result.branchName);
  assert.equal(execFileSync('git', ['-C', childWorktree, 'branch', '--show-current'], { encoding: 'utf8' }).trim(), created.result.branchName);
  const gitSummary = await runAction({
    type: 'task-git',
    payload: { taskId, operation: 'summary', repos: ['target-parent', 'target-child'] },
  });
  assert.equal(gitSummary.ok, true);
  assert.deepEqual(gitSummary.result.repositories.map((repo) => repo.name), ['target-parent', 'target-child']);

  const unsafe = await runAction({
    type: 'task-create',
    payload: { taskId: 'unsafe-target-task', repos: [{ name: 'target-parent', branch: 'main', targetPath: '../escape' }] },
  });
  assert.equal(unsafe.ok, false);
  assert.match(unsafe.error, /invalid targetPath/);
});

test('concurrent task creation and repository addition use the latest origin commit', async () => {
  const remote = path.join(testHome, 'work', 'latest-origin.git');
  const seed = createRepository('latest-origin-seed');
  execFileSync('git', ['init', '--bare', remote], { stdio: 'ignore' });
  execFileSync('git', ['-C', seed, 'remote', 'add', 'origin', remote]);
  execFileSync('git', ['-C', seed, 'push', '-u', 'origin', 'main'], { stdio: 'ignore' });

  const linked = path.join(testHome, 'work', 'latest-origin-linked');
  execFileSync('git', ['clone', '--branch', 'main', remote, linked], { stdio: 'ignore' });
  const staleCommit = execFileSync('git', ['-C', linked, 'rev-parse', 'main'], { encoding: 'utf8' }).trim();

  fs.writeFileSync(path.join(seed, 'remote-only.txt'), 'latest\n');
  execFileSync('git', ['-C', seed, 'add', '.']);
  execFileSync('git', ['-C', seed, 'commit', '-m', 'advance remote'], { stdio: 'ignore' });
  execFileSync('git', ['-C', seed, 'push', 'origin', 'main'], { stdio: 'ignore' });
  const latestCommit = execFileSync('git', ['-C', seed, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  assert.notEqual(staleCommit, latestCommit);

  assert.equal((await runAction({ type: 'repo-link', payload: { path: linked, name: 'latest-origin' } })).ok, true);
  // Hold the first remote ref update open so the old parallel fetches read
  // the same old SHA, then race to replace it after Git releases the lock.
  const hooks = path.join(linked, '.git', 'hooks');
  execFileSync('git', ['-C', linked, 'config', 'core.hooksPath', hooks]);
  execFileSync('git', ['-C', linked, 'config', 'core.filesRefLockTimeout', '3000']);
  fs.writeFileSync(path.join(hooks, 'reference-transaction'), `#!/bin/sh
if [ "$1" = prepared ] && grep -q ' refs/remotes/origin/main$'; then
  sleep 1
fi
`, { mode: 0o755 });

  const tasksRoot = path.join(testHome, '.weacon', 'tasks');
  const addRepoTaskId = 'latest-origin-add-repo';
  fs.mkdirSync(path.join(tasksRoot, addRepoTaskId, 'worktree'), { recursive: true });
  const taskIds = ['latest-origin-first', 'latest-origin-second'];
  const createActions = taskIds.map((taskId) => ({
    type: 'task-create',
    payload: { taskId, featureId: taskId, recoverable: true, repos: [{ name: 'latest-origin', branch: 'main' }] },
    actionId: `create-${taskId}`,
  }));
  const actions = [...createActions, {
    type: 'task-add-repo',
    payload: { taskId: addRepoTaskId, name: 'latest-origin', branch: 'origin/main', branchName: addRepoTaskId },
  }];
  for (const result of await Promise.all(actions.map((action) => runAction(action)))) {
    assert.equal(result.ok, true, result.error);
  }

  const manifests = [...taskIds, addRepoTaskId].map((taskId) => path.join(tasksRoot, taskId, 'worktree-repos.json'));
  const deadline = Date.now() + 10_000;
  while (!manifests.every((manifest) => fs.existsSync(manifest))) {
    for (const { payload, actionId } of createActions) {
      const receipt = JSON.parse(fs.readFileSync(path.join(tasksRoot, payload.taskId, '.weacon-create-receipts', `${actionId}.json`), 'utf8'));
      assert.notEqual(receipt.terminal?.stage, 'failed', receipt.terminal?.payload.error);
    }
    assert.ok(Date.now() < deadline, 'concurrent worktree creation did not finish');
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  for (const taskId of [...taskIds, addRepoTaskId]) {
    const worktree = path.join(tasksRoot, taskId, 'worktree', 'latest-origin');
    assert.equal(execFileSync('git', ['-C', worktree, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(), latestCommit);
    assert.equal(execFileSync('git', ['-C', worktree, 'branch', '--show-current'], { encoding: 'utf8' }).trim(), taskId);
  }
  assert.equal(
    execFileSync('git', ['-C', linked, 'rev-parse', 'main'], { encoding: 'utf8' }).trim(),
    staleCommit,
  );
});
