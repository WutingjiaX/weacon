import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tasksView = fs.readFileSync(path.join(root, 'app/tasks-view.tsx'), 'utf8');
const taskAction = fs.readFileSync(path.join(root, '../weacon-agent/src/actions/tasks.ts'), 'utf8');

test('automation task creation opens Script only while the new task remains selected', () => {
  const selectIndex = tasksView.indexOf('selectTaskRoute(json.taskId)');
  const loadIndex = tasksView.indexOf('await load()', selectIndex);
  const focusGuardIndex = tasksView.indexOf(
    'json.hasAutomation === true && selectionVersionRef.current === selectionVersion',
    loadIndex,
  );
  const openIndex = tasksView.indexOf("requestRightPanel('script')", focusGuardIndex);

  assert.ok(selectIndex >= 0);
  assert.ok(loadIndex > selectIndex);
  assert.ok(focusGuardIndex > loadIndex);
  assert.ok(openIndex > focusGuardIndex);
});

test('automation failure metadata stays attached to the executed repo step', () => {
  assert.match(taskAction, /setupResults\.push\(\{\s*\.\.\.persistedResult,[\s\S]*cwdRepo: step\.cwdRepo/);
  assert.match(taskAction, /repoName: blockingFailure\.cwdRepo/);
  assert.doesNotMatch(taskAction, /automations\.find\(\(step\) => step\.id === blockingFailure\.id\)/);
});
