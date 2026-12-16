import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'weacon-worktree-layout-'));
process.env.HOME = home;
const {
  appendTaskWorktreeRepo,
  readTaskWorktreeRepos,
} = await import('../dist/task-worktree-layout.js');

test.after(() => fs.rmSync(home, { recursive: true, force: true }));

test('serializes concurrent manifest appends without losing repositories', async () => {
  const taskId = 'concurrent-appends';
  fs.mkdirSync(path.join(home, '.weacon', 'tasks', taskId, 'worktree'), { recursive: true });

  await Promise.all([
    appendTaskWorktreeRepo(taskId, { name: 'repo-a', targetPath: 'workspace/repos/repo-a' }),
    appendTaskWorktreeRepo(taskId, { name: 'repo-b', targetPath: 'workspace/repos/repo-b' }),
    appendTaskWorktreeRepo(taskId, { name: 'repo-c', targetPath: 'workspace/repos/repo-c' }),
  ]);

  assert.deepEqual(readTaskWorktreeRepos(taskId), [
    { name: 'repo-a', targetPath: 'workspace/repos/repo-a' },
    { name: 'repo-b', targetPath: 'workspace/repos/repo-b' },
    { name: 'repo-c', targetPath: 'workspace/repos/repo-c' },
  ]);
  assert.deepEqual(
    fs.readdirSync(path.join(home, '.weacon', 'tasks', taskId)).filter((name) => name.includes('.tmp')),
    [],
  );
});
