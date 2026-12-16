import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { runAction } from '../dist/actions/index.js';

function fixture(t) {
  const previous = process.env.HOME;
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'weacon-task-archive-'));
  process.env.HOME = home;
  const taskId = 'archive-task';
  const task = path.join(home, '.weacon', 'tasks', taskId);
  const worktree = path.join(task, 'worktree');
  fs.mkdirSync(path.join(worktree, 'draft_folder'), { recursive: true });
  fs.writeFileSync(path.join(worktree, 'draft_folder', 'draft.xml'), 'draft');
  const session = path.join(task, 'sessions', 'history.jsonl');
  fs.mkdirSync(path.dirname(session), { recursive: true });
  fs.writeFileSync(session, 'history');
  t.after(() => {
    if (previous === undefined) delete process.env.HOME; else process.env.HOME = previous;
    fs.rmSync(home, { recursive: true, force: true });
  });
  return { home, task, worktree, taskId, session };
}
function git(directory, ...args) {
  return execFileSync('git', ['-C', directory, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}
async function repository(f, name, targetPath = name) {
  const source = path.join(f.home, 'source', name);
  fs.mkdirSync(source, { recursive: true });
  git(source, 'init', '-q');
  git(source, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '--allow-empty', '-qm', 'initial');
  assert.equal((await runAction({ type: 'repo-link', payload: { name, path: source } })).ok, true);
  const directory = path.join(f.worktree, targetPath);
  git(source, 'worktree', 'add', '-b', 'task-branch', directory);
  return { source, directory, name, targetPath, commit: git(directory, 'rev-parse', 'HEAD') };
}
function manifest(f, repos) {
  fs.writeFileSync(path.join(f.task, 'worktree-repos.json'), JSON.stringify({ version: 1, repos }));
}
function archive(f, extra = {}) {
  return runAction({ type: 'task-archive', payload: { taskId: f.taskId, ...extra } });
}
function preserved(f) {
  assert.equal(fs.readFileSync(path.join(f.worktree, 'draft_folder', 'draft.xml'), 'utf8'), 'draft');
  assert.equal(fs.existsSync(path.join(f.task, 'archive-worktree-commits.json')), false);
  assert.equal(fs.existsSync(path.join(f.home, '.weacon', 'user-reference-tombstones', f.taskId, 'task.archiving.json')), false);
}

test('legacy repo-less tasks archive ordinary files with explicit [], preserving sessions and empty snapshot retries', async (t) => {
  const f = fixture(t);
  const first = await archive(f, { expectedRepos: [] });
  assert.equal(first.ok, true, first.error);
  assert.deepEqual(first.result.commits, []);
  assert.equal(fs.existsSync(f.worktree), false);
  assert.equal(fs.readFileSync(f.session, 'utf8'), 'history');
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(f.task, 'archive-worktree-commits.json'), 'utf8')).commits, []);
  const restart = await import(`../dist/actions/task-archive.js?empty=${Date.now()}`);
  const retry = await restart.taskArchive({ taskId: f.taskId, expectedRepos: [] });
  assert.equal(retry.ok, true, retry.error);
  assert.equal(retry.result.alreadyRemoved, true);
  assert.deepEqual(retry.result.commits, []);
});

test('old callers can archive explicit empty manifests; missing manifests remain conservative', async (t) => {
  const f = fixture(t);
  const unknown = await archive(f);
  assert.equal(unknown.ok, false);
  preserved(f);
  manifest(f, []);
  assert.equal((await archive(f)).ok, true);
});

for (const withManifest of [false, true]) {
  test(`mixed repositories and ordinary directories archive using ${withManifest ? 'local' : 'platform'} manifest`, async (t) => {
    const f = fixture(t);
    const repo = await repository(f, '.hidden', 'packages/nested/repo');
    const expected = [{ name: repo.name, targetPath: repo.targetPath }];
    if (withManifest) manifest(f, expected);
    const result = await archive(f, { expectedRepos: [{ name: repo.name, targetPath: './packages/nested/repo/' }] });
    assert.equal(result.ok, true, result.error);
    assert.deepEqual(result.result.commits, [{ ...expected[0], commit: repo.commit }]);
    assert.equal(fs.existsSync(f.worktree), false);
    assert.doesNotMatch(git(repo.source, 'worktree', 'list', '--porcelain'), /packages\/nested\/repo/);
  });
}

test('nested registered worktrees are removed before their parent', async (t) => {
  const f = fixture(t);
  const parent = await repository(f, 'parent');
  const child = await repository(f, 'child', 'parent/packages/child');
  const expected = [parent, child].map(({ name, targetPath }) => ({ name, targetPath }));
  const result = await archive(f, { expectedRepos: expected });
  assert.equal(result.ok, true, result.error);
  assert.deepEqual(result.result.commits.map((item) => item.name), ['parent', 'child']);
  assert.equal(fs.existsSync(f.worktree), false);
});

