import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const originalHome = process.env.HOME;
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'weacon-git-test-'));
process.env.HOME = home;
const { taskGit, shutdownGitQueries } = await import('../dist/actions/git.js');

test.after(() => {
  shutdownGitQueries();
  process.env.HOME = originalHome;
  fs.rmSync(home, { recursive: true, force: true });
});

function runGit(repo, ...args) {
  return execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' }).trim();
}

async function waitFor(check, timeoutMs = 2_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const result = await check();
    if (result) return result;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error('condition was not met before timeout');
}

test('task-git reports branch and changes separately from recent commits and diff', async () => {
  const repo = path.join(home, '.weacon', 'tasks', 'task-1', 'worktree', 'demo');
  fs.mkdirSync(repo, { recursive: true });
  runGit(repo, 'init', '-b', 'feature/test');
  runGit(repo, 'config', 'user.name', 'Weacon Test');
  runGit(repo, 'config', 'user.email', 'weacon@example.com');
  for (let index = 1; index <= 4; index += 1) {
    fs.writeFileSync(path.join(repo, 'tracked.txt'), `version ${index}\n`, 'utf8');
    runGit(repo, 'add', 'tracked.txt');
    runGit(repo, 'commit', '-m', `commit ${index}`);
  }
  fs.writeFileSync(path.join(repo, 'tracked.txt'), 'changed\nwith two lines\n', 'utf8');
  fs.writeFileSync(path.join(repo, 'new file.txt'), 'new\nfile\n', 'utf8');

  const summary = await taskGit({ operation: 'summary', taskId: 'task-1', repos: ['demo'] });
  assert.equal(summary.ok, true);
  const result = summary.result;
  assert.equal(result.repositories[0].branch, 'feature/test');
  assert.equal(result.repositories[0].ahead, null);
  assert.equal(result.repositories[0].behind, null);
  assert.equal(result.repositories[0].remoteSynced, null);
  assert.equal('commits' in result.repositories[0], false);
  assert.deepEqual(result.repositories[0].files.map((file) => file.path).sort(), ['new file.txt', 'tracked.txt']);
  assert.equal(result.repositories[0].files.find((file) => file.path === 'new file.txt').additions, 2);

  const commits = await taskGit({ operation: 'commits', taskId: 'task-1', repo: 'demo', limit: 10 });
  assert.equal(commits.ok, true);
  assert.equal(commits.result.commits.length, 4);
  assert.equal(commits.result.commits[0].subject, 'commit 4');

  const status = await taskGit({ operation: 'status', taskId: 'task-1', repos: ['demo'] });
  assert.equal(status.ok, true);
  assert.deepEqual(status.result.repositories[0], {
    name: 'demo',
    files: [
      { path: 'tracked.txt', status: 'M', additions: null, deletions: null },
      { path: 'new file.txt', status: '??', additions: null, deletions: null },
    ],
  });

  const diff = await taskGit({ operation: 'diff', taskId: 'task-1', repo: 'demo', path: 'new file.txt' });
  assert.equal(diff.ok, true);
  assert.match(diff.result.diff, /\+new/);
  assert.doesNotMatch(diff.result.diff, new RegExp(home.replaceAll(/[.*+?^${}()|[\]\\]/g, '\\$&')));
});

test('task-git rejects paths outside the task worktree', async () => {
  const result = await taskGit({ operation: 'diff', taskId: 'task-1', repo: 'demo', path: '../secret' });
  assert.equal(result.ok, false);
  assert.match(result.error, /escapes repo/);
});

test('task-git returns an empty result when a task has no repositories', async () => {
  for (const operation of ['summary', 'status', 'remote-status']) {
    const result = await taskGit({ operation, taskId: 'empty-task', repos: [] });
    assert.deepEqual(result, { ok: true, type: 'task-git', result: { repositories: [] } });
  }
});

