import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileList } from '../dist/actions/files.js';
import { fileRead } from '../dist/actions/file-content.js';

const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'weacon-directory-test-'));
process.env.WEACON_FILE_ROOTS = `directory-test=${workspace}`;
for (let i = 0; i < 10; i++) {
  fs.mkdirSync(path.join(workspace, `repo-${i}`, 'nested'), { recursive: true });
  fs.writeFileSync(path.join(workspace, `repo-${i}`, 'nested', 'hidden-by-parent.txt'), 'nested');
}
for (let i = 0; i < 1001; i++) fs.writeFileSync(path.join(workspace, `file-${i}.txt`), 'file');
fs.writeFileSync(path.join(workspace, '.hidden'), 'hidden');
test.after(() => fs.rmSync(workspace, { recursive: true, force: true }));
const list = (options = {}) => fileList({ rootId: 'directory-test', includeHidden: true, recursive: false, limit: 500, ...options });

test('one-level pagination returns every root directory and file without including descendants', async () => {
  const entries = [];
  let cursor;
  do {
    const page = await list({ cursor });
    assert.equal(page.ok, true);
    assert.equal(page.result.scanTruncated, false);
    entries.push(...page.result.entries);
    cursor = page.result.nextCursor;
  } while (cursor);
  assert.equal(entries.length, 1012);
  assert.equal(new Set(entries.map((entry) => entry.path)).size, 1012);
  assert.equal(entries.filter((entry) => entry.type === 'directory').length, 10);
  assert.ok(entries.some((entry) => entry.name === '.hidden'));
  assert.ok(entries.every((entry) => !entry.relativePath.includes('/')));
  const expanded = await list({ path: 'repo-0' });
  assert.deepEqual(expanded.result.entries.map((entry) => entry.path), ['repo-0/nested']);
});

test('single-directory browsing exceeds the recursive search budget while recursive search stays bounded', async (t) => {
  const names = Array.from({ length: 20_010 }, (_, i) => ({ name: `large-${String(i).padStart(5, '0')}.txt`,
    isDirectory: () => false, isSymbolicLink: () => false }));
  t.mock.method(fs.promises, 'readdir', async () => names);
  const tail = await list({ cursor: Buffer.from('20000').toString('base64url') });
  assert.equal(tail.ok, true);
  assert.equal(tail.result.total, 20_010);
  assert.equal(tail.result.entries.length, 10);
  assert.equal(tail.result.scanTruncated, false);
  assert.equal(tail.result.truncated, false);
  const recursive = await list({ recursive: true });
  assert.equal(recursive.result.total, 20_000);
  assert.equal(recursive.result.scanTruncated, true);
});

test('directory names retain whitespace and cannot alias a trimmed sibling', async () => {
  for (const name of ['exact', 'exact ', ' exact']) fs.mkdirSync(path.join(workspace, name));
  for (const [name, filename] of [['exact', 'wrong.txt'], ['exact ', 'trailing.txt'], [' exact', 'leading.txt']]) {
    fs.writeFileSync(path.join(workspace, name, filename), 'fixture');
    const result = await list({ path: name });
    assert.equal(result.ok, true);
    assert.equal(result.result.path, name);
    assert.deepEqual(result.result.entries.map((entry) => entry.name), [filename]);
  }
  await fs.promises.rm(path.join(workspace, 'exact'), { recursive: true });
  assert.equal((await list({ path: 'exact ' })).ok, true);
});

test('both owner and observer listings detect deletion between directory pages', async () => {
  const directory = path.join(workspace, 'mutable');
  fs.mkdirSync(directory);
  for (let i = 0; i < 501; i++) fs.writeFileSync(path.join(directory, `file-${String(i).padStart(3, '0')}.txt`), 'fixture');
  const owner = await list({ path: 'mutable' });
  const observer = fileRead({ path: directory, allowedRoot: workspace, limit: 500 });
  fs.unlinkSync(path.join(directory, 'file-000.txt'));
  const nextOwner = await list({ path: 'mutable', cursor: owner.result.nextCursor });
  const nextObserver = fileRead({ path: directory, allowedRoot: workspace, cursor: observer.result.nextCursor, limit: 500 });
  assert.notEqual(owner.result.directoryVersion, nextOwner.result.directoryVersion);
  assert.notEqual(observer.result.directoryVersion, nextObserver.result.directoryVersion);
  assert.equal(nextOwner.result.directoryChanged, false);
});
