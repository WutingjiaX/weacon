import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const route = fs.readFileSync(path.join(root, 'app/api/tasks/[taskId]/route.ts'), 'utf8');
const callback = fs.readFileSync(path.join(root, 'app/api/callback/route.ts'), 'utf8');
const registry = fs.readFileSync(path.join(root, 'module/tasks/registry.ts'), 'utf8');

test('task deletion marks the task before dispatch and restores definitive dispatch failures', () => {
  const mark = route.indexOf('markTaskDeleting(');
  const dispatch = route.indexOf("type: 'task-delete'", mark);
  assert.ok(mark >= 0 && dispatch > mark);
  assert.match(route.slice(dispatch), /restoreTaskAfterDeleteDispatchFailure/);
  assert.match(registry, /SET status = 'deleting'/);
  assert.match(registry, /markTaskDeleting\([^)]*\): Promise<void>/);
});

test('task-delete terminal callbacks close both success and failure lifecycle states', () => {
  assert.match(callback, /body\.type === 'done'[\s\S]*deleteTaskByAgent/);
  assert.match(callback, /body\.type === 'failed'[\s\S]*markTaskDeleteFailedByAgent/);
  assert.match(registry, /SET status = 'delete_failed'/);
});
