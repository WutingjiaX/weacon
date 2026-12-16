import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { execFileSync } from 'node:child_process';

const originalHome = process.env.HOME;
const testHome = fs.mkdtempSync(path.join(os.tmpdir(), 'weacon-task-create-dispatch-'));
process.env.HOME = testHome;
const { runAction } = await import('../dist/actions/index.js');
const { resolveTaskCwd } = await import('../dist/actions/tasks.js');
const { flushActionLogs } = await import('../dist/logger.js');

test.after(async () => {
  assert.equal(await flushActionLogs(), true);
  process.env.HOME = originalHome;
  fs.rmSync(testHome, { recursive: true, force: true });
});

test('task-create scaffolds a task without creating worktrees when repositories are omitted', async () => {
  const taskId = 'repo-less-task';
  fs.writeFileSync(path.join(testHome, '.claude.json'), JSON.stringify({
    autoConnectIde: true,
    projects: { '/not-copied': {} },
  }));
  const result = await runAction({
    type: 'task-create',
    payload: { taskId, repos: [] },
  });

  assert.equal(result.ok, true);
  assert.equal(result.result.started, true);

  const taskRoot = path.join(testHome, '.weacon', 'tasks', taskId);
  // The root is created before asynchronous Provider setup finishes. Wait for
  // the completed repository manifest before asserting the scaffold contents.
  const deadline = Date.now() + 5_000;
  while (!fs.existsSync(path.join(taskRoot, 'worktree-repos.json'))) {
    assert.ok(Date.now() < deadline, 'task scaffold did not finish');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.equal(fs.existsSync(path.join(taskRoot, 'worktree')), true);
  assert.equal(fs.existsSync(path.join(taskRoot, 'sessions')), true);
  assert.equal(fs.existsSync(path.join(taskRoot, 'docs')), true);
  assert.deepEqual(
    JSON.parse(fs.readFileSync(path.join(taskRoot, 'sessions', 'claude', '.claude.json'), 'utf8')),
    { autoConnectIde: true },
  );
  assert.deepEqual(fs.readdirSync(path.join(taskRoot, 'worktree')), []);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(taskRoot, 'worktree-repos.json'), 'utf8')), { version: 1, repos: [] });
  assert.equal(resolveTaskCwd('task-chat-send', taskId, '', '.'), path.join(taskRoot, 'worktree'));
  assert.equal(resolveTaskCwd('task-chat-send-codex', taskId, '', '.'), path.join(taskRoot, 'worktree'));
  fs.mkdirSync(path.join(taskRoot, 'worktree', 'draft_folder'));
  fs.writeFileSync(path.join(taskRoot, 'worktree', 'draft_folder', 'draft.xml'), 'draft');
  const archived = await runAction({ type: 'task-archive', payload: { taskId } });
  assert.equal(archived.ok, true, archived.error);
  assert.deepEqual(archived.result.commits, []);
  assert.equal(fs.existsSync(path.join(taskRoot, 'worktree')), false);
});

test('task-create acknowledges many repositories before running Git inspection', async () => {
  const reposRoot = path.join(testHome, '.weacon', 'repos');
  fs.mkdirSync(reposRoot, { recursive: true });
  const repos = Array.from({ length: 26 }, (_, index) => {
    const name = `repo-${index}`;
    // Deliberately invalid Git directories: inspection must happen after ACK
    // and report failure asynchronously instead of blocking this request.
    fs.mkdirSync(path.join(reposRoot, name));
    return { name, branch: 'main' };
  });

  const startedAt = performance.now();
  const result = await runAction({
    type: 'task-create',
    payload: { taskId: 'many-repo-fast-ack', repos },
  });
  const durationMs = performance.now() - startedAt;

  assert.equal(result.ok, true);
  assert.equal(result.result.started, true);
  assert.ok(durationMs < 500, `task-create acknowledgement took ${durationMs.toFixed(1)}ms`);
  // Let the deliberately failing background inspection finish before HOME is
  // restored by the file-level cleanup hook.
  await new Promise((resolve) => setImmediate(resolve));
});

