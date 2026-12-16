import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import ts from 'typescript';
import { compile } from './polling-fixture.mjs';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tasksView = fs.readFileSync(path.join(root, 'app/tasks-view.tsx'), 'utf8');
const taskRoute = fs.readFileSync(path.join(root, 'app/api/tasks/[taskId]/route.ts'), 'utf8');
const batchRoute = fs.readFileSync(path.join(root, 'app/api/tasks/archive/route.ts'), 'utf8');
const archiveRegistry = fs.readFileSync(path.join(root, 'module/task-archive/registry.ts'), 'utf8');
const archiveRuntime = fs.readFileSync(path.join(root, 'module/task-archive/runtime.ts'), 'utf8');
const instrumentation = fs.readFileSync(path.join(root, 'instrumentation.ts'), 'utf8');
const archiveMigration = fs.readFileSync(path.join(root, 'module/rds/migrations/035_task_archive_jobs.sql'), 'utf8');

test('archived task loading cannot clear the active task result', async () => {
  const ast = ts.createSourceFile('tasks-view.tsx', tasksView, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  let callback;
  function visit(node) {
    if (ts.isCallExpression(node) && node.expression.getText(ast) === 'useKeyedPollingRefresh'
      && node.arguments[0].getText(ast).includes('archivedAgentIds')) callback = node.arguments[1].getText(ast);
    ts.forEachChild(node, visit);
  }
  visit(ast); assert.ok(callback);
  let archived = { a: [{ task_id: 'cached' }] };
  const original = archived;
  const { readArchive } = compile(`exports.readArchive = ${callback};`, {}, {
    fetch: async (url) => {
      assert.equal(new URL(url, 'http://localhost').searchParams.get('archived'), 'true');
      throw new Error('offline');
    },
    withBase: (url) => url, newestFirst: (rows) => rows,
    setArchivedTasksByAgent: (update) => { archived = update(archived); },
    setTasksByAgent: () => { assert.fail('archive requests must not alter active tasks'); },
  });
  await readArchive(JSON.stringify(['a']), new AbortController().signal);
  assert.equal(archived, original, 'a failure preserves the cached archive');
});

test('the schema preserves task archival state and snapshots without changing existing tasks', () => {
  const migration = (file) => fs.readFileSync(path.join(root, 'module/rds/migrations', file), 'utf8');
  assert.match(migration('008_task_archiving.sql'), /ADD COLUMN .archived_at. datetime\(3\) DEFAULT NULL/i);
  assert.match(migration('023_task_archive_commits.sql'), /ADD COLUMN .archived_worktree_commits. json DEFAULT NULL/i);
  assert.match(archiveMigration, /ADD COLUMN .archive_job_id. .*DEFAULT NULL/);
});

test('single and batch task archival are accepted asynchronously and cannot restore', () => {
  assert.match(taskRoute, /enqueueTaskArchiveJob/);
  assert.match(taskRoute, /status: 202/);
  assert.match(taskRoute, /不支持恢复/);
  assert.match(batchRoute, /taskIds\.length > 100/);
  assert.match(batchRoute, /enqueueTaskArchiveJob/);
  assert.match(batchRoute, /status: 202/);
  assert.match(batchRoute, /不支持恢复/);
  assert.doesNotMatch(batchRoute, /dispatchAction|getAgent|byAgent/);
});

test('archive jobs durably snapshot commits, release worktrees, and notify the owner', () => {
  assert.match(archiveMigration, /CREATE TABLE `weacon_task_archive_jobs`/);
  assert.match(archiveMigration, /archive_job_id/);
  assert.match(archiveRegistry, /FOR UPDATE/);
  assert.match(archiveRegistry, /SET archive_job_id = \?/);
  assert.match(archiveRegistry, /WHERE owner_sso_id = \? AND archive_job_id = \?/);
  assert.match(archiveRegistry, /INSERT INTO weacon_notifications/);
  assert.match(archiveRuntime, /recoverTaskArchiveJobs/);
  assert.match(archiveRuntime, /claimTaskArchiveJob/);
  assert.match(archiveRuntime, /listRunningChatLocations/);
  assert.match(archiveRuntime, /operation: 'purge'/);
  assert.match(archiveRuntime, /type: 'task-archive'/);
  assert.match(archiveRuntime, /archivedBody\?\.result\?\.commits/);
  assert.match(archiveRegistry, /archived_worktree_commits = \?/);
  assert.match(instrumentation, /startTaskArchiveRuntime/);
});