for (const failure of ['missing', 'broken', 'no-head', 'wrong-managed-repo', 'parent-git', 'outside-symlink']) {
  test(`registered ${failure} fails preflight before deleting ordinary files`, async (t) => {
    const f = fixture(t);
    const repo = await repository(f, 'repo');
    let targetPath = 'repo';
    if (failure === 'missing') fs.rmSync(repo.directory, { recursive: true });
    if (failure === 'broken') fs.renameSync(path.join(repo.directory, '.git'), path.join(repo.directory, '.git-disabled'));
    if (failure === 'no-head') git(repo.directory, 'checkout', '--orphan', 'unborn');
    if (failure === 'wrong-managed-repo') {
      await repository(f, 'other');
      fs.renameSync(repo.directory, path.join(f.worktree, 'moved'));
      git(repo.source, 'worktree', 'repair', path.join(f.worktree, 'moved'));
      fs.renameSync(path.join(f.worktree, 'other'), repo.directory);
      // The Git link remains readable, but belongs to the other managed repo.
    }
    if (failure === 'parent-git') {
      targetPath = 'repo/ordinary';
      fs.mkdirSync(path.join(f.worktree, targetPath));
    }
    if (failure === 'outside-symlink') {
      fs.symlinkSync(repo.source, path.join(f.worktree, 'external'));
      targetPath = 'external';
    }
    const result = await archive(f, { expectedRepos: [{ name: 'repo', targetPath }] });
    assert.equal(result.ok, false, JSON.stringify(result));
    preserved(f);
  });
}

for (const entries of [null, {}, [null], [{ name: '../bad', targetPath: 'repo' }],
  [{ name: 'repo', targetPath: '../outside' }], [{ name: 'repo', targetPath: '/outside' }],
  [{ name: 'repo', targetPath: 'repo' }, { name: 'repo', targetPath: 'other' }],
  [{ name: 'repo', targetPath: 'repo' }, { name: 'other', targetPath: './repo' }]]) {
  test(`invalid expected repositories are rejected: ${JSON.stringify(entries)}`, async (t) => {
    const f = fixture(t);
    assert.equal((await archive(f, { expectedRepos: entries })).ok, false);
    preserved(f);
  });
}

for (const contents of ['{invalid', JSON.stringify({ version: 1, repos: [null] }),
  JSON.stringify({ version: 1, repos: [{ name: 'repo', targetPath: 'repo' }] })]) {
  test(`corrupt or conflicting local manifest is never overridden: ${contents}`, async (t) => {
    const f = fixture(t);
    fs.writeFileSync(path.join(f.task, 'worktree-repos.json'), contents);
    const result = await archive(f, { expectedRepos: [] });
    assert.equal(result.ok, false);
    preserved(f);
    assert.equal(fs.readFileSync(path.join(f.task, 'worktree-repos.json'), 'utf8'), contents);
  });
}

test('partial deletion retries use the persisted snapshot after restart, including absent manifest and removed paths', async (t) => {
  const f = fixture(t);
  const first = await repository(f, 'first');
  const second = await repository(f, 'second');
  const expected = [first, second].map(({ name, targetPath }) => ({ name, targetPath }));
  git(second.source, 'worktree', 'lock', second.directory);
  const failed = await archive(f, { expectedRepos: expected });
  assert.equal(failed.ok, false);
  assert.equal(fs.existsSync(first.directory), false);
  assert.equal(fs.existsSync(second.directory), true);
  const snapshotPath = path.join(f.task, 'archive-worktree-commits.json');
  const snapshot = fs.readFileSync(snapshotPath, 'utf8');
  // A changed caller cannot use the partial archive to discard a repository.
  assert.equal((await archive(f, { expectedRepos: [] })).ok, false);
  assert.equal(fs.existsSync(second.directory), true);
  assert.equal(fs.readFileSync(snapshotPath, 'utf8'), snapshot);
  git(second.source, 'worktree', 'unlock', second.directory);
  const restarted = await import(`../dist/actions/task-archive.js?partial=${Date.now()}`);
  const result = await restarted.taskArchive({ taskId: f.taskId, expectedRepos: expected });
  assert.equal(result.ok, true, result.error);
  assert.deepEqual(result.result.commits, [first, second].map(({ name, targetPath, commit }) => ({ name, targetPath, commit })));
  assert.equal(fs.existsSync(f.worktree), false);
  assert.equal(fs.readFileSync(snapshotPath, 'utf8'), snapshot);
});

test('a missing workspace without a snapshot cannot be declared archived', async (t) => {
  const f = fixture(t);
  fs.rmSync(f.worktree, { recursive: true });
  const result = await archive(f, { expectedRepos: [] });
  assert.equal(result.ok, false);
  assert.match(result.error, /missing before/);
});

test('concurrent requests with different expectations cannot share a successful archive result', async (t) => {
  const f = fixture(t);
  const repo = await repository(f, 'repo');
  const first = archive(f, { expectedRepos: [{ name: repo.name, targetPath: repo.targetPath }] });
  const conflicting = await archive(f, { expectedRepos: [] });
  assert.equal(conflicting.ok, false);
  assert.match(conflicting.error, /concurrent.*conflict/);
  const result = await first;
  assert.equal(result.ok, true, result.error);
});

test('corrupt snapshots fail without deleting workspace files', async (t) => {
  const f = fixture(t);
  fs.writeFileSync(path.join(f.task, 'archive-worktree-commits.json'), JSON.stringify({ version: 1, commits: [null] }));
  assert.equal((await archive(f, { expectedRepos: [] })).ok, false);
  preserved(f);
});
