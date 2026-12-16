import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const testRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'weacon-file-list-symlink-'));
const home = path.join(testRoot, 'home');
const workspace = path.join(testRoot, 'workspace');
const outside = path.join(testRoot, 'outside');
fs.mkdirSync(home);
fs.mkdirSync(path.join(workspace, 'target'), { recursive: true });
fs.mkdirSync(outside);
fs.writeFileSync(path.join(workspace, 'target', 'nested.txt'), 'nested');
fs.writeFileSync(path.join(workspace, 'target.txt'), 'target');
fs.symlinkSync('target', path.join(workspace, 'directory-link'));
fs.symlinkSync('target.txt', path.join(workspace, 'file-link'));
fs.symlinkSync(outside, path.join(workspace, 'outside-link'));
fs.symlinkSync('missing', path.join(workspace, 'broken-link'));

process.env.HOME = home;
process.env.WEACON_FILE_ROOTS = `test=${workspace}`;
const { fileList } = await import('../dist/actions/files.js');

test.after(() => fs.rmSync(testRoot, { recursive: true, force: true }));

test('describes in-root symlinks without exposing outside targets', async () => {
  const response = await fileList({ operation: 'list', rootId: 'test', includeHidden: true });
  assert.equal(response.ok, true);
  const entries = new Map(response.result.entries.map((entry) => [entry.name, entry]));
  assert.deepEqual(
    {
      target: entries.get('directory-link').symlinkTarget,
      type: entries.get('directory-link').symlinkTargetType,
      accessible: entries.get('directory-link').symlinkAccessible,
    },
    { target: 'target', type: 'directory', accessible: true },
  );
  assert.equal(entries.get('file-link').symlinkTargetType, 'file');
  assert.equal(entries.get('outside-link').symlinkAccessible, false);
  assert.equal(entries.get('outside-link').symlinkTarget, undefined);
  assert.equal(entries.get('broken-link').symlinkAccessible, false);
});

test('lists an in-root symlink directory by its symlink path', async () => {
  const response = await fileList({ operation: 'list', rootId: 'test', path: 'directory-link' });
  assert.equal(response.ok, true);
  assert.equal(response.result.entries[0].path, 'directory-link/nested.txt');
});

test('rejects listing an out-of-root symlink directory', async () => {
  const response = await fileList({ operation: 'list', rootId: 'test', path: 'outside-link' });
  assert.equal(response.ok, false);
  assert.match(response.error, /escapes root/);
});
