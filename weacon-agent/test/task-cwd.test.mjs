import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'weacon-task-cwd-'));
process.env.HOME = home;
const { resolveTaskCwd } = await import('../dist/actions/tasks.js');
const { resolvePiCwd } = await import('../dist/actions/pi-chat.js');
const { resolveTraexCwd } = await import('../dist/actions/traex-chat.js');

function createWorktree(taskId, repos) {
  const worktree = path.join(home, '.weacon', 'tasks', taskId, 'worktree');
  for (const repo of repos) fs.mkdirSync(path.join(worktree, repo, 'src'), { recursive: true });
  return worktree;
}

test('tasks without repos use the empty shared worktree as cwd', () => {
  const worktree = createWorktree('no-repo', []);
  fs.mkdirSync(worktree, { recursive: true });
  assert.equal(resolveTaskCwd('task-chat-send', 'no-repo', '', '.'), worktree);
  assert.equal(resolveTaskCwd('task-chat-send-codex', 'no-repo', '', '.'), worktree);
  assert.equal(resolvePiCwd('no-repo', '', '.'), worktree);
  assert.equal(resolveTraexCwd('no-repo', '', '.'), worktree);
});

test('single-repo tasks keep dot rooted at the shared worktree', () => {
  const worktree = createWorktree('single', ['repo']);
  assert.equal(resolveTaskCwd('task-chat-send', 'single', '', '.'), worktree);
  assert.equal(resolveTaskCwd('task-chat-send', 'single', '', 'repo/src'), path.join(worktree, 'repo', 'src'));
});

test('multi-repo tasks default to the shared worktree and can select each repo', () => {
  const worktree = createWorktree('multi', ['repo1', 'repo2']);
  assert.equal(resolveTaskCwd('task-chat-send-codex', 'multi', '', '.'), worktree);
  assert.equal(resolveTaskCwd('task-chat-send-codex', 'multi', '', 'repo1'), path.join(worktree, 'repo1'));
  assert.equal(resolveTaskCwd('task-chat-send-codex', 'multi', '', 'repo2/src'), path.join(worktree, 'repo2', 'src'));
});

test('nested target paths resolve by repo name without compatibility symlinks', () => {
  const taskId = 'nested';
  const worktree = path.join(home, '.weacon', 'tasks', taskId, 'worktree');
  const parent = path.join(worktree, 'creation_workspace');
  const child = path.join(parent, 'repos', 'aigc_dag');
  fs.mkdirSync(path.join(child, 'src'), { recursive: true });
  fs.writeFileSync(
    path.join(home, '.weacon', 'tasks', taskId, 'worktree-repos.json'),
    JSON.stringify({
      version: 1,
      repos: [
        { name: 'creation_workspace', targetPath: 'creation_workspace' },
        { name: 'aigc_dag', targetPath: 'creation_workspace/repos/aigc_dag' },
      ],
    }),
  );

  assert.equal(fs.existsSync(path.join(worktree, 'aigc_dag')), false);
  assert.equal(resolveTaskCwd('task-chat-send', taskId, 'creation_workspace', '.'), parent);
  assert.equal(resolveTaskCwd('task-chat-send', taskId, 'aigc_dag', '.'), child);
  assert.equal(resolveTaskCwd('task-chat-send', taskId, 'creation_workspace', 'creation_workspace'), parent);
  assert.equal(resolveTaskCwd('task-chat-send', taskId, 'aigc_dag', 'creation_workspace/repos/aigc_dag/src'), path.join(child, 'src'));
});
