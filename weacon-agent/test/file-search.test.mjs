import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileList } from '../dist/actions/files.js';
import { cancelSearch, exclusionMatcher, finishSearch, SearchCache, startSearch } from '../dist/actions/file-search-runtime.js';

const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'weacon-search-test-'));
process.env.WEACON_FILE_ROOTS = `search-test=${workspace}`;
for (const name of ['src/TaskRightPanel.tsx', 'src/T_a_s_k.tsx', 'src/other.ts', 'node_modules/Task.ts', '.git/Task', 'other/Task.ts']) {
  fs.mkdirSync(path.dirname(path.join(workspace, name)), { recursive: true });
  fs.writeFileSync(path.join(workspace, name), 'fixture');
}
test.after(() => fs.rmSync(workspace, { recursive: true, force: true }));
const search = (options = {}, signal = new AbortController().signal) => fileList({
  rootId: 'search-test', recursive: true, includeHidden: true, kinds: ['file', 'directory'], query: 'Task',
  exclude: ['.git', 'node_modules'], limit: 200, ...options,
}, { signal, exhaustive: options.exhaustive === true });

test('continuous and fuzzy matching are case insensitive and exclusions prune subtrees', async () => {
  const fuzzy = await search();
  assert.equal(fuzzy.ok, true);
  assert.deepEqual(fuzzy.result.entries.map((entry) => entry.relativePath).sort(), ['other/Task.ts', 'src/T_a_s_k.tsx', 'src/TaskRightPanel.tsx']);
  const exact = await search({ fuzzy: false, query: 'task' });
  assert.equal(exact.result.entries.length, 2);
  assert.ok(exact.result.entries.every((entry) => !entry.relativePath.includes('T_a_s_k')));
});

test('path matching and scoped paths retain separate virtual-root and display paths', async () => {
  assert.equal((await search({ query: 'src/Task', fuzzy: false })).result.total, 0);
  const paths = await search({ query: 'src/Task', fuzzy: false, matchPath: true });
  assert.equal(paths.result.total, 1);
  const scoped = await search({ path: 'src', query: 'TaskRight', fuzzy: false });
  assert.equal(scoped.result.entries[0].path, 'src/TaskRightPanel.tsx');
  assert.equal(scoped.result.entries[0].relativePath, 'TaskRightPanel.tsx');
});

test('pagination uses a stable snapshot and rejects cursors from another query', async () => {
  const first = await search({ limit: 1, cacheVersion: 'pages' });
  assert.equal(first.result.total, 3);
  assert.equal(first.result.truncated, true);
  assert.equal(first.result.scanTruncated, false);
  fs.writeFileSync(path.join(workspace, 'Task-new.ts'), 'new');
  const second = await search({ limit: 1, cacheVersion: 'pages', cursor: first.result.nextCursor });
  assert.equal(second.ok, true);
  assert.equal(second.result.total, 3);
  assert.notEqual(second.result.entries[0].path, first.result.entries[0].path);
  assert.equal((await search({ query: 'other', cursor: first.result.nextCursor, cacheVersion: 'pages' })).ok, false);
});

test('scan reports depth truncation while continuing to scan siblings', async () => {
  fs.mkdirSync(path.join(workspace, 'deep/a/b'), { recursive: true });
  fs.writeFileSync(path.join(workspace, 'deep/a/b/Task.ts'), 'deep');
  const result = await search({ maxDepth: 1, cacheVersion: 'depth' });
  assert.equal(result.result.scanTruncated, true);
  assert.equal(result.result.truncated, true);
  assert.ok(result.result.entries.some((entry) => entry.path === 'other/Task.ts'));
});

test('cancel is scoped to the original search and aborted scans do not succeed', async () => {
  const controller = startSearch('id', 'scope-a');
  assert.equal(cancelSearch('id', 'scope-b'), false);
  assert.equal(cancelSearch('id', 'scope-a'), true);
  const result = await search({ cacheVersion: 'abort' }, controller.signal);
  assert.equal(result.ok, false);
  finishSearch('id');
  assert.equal(cancelSearch('id', 'scope-a'), false);
});

