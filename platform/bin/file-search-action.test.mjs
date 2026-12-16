import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { shouldCreateCallbackNotification } from '../module/agents/notification-policy.mjs';

const platformRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const packageRoot = path.resolve(platformRoot, '..');
const read = (relative) => fs.readFileSync(path.join(packageRoot, relative), 'utf8');

test('file search is async, path-safe, DevBox-use scoped, and silent', () => {
  const actions = read('weacon-agent/src/actions/files.ts');
  const dispatch = read('weacon-agent/src/actions/index.ts');
  const route = read('platform/app/api/tasks/[taskId]/files/route.ts');
  assert.match(dispatch, /case 'file-search'/);
  assert.match(actions, /recursive: true/);
  assert.match(actions, /fuzzyScore\(dirent\.name, args\.query\)/);
  assert.match(actions, /const fullPath = result\.path/);
  assert.match(actions, /relativePath,/);
  assert.match(actions, /stage: 'done'/);
  assert.match(route, /requireDevboxUse\(task\.agent_id, identity\)/);
  assert.match(route, /getAgentActionResult\(task\.agent_id, actionId\)/);
  assert.match(route, /requestPath\.startsWith\(`\$\{expectedRoot\}\//);
  assert.match(route, /kinds: \['file', 'directory'\]/);
  assert.equal(shouldCreateCallbackNotification({ actionType: 'file-search', type: 'done', notify: false }), false);
});

test('file search results preserve direct matches for fuzzy text highlighting', () => {
  const panel = read('platform/app/components/TaskRightPanel.tsx');
  assert.match(panel, /match: entry\.match/);
  assert.match(panel, /ComposerMatchText value=\{node\.name\} query=\{node\.highlightQuery\}/);
  assert.match(panel, /nodesFromEntries\(fileSearch\.result\.entries, pathTonesRef\.current, fileSearch\.resultQuery\)/);
  assert.match(panel, /switcherIcon=\{<CaretDownOutlined style=\{\{ fontSize: 10 \}\} \/>\}/);
  assert.match(panel, /Number\(isFileTreeDirectory\(right\)\) - Number\(isFileTreeDirectory\(left\)\)/);
});

test('file search action catalog and detailed contract stay paired', () => {
  assert.match(read('ACTION.md'), /`file-search`.*action-doc\/file-search\.md/);
  assert.match(read('weacon-agent/action-doc/file-search.md'), /path.*虚拟 root-relative 完整路径/);
});
