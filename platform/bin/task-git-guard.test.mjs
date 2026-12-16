import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const source = fs.readFileSync(
  path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../app/api/tasks/[taskId]/git/route.ts'),
  'utf8',
);

test('task git route rejects non-ready worktrees before dispatch', () => {
  assert.match(source, /task\.worktree_status !== 'ready' \|\| task\.status === 'deleting'/);
});

test('task git route returns an empty result without dispatching for tasks with no repos', () => {
  const emptyGuard = source.indexOf('if (repoNames.length === 0)');
  const statusDispatch = source.indexOf("operation === 'status'", emptyGuard);
  assert.notEqual(emptyGuard, -1);
  assert.ok(statusDispatch > emptyGuard);
  assert.match(source.slice(emptyGuard, statusDispatch), /repositories: \[\]/);
});
