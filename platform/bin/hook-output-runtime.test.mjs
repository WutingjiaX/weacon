import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const platformRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const callbackRoute = fs.readFileSync(path.join(platformRoot, 'app/api/callback/route.ts'), 'utf8');
const hooksRoute = fs.readFileSync(path.join(platformRoot, 'app/api/tasks/[taskId]/hooks/route.ts'), 'utf8');
const panel = fs.readFileSync(path.join(platformRoot, 'app/components/TaskRightPanel.tsx'), 'utf8');

test('automation state is read from DevBox local files instead of callback history', () => {
  assert.match(hooksRoute, /listTaskAutomations/);
  assert.doesNotMatch(hooksRoute, /listTaskHookEvents|getTaskHookOutputs/);
  assert.match(panel, /data\?\.steps/);
  assert.doesNotMatch(panel, /summarizeHooks|events\?\: HookEvent/);
});

test('automation callbacks bypass persistence and local polling recovers after errors', () => {
  const localBranch = callbackRoute.slice(
    callbackRoute.indexOf('const isHookAction'),
    callbackRoute.indexOf('const recorded = await recordCallback'),
  );
  assert.match(localBranch, /persistence: 'devbox-local-files'/);
  assert.doesNotMatch(localBranch, /recordCallback/);
  assert.match(panel, /setError\([\s\S]*timer = setTimeout\(\(\) => void load\(\), 1500\)/);
});