test('glob exclusions support nested names, path segments and literal regexp punctuation', () => {
  const excluded = exclusionMatcher(['node_modules', '**/*.map', 'src/generated/**', 'file[1].txt']);
  for (const value of ['a/node_modules/a.js', 'node_modules', 'root.map', 'src/a.map', 'src/generated/a.ts', 'file[1].txt']) assert.equal(excluded(value), true, value);
  for (const value of ['node_modules_extra/a.js', 'src/a.ts', 'file1.txt']) assert.equal(excluded(value), false, value);
});

test('snapshot cache expires and bounds memory', () => {
  const cache = new SearchCache(-1);
  cache.set('expired', 1);
  assert.equal(cache.get('expired'), undefined);
  const bounded = new SearchCache();
  for (let i = 0; i < 9; i++) bounded.set(String(i), i);
  assert.equal(bounded.get('0'), undefined);
  assert.equal(bounded.get('8'), 8);
});

test('exhaustive search includes root files after a large repository without the 20000-entry budget', async (t) => {
  const directory = path.join(workspace, 'large');
  fs.mkdirSync(directory);
  fs.writeFileSync(path.join(directory, 'root-Task.txt'), 'root');
  const dirent = (name, isDirectory = false) => ({ name, isDirectory: () => isDirectory, isSymbolicLink: () => false });
  const entries = Array.from({ length: 20_010 }, (_, index) => dirent(`other-${index}.txt`));
  t.mock.method(fs.promises, 'readdir', async (target) => target === directory
    ? [dirent('repository', true), dirent('root-Task.txt')]
    : entries);
  const bounded = await search({ path: 'large', query: 'root-Task', cacheVersion: 'large' });
  assert.equal(bounded.result.scanTruncated, true);
  assert.equal(bounded.result.total, 0);
  const complete = await search({ path: 'large', query: 'root-Task', cacheVersion: 'large', exhaustive: true });
  assert.equal(complete.ok, true);
  assert.equal(complete.result.scanTruncated, false);
  assert.deepEqual(complete.result.entries.map((entry) => entry.relativePath), ['root-Task.txt']);
});

test('exhaustive search bypasses depth limits and retains exclusions and snapshot paging', async () => {
  const deep = ['deep-all', ...Array.from({ length: 55 }, () => 'nested')].join('/');
  fs.mkdirSync(path.join(workspace, deep), { recursive: true });
  fs.writeFileSync(path.join(workspace, deep, 'DeepTask.ts'), 'deep');
  fs.writeFileSync(path.join(workspace, 'RootTask.ts'), 'root');
  const first = await search({ exhaustive: true, cacheVersion: 'complete', maxDepth: 1, limit: 1 });
  assert.equal(first.result.scanTruncated, false);
  assert.ok(first.result.total > 1);
  const entries = [...first.result.entries];
  let cursor = first.result.nextCursor;
  while (cursor) {
    const page = await search({ exhaustive: true, cacheVersion: 'complete', maxDepth: 1, limit: 1, cursor });
    assert.equal(page.ok, true);
    entries.push(...page.result.entries);
    cursor = page.result.nextCursor;
  }
  assert.ok(entries.some((entry) => entry.relativePath === `${deep}/DeepTask.ts`));
  assert.ok(entries.some((entry) => entry.relativePath === 'RootTask.ts'));
  assert.ok(entries.every((entry) => !entry.relativePath.startsWith('.git/') && !entry.relativePath.startsWith('node_modules/')));
  assert.equal((await search({ cacheVersion: 'complete', cursor: first.result.nextCursor })).ok, false);
});

test('exhaustive pagination renews its snapshot so total paging time may exceed two minutes', async (t) => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const options = { exhaustive: true, cacheVersion: 'renewal', limit: 1 };
  const first = await search(options);
  assert.ok(first.result.total >= 3);
  now += 110_000;
  const second = await search({ ...options, cursor: first.result.nextCursor });
  assert.equal(second.ok, true);
  now += 110_000;
  const third = await search({ ...options, cursor: second.result.nextCursor });
  assert.equal(third.ok, true);
  assert.equal(third.result.total, first.result.total);
});
