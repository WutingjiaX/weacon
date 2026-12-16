import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { runAction } from '../dist/actions/index.js';
import { chatSessionTransfer } from '../dist/actions/chat-session-transfer.js';
import {
  beginTaskUserReferenceArchive,
  endTaskUserReferenceArchive,
  markTaskUserReferenceArchiveDestructive,
  userReferenceTransfer,
} from '../dist/actions/user-session-references.js';
import { readTaskWorktreeRepos } from '../dist/task-worktree-layout.js';

const taskId = 'archive-reference-task';
const chatId = 'archive-reference-chat';
const referenceId = 'archive-reference-old';
const request = { operation: 'user-reference-init', taskId, chatId, referenceId };
function fixture(t) {
  const previous = process.env.HOME;
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'weacon-reference-archive-'));
  process.env.HOME = home;
  const task = path.join(home, '.weacon', 'tasks', taskId);
  const worktree = path.join(task, 'worktree');
  fs.mkdirSync(worktree, { recursive: true });
  t.after(() => {
    if (previous === undefined) delete process.env.HOME; else process.env.HOME = previous;
    fs.rmSync(home, { recursive: true, force: true });
  });
  return { home, task, worktree };
}
function git(directory, ...args) {
  return execFileSync('git', ['-C', directory, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}
async function repository(home, worktree, name = 'repo') {
  const source = path.join(home, 'source', name);
  fs.mkdirSync(source, { recursive: true });
  git(source, 'init', '-q');
  fs.writeFileSync(path.join(source, 'file.txt'), 'content');
  git(source, 'add', 'file.txt');
  git(source, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'initial');
  assert.equal((await runAction({ type: 'repo-link', payload: { name, path: source } })).ok, true);
  const directory = path.join(worktree, name);
  git(source, 'worktree', 'add', '-b', 'task-branch', directory);
  return directory;
}

test('failed Git preflight restores new references, permanently cancels old ones and can archive after repair', async (t) => {
  const { home, task, worktree } = fixture(t);
  const repo = await repository(home, worktree);
  fs.writeFileSync(path.join(task, 'worktree-repos.json'), JSON.stringify({ version: 1, repos: [{ name: 'repo', targetPath: 'repo' }] }));
  assert.equal((await userReferenceTransfer(request)).ok, true);
  fs.renameSync(path.join(repo, '.git'), path.join(repo, '.git-disabled'));
  const failed = await runAction({ type: 'task-archive', payload: { taskId } });
  assert.equal(failed.ok, false);
  assert.equal(fs.existsSync(worktree), true);
  assert.equal(fs.existsSync(path.join(task, 'archive-worktree-commits.json')), false);
  fs.renameSync(path.join(repo, '.git-disabled'), path.join(repo, '.git'));
  const restarted = await import(`../dist/actions/user-session-references.js?repair=${Date.now()}`);
  restarted.cleanupUserSessionReferences();
  assert.equal((await restarted.userReferenceTransfer(request)).ok, false);
  assert.equal((await restarted.userReferenceTransfer({ ...request, referenceId: 'archive-reference-new' })).ok, true);
  const archived = await runAction({ type: 'task-archive', payload: { taskId } });
  assert.equal(archived.ok, true, archived.error);
  assert.equal(fs.existsSync(worktree), false);
});

test('queued old init cannot cross archive recovery, including after Agent restart', async (t) => {
  const { home, worktree } = fixture(t);
  const pending = userReferenceTransfer(request);
  // init has registered its identity but has not started its queued body.
  beginTaskUserReferenceArchive(taskId);
  endTaskUserReferenceArchive(taskId, false);
  assert.equal((await pending).ok, false);
  assert.equal((await userReferenceTransfer(request)).ok, false);
  const restarted = await import(`../dist/actions/user-session-references.js?queued=${Date.now()}`);
  restarted.cleanupUserSessionReferences();
  assert.equal((await restarted.userReferenceTransfer(request)).ok, false);
  assert.equal((await restarted.userReferenceTransfer({ ...request, referenceId: 'archive-reference-new' })).ok, true);
  assert.equal(fs.existsSync(path.join(worktree, '.weacon-context', 'user-sessions', chatId, `${referenceId}.staging`)), false);
  assert.equal(fs.existsSync(path.join(home, '.weacon', 'user-reference-tombstones', taskId, 'task.deleted')), false);
});

test('startup recovers interrupted preflight, but destructive or partial archives stay fenced', async (t) => {
  const { task, worktree } = fixture(t);
  assert.equal((await userReferenceTransfer(request)).ok, true);
  beginTaskUserReferenceArchive(taskId);
  fs.writeFileSync(path.join(task, 'archive-worktree-commits.json'), '{"stale":true}');
  const restarted = await import(`../dist/actions/user-session-references.js?crash=${Date.now()}`);
  restarted.cleanupUserSessionReferences();
  assert.equal((await restarted.userReferenceTransfer(request)).ok, false);
  assert.equal(fs.existsSync(path.join(task, 'archive-worktree-commits.json')), false);
  assert.equal((await restarted.userReferenceTransfer({ ...request, referenceId: 'archive-reference-new' })).ok, true);
  endTaskUserReferenceArchive(taskId, false);
  beginTaskUserReferenceArchive(taskId);
  markTaskUserReferenceArchiveDestructive(taskId);
  fs.mkdirSync(path.join(worktree, 'surviving-repo'));
  endTaskUserReferenceArchive(taskId, false);
  restarted.cleanupUserSessionReferences();
  assert.equal((await restarted.userReferenceTransfer({ ...request, referenceId: 'archive-reference-after-partial' })).ok, false);
});

test('in-flight copy stays cancelled after preflight recovery while new references work', async (t) => {
  const { worktree } = fixture(t);
  const contents = 'source history\n';
  const transferId = 'archive-transfer-id';
  const sourceChatId = 'archive-source-chat';
  const metadata = { provider: 'codex', byteSize: Buffer.byteLength(contents), sha256: crypto.createHash('sha256').update(contents).digest('hex') };
  for (const payload of [
    { operation: 'upload-init', ...metadata },
    { operation: 'upload-chunk', offset: 0, dataBase64: Buffer.from(contents).toString('base64') },
    { operation: 'upload-complete' },
  ]) assert.equal((await chatSessionTransfer({ ...payload, chatId: transferId })).ok, true);
  assert.equal((await userReferenceTransfer(request)).ok, true);
  const originalCopy = fs.promises.copyFile;
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let started;
  const copying = new Promise((resolve) => { started = resolve; });
  t.mock.method(fs.promises, 'copyFile', async (...args) => {
    await originalCopy(...args);
    started();
    await gate;
  });
  const pending = userReferenceTransfer({ ...request, operation: 'user-reference-materialize', transferId, sourceChatId, metadata });
  await copying;
  beginTaskUserReferenceArchive(taskId);
  endTaskUserReferenceArchive(taskId, false);
  release();
  assert.equal((await pending).ok, false);
  assert.equal((await userReferenceTransfer(request)).ok, false);
  assert.equal((await userReferenceTransfer({ ...request, referenceId: 'archive-reference-new' })).ok, true);
  assert.equal(fs.existsSync(path.join(worktree, '.weacon-context', 'user-sessions', chatId, `${referenceId}.staging`)), false);
});

test('preflight recovery leaves another Task sharing feature worktree untouched', async (t) => {
  const { home, worktree } = fixture(t);
  const shared = path.join(home, '.weacon', 'feature', '42', 'chat');
  fs.mkdirSync(shared, { recursive: true });
  fs.rmSync(worktree, { recursive: true });
  fs.symlinkSync(shared, worktree);
  const otherTask = 'archive-other-task', otherChat = 'archive-other-chat';
  const otherWorktree = path.join(home, '.weacon', 'tasks', otherTask, 'worktree');
  fs.mkdirSync(path.dirname(otherWorktree), { recursive: true });
  fs.symlinkSync(shared, otherWorktree);
  assert.equal((await userReferenceTransfer(request)).ok, true);
  const other = { ...request, taskId: otherTask, chatId: otherChat };
  assert.equal((await userReferenceTransfer(other)).ok, true);
  beginTaskUserReferenceArchive(taskId);
  endTaskUserReferenceArchive(taskId, false);
  assert.equal((await userReferenceTransfer(request)).ok, false);
  assert.equal((await userReferenceTransfer({ ...other, operation: 'user-reference-status' })).result.status, 'preparing');
  assert.equal(fs.existsSync(path.join(shared, '.weacon-context', 'user-sessions', otherChat, `${referenceId}.staging`)), true);
});

test('legacy tasks exclude managed context and archive while preserving hidden Git repos in discovery', async (t) => {
  const { home, worktree } = fixture(t);
  await repository(home, worktree, '.hidden-repo');
  assert.equal((await userReferenceTransfer(request)).ok, true);
  assert.deepEqual(readTaskWorktreeRepos(taskId), [{ name: '.hidden-repo', targetPath: '.hidden-repo' }]);
  const archived = await runAction({ type: 'task-archive', payload: { taskId } });
  assert.equal(archived.ok, true, archived.error);
  assert.deepEqual(archived.result.commits.map((repo) => repo.name), ['.hidden-repo']);
  assert.equal(fs.existsSync(worktree), false);
});

test('a real hidden Git repo named .weacon-context remains discoverable', (t) => {
  const { worktree } = fixture(t);
  const directory = path.join(worktree, '.weacon-context');
  fs.mkdirSync(path.join(directory, 'user-sessions'), { recursive: true });
  git(directory, 'init', '-q');
  assert.deepEqual(readTaskWorktreeRepos(taskId), [{ name: '.weacon-context', targetPath: '.weacon-context' }]);
});