test('task-create maps a feature workspace to ~/.weacon/feature/<id>/chat', async () => {
  const taskId = 'feature-workspace-task';
  const result = await runAction({
    type: 'task-create',
    payload: { taskId, featureId: '249', workspaceKind: 'feature', repos: [] },
  });
  assert.equal(result.ok, true);
  const worktree = path.join(testHome, '.weacon', 'tasks', taskId, 'worktree');
  for (let attempt = 0; attempt < 20 && !fs.existsSync(worktree); attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.equal(fs.realpathSync(worktree), path.join(testHome, '.weacon', 'feature', '249', 'chat'));
  assert.equal(
    fs.realpathSync(path.join(testHome, '.weacon', 'tasks', taskId, 'sessions')),
    path.join(testHome, '.weacon', 'feature', '249', 'provider-sessions'),
  );
  assert.equal(resolveTaskCwd('task-chat-send', taskId, '', '.'), path.join(testHome, '.weacon', 'feature', '249', 'chat'));
});

test('task-create retry preserves recorded worktrees and creates missing repositories', async () => {
  const reposRoot = path.join(testHome, '.weacon', 'repos');
  const createRepo = (name) => {
    const directory = path.join(reposRoot, name);
    fs.mkdirSync(directory, { recursive: true });
    execFileSync('git', ['init', '-b', 'main'], { cwd: directory, stdio: 'ignore' });
    fs.writeFileSync(path.join(directory, 'tracked.txt'), `${name}\n`);
    execFileSync('git', ['add', '.'], { cwd: directory });
    execFileSync('git', ['-c', 'user.name=Weacon Test', '-c', 'user.email=weacon@example.com', 'commit', '-m', 'initial'], { cwd: directory, stdio: 'ignore' });
  };
  createRepo('retry-one');
  createRepo('retry-two');

  const taskId = 'retry-partial-task';
  const first = await runAction({
    type: 'task-create',
    payload: { taskId, repos: [{ name: 'retry-one', branch: 'main' }] },
  });
  assert.equal(first.ok, true);
  const manifest = path.join(testHome, '.weacon', 'tasks', taskId, 'worktree-repos.json');
  for (let attempt = 0; attempt < 100 && !fs.existsSync(manifest); attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.equal(fs.existsSync(manifest), true);
  const scriptsDirectory = path.join(testHome, '.weacon', 'tasks', taskId, 'scripts');
  const firstSnapshot = path.join(scriptsDirectory, 'snapshot.json');
  for (let attempt = 0; attempt < 100 && !fs.existsSync(firstSnapshot); attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  fs.rmSync(scriptsDirectory, { recursive: true, force: true });
  let retry;
  for (let attempt = 0; attempt < 100; attempt += 1) {
    retry = await runAction({
      type: 'task-create',
      payload: {
        taskId,
        retry: true,
        repos: [
          { name: 'retry-one', branch: 'main' },
          { name: 'retry-two', branch: 'main' },
        ],
        managedConfigs: [{
          repoName: 'retry-two',
          scriptConfig: { version: 1, scripts: [] },
          automationConfig: { version: 1, automations: [] },
          files: [],
        }],
      },
    });
    if (retry.ok) break;
    assert.match(retry.error, /task creation already running/);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.equal(retry.ok, true, JSON.stringify(retry));
  const secondWorktree = path.join(testHome, '.weacon', 'tasks', taskId, 'worktree', 'retry-two');
  let materializedNames = [];
  for (let attempt = 0; attempt < 100; attempt += 1) {
    materializedNames = JSON.parse(fs.readFileSync(manifest, 'utf8')).repos.map((repo) => repo.name);
    if (materializedNames.includes('retry-two')) break;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.equal(fs.existsSync(secondWorktree), true);
  assert.deepEqual(materializedNames, ['retry-one', 'retry-two']);
  const snapshot = path.join(testHome, '.weacon', 'tasks', taskId, 'scripts', 'snapshot.json');
  for (let attempt = 0; attempt < 100 && !fs.existsSync(snapshot); attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.deepEqual(JSON.parse(fs.readFileSync(snapshot, 'utf8')).repos, ['retry-two']);
});