test('task-git isolates stale worktrees and retries the recorded path after it is restored', async () => {
  const taskId = 'stale-layout';
  const task = path.join(home, '.weacon', 'tasks', taskId);
  const worktree = path.join(task, 'worktree');
  const manifest = path.join(task, 'worktree-repos.json');
  const present = path.join(worktree, 'nested', 'sample-app');
  const outside = path.join(home, 'outside-git');
  for (const directory of [present, outside]) {
    fs.mkdirSync(directory, { recursive: true });
    runGit(directory, 'init', '-b', 'main');
  }
  fs.writeFileSync(path.join(present, 'changed.txt'), 'working copy\n');
  fs.mkdirSync(path.join(present, 'plain'));
  fs.symlinkSync(outside, path.join(worktree, 'outside'), 'dir');
  // An unrelated checkout with the same top-level name must never be selected.
  fs.mkdirSync(path.join(worktree, 'weacon'));
  runGit(path.join(worktree, 'weacon'), 'init', '-b', 'wrong');
  const manifestContents = JSON.stringify({
    version: 1,
    repos: [
      { name: 'weacon', targetPath: 'nested/weacon' },
      { name: 'sample-app', targetPath: 'nested/sample-app' },
      { name: 'plain', targetPath: 'nested/sample-app/plain' },
      { name: 'outside', targetPath: 'outside' },
      { name: 'invalid', targetPath: 'nested/../weacon' },
    ],
  });
  fs.writeFileSync(manifest, manifestContents);

  const names = ['weacon', 'sample-app', 'plain', 'outside', 'invalid'];
  for (const operation of ['summary', 'status', 'remote-status']) {
    const result = await taskGit({ operation, taskId, repos: names, refreshRemote: false });
    assert.equal(result.ok, true);
    assert.deepEqual(result.result.repositories.map((repo) => repo.name), ['sample-app']);
    assert.deepEqual(result.result.repositoryErrors, [
      { name: 'weacon', error: '仓库目录不存在' },
      { name: 'plain', error: '仓库路径不是 Git 工作目录' },
      { name: 'outside', error: '仓库目录超出任务工作区' },
      { name: 'invalid', error: '仓库登记路径无效' },
    ]);
    if (operation !== 'remote-status') {
      assert.equal(result.result.repositories[0].files[0].path, 'changed.txt');
    }
  }

  const commits = await taskGit({ operation: 'commits', taskId, repo: 'weacon' });
  assert.equal(commits.ok, false);
  assert.equal(commits.error, 'task-git: 仓库目录不存在');
  const diff = await taskGit({ operation: 'diff', taskId, repo: 'outside', path: 'changed.txt' });
  assert.equal(diff.ok, false);
  assert.equal(diff.error, 'task-git: 仓库目录超出任务工作区');

  const restored = path.join(worktree, 'nested', 'weacon');
  fs.mkdirSync(restored);
  runGit(restored, 'init', '-b', 'restored');
  const result = await taskGit({ taskId, repos: ['weacon', 'sample-app'], refreshRemote: false });
  assert.equal(result.ok, true);
  assert.deepEqual(result.result.repositories.map((repo) => repo.branch), ['restored', 'main']);
  assert.equal(result.result.repositoryErrors, undefined);
  assert.equal(fs.readFileSync(manifest, 'utf8'), manifestContents);
});

test('task-git keeps explicit and malformed manifests authoritative', async () => {
  const taskId = 'explicit-layout';
  const task = path.join(home, '.weacon', 'tasks', taskId);
  const directory = path.join(task, 'worktree', 'demo');
  const manifest = path.join(task, 'worktree-repos.json');
  fs.mkdirSync(directory, { recursive: true });
  runGit(directory, 'init', '-b', 'main');

  fs.writeFileSync(manifest, JSON.stringify({ version: 1, repos: [] }));
  const empty = await taskGit({ taskId, repos: ['demo'] });
  assert.equal(empty.ok, true);
  assert.deepEqual(empty.result, {
    repositories: [],
    repositoryErrors: [{ name: 'demo', error: '仓库未登记在本机任务清单' }],
  });

  fs.writeFileSync(manifest, '{');
  const malformed = await taskGit({ taskId, repos: ['demo'] });
  assert.equal(malformed.ok, false);
  assert.equal(malformed.error, 'task-git: 无法读取任务仓库清单');
});

test('task-git bounds very large status output instead of failing maxBuffer', async () => {
  const repo = path.join(home, '.weacon', 'tasks', 'large-task', 'worktree', 'demo');
  fs.mkdirSync(repo, { recursive: true });
  runGit(repo, 'init', '-b', 'main');
  runGit(repo, 'config', 'user.name', 'Weacon Test');
  runGit(repo, 'config', 'user.email', 'weacon@example.com');
  fs.writeFileSync(path.join(repo, 'tracked.txt'), 'base\n', 'utf8');
  runGit(repo, 'add', 'tracked.txt');
  runGit(repo, 'commit', '-m', 'base');
  const longSegment = 'x'.repeat(180);
  for (let index = 0; index < 6_000; index += 1) {
    fs.writeFileSync(path.join(repo, `${String(index).padStart(4, '0')}-${longSegment}`), '', 'utf8');
  }

  const result = await taskGit({ operation: 'status', taskId: 'large-task', repos: ['demo'] });
  assert.equal(result.ok, true);
  assert.equal(result.result.repositories[0].truncated, true);
  assert.ok(result.result.repositories[0].files.length > 0);
  assert.ok(result.result.repositories[0].files.length < 6_000);
});

