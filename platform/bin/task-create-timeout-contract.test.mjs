import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const route = fs.readFileSync(path.join(root, 'module/tasks/dispatch-worktree.ts'), 'utf8');
const registry = fs.readFileSync(path.join(root, 'module/agents/registry.ts'), 'utf8');

test('an indeterminate task-create transport timeout remains callback-settleable', () => {
  assert.match(route, /if \(!dispatch\.ok && dispatch\.status !== 504\)/);
  assert.match(registry, /IF\(status = 'dispatching', 'unknown', status\), response_status = 504/);
  assert.match(registry, /WHERE action_id = \? AND status NOT IN \('done', 'failed'\)/);
  assert.match(registry, /existing\.status === 'dispatching' \|\| existing\.status === 'unknown'/);
});
