import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

const root = path.resolve(import.meta.dirname, '..');
const read = (relative) => fs.readFileSync(path.join(root, relative), 'utf8');

test('Add repo supports scanning and batch-linking a DevBox directory', () => {
  const modal = read('app/components/AddRepoModal.tsx');
  const detail = read('app/components/DevboxDetail.tsx');
  const route = read('app/api/agents/[id]/action/route.ts');

  assert.match(modal, /label: '从目录导入', value: 'directory'/);
  assert.match(modal, /type: 'repo-scan'/);
  assert.match(modal, /directoryRepositories/);
  assert.match(detail, /values\.directoryRepositories/);
  assert.match(detail, /type: 'repo-link'/);
  assert.match(route, /'repo-scan'/);
});