test('task-git reports commits ahead of and behind the upstream branch', async () => {
  const remote = path.join(home, 'remote.git');
  const repo = path.join(home, '.weacon', 'tasks', 'task-2', 'worktree', 'demo');
  const other = path.join(home, 'other');
  fs.mkdirSync(repo, { recursive: true });
  execFileSync('git', ['init', '--bare', remote], { encoding: 'utf8' });
  runGit(repo, 'init', '-b', 'main');
  runGit(repo, 'config', 'user.name', 'Weacon Test');
  runGit(repo, 'config', 'user.email', 'weacon@example.com');
  fs.writeFileSync(path.join(repo, 'tracked.txt'), 'base\n', 'utf8');
  runGit(repo, 'add', 'tracked.txt');
  runGit(repo, 'commit', '-m', 'base');
  runGit(repo, 'remote', 'add', 'origin', remote);
  runGit(repo, 'push', '-u', 'origin', 'main');

  fs.writeFileSync(path.join(repo, 'local.txt'), 'local\n', 'utf8');
  runGit(repo, 'add', 'local.txt');
  runGit(repo, 'commit', '-m', 'local');

  execFileSync('git', ['clone', '--branch', 'main', remote, other], { encoding: 'utf8' });
  runGit(other, 'config', 'user.name', 'Weacon Test');
  runGit(other, 'config', 'user.email', 'weacon@example.com');
  fs.writeFileSync(path.join(other, 'remote.txt'), 'remote\n', 'utf8');
  runGit(other, 'add', 'remote.txt');
  runGit(other, 'commit', '-m', 'remote');
  runGit(other, 'push');

  const localSummary = await taskGit({ operation: 'summary', taskId: 'task-2', repos: ['demo'] });
  assert.equal(localSummary.ok, true);
  assert.equal(localSummary.result.repositories[0].ahead, 1);
  assert.equal(localSummary.result.repositories[0].behind, 0);
  assert.equal(localSummary.result.repositories[0].remoteSynced, null);
  assert.equal(localSummary.result.repositories[0].remoteSyncing, true);

  const syncedSummary = await waitFor(async () => {
    const status = await taskGit({ operation: 'remote-status', taskId: 'task-2', repos: ['demo'] });
    if (status.result.repositories[0].remoteSyncing) return null;
    const result = await taskGit({ operation: 'summary', taskId: 'task-2', repos: ['demo'], refreshRemote: false });
    const repository = result.result.repositories[0];
    return repository.remoteSyncing === false && repository.remoteSynced === true && repository.behind === 1 ? result : null;
  });
  assert.equal(syncedSummary.result.repositories[0].ahead, 1);

  fs.renameSync(remote, `${remote}.offline`);
  const syncingSummary = await taskGit({ operation: 'summary', taskId: 'task-2', repos: ['demo'] });
  assert.equal(syncingSummary.result.repositories[0].remoteSyncing, true);
  const staleSummary = await waitFor(async () => {
    const status = await taskGit({ operation: 'remote-status', taskId: 'task-2', repos: ['demo'] });
    if (status.result.repositories[0].remoteSyncing) return null;
    const result = await taskGit({ operation: 'summary', taskId: 'task-2', repos: ['demo'], refreshRemote: false });
    const repository = result.result.repositories[0];
    return repository.remoteSyncing === false && repository.remoteSynced === false ? result : null;
  });
  assert.equal(staleSummary.ok, true);
  assert.equal(staleSummary.result.repositories[0].ahead, 1);
  assert.equal(staleSummary.result.repositories[0].behind, 1);
  assert.equal(staleSummary.result.repositories[0].remoteSynced, false);
});

test('task-git retains an action-level error when the shared command queue is full', async () => {
  const taskId = 'busy-task';
  const worktree = path.join(home, '.weacon', 'tasks', taskId, 'worktree');
  const names = Array.from({ length: 67 }, (_, i) => `repo-${i}`);
  for (const name of names) {
    const directory = path.join(worktree, name);
    fs.mkdirSync(directory, { recursive: true });
    runGit(directory, 'init', '-b', 'main');
  }

  const result = await taskGit({ operation: 'status', taskId, repos: names });
  assert.deepEqual(result, { ok: false, type: 'task-git', error: 'task-git: command queue busy; retry later' });
});
