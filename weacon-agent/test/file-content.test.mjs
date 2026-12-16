import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const testHome = fs.mkdtempSync(path.join(os.tmpdir(), 'weacon-file-content-'));
process.env.HOME = testHome;
const { fileRead, fileWrite } = await import('../dist/actions/file-content.js');
const { logRequest, logResponse, flushActionLogs } = await import('../dist/logger.js');

test('file operations preserve whitespace in the exact target path', () => {
  const root = fs.mkdtempSync(path.join(testHome, 'whitespace-'));
  const plain = path.join(root, 'report');
  const spaced = path.join(root, 'report ');
  fs.writeFileSync(plain, 'keep');
  fs.writeFileSync(spaced, 'selected');
  assert.equal(fileRead({ path: spaced, allowedRoot: root }).result.content, 'selected');
  assert.equal(fileWrite({ path: spaced, allowedRoot: root, content: 'updated' }).ok, true);
  assert.equal(fs.readFileSync(plain, 'utf8'), 'keep');
  assert.equal(fileWrite({ operation: 'rename', path: spaced, allowedRoot: root, name: 'renamed ' }).ok, true);
  assert.equal(fs.readFileSync(path.join(root, 'renamed '), 'utf8'), 'updated');
  assert.equal(fileWrite({ operation: 'delete', path: path.join(root, 'renamed '), allowedRoot: root }).ok, true);
  assert.equal(fs.existsSync(path.join(root, 'renamed ')), false);
  assert.equal(fs.readFileSync(plain, 'utf8'), 'keep');
});

test.after(() => fs.rmSync(testHome, { recursive: true, force: true }));

test('writes and reads a home-relative text file', () => {
  const saved = fileWrite({ path: '~/.codex/config.toml', content: 'model = "gpt-5"\n' });
  assert.equal(saved.ok, true);
  assert.equal(fs.statSync(path.join(testHome, '.codex', 'config.toml')).mode & 0o777, 0o600);

  const read = fileRead({ path: '~/.codex/config.toml' });
  assert.deepEqual(read, {
    ok: true,
    type: 'file-read',
    result: { exists: true, kind: 'file', content: 'model = "gpt-5"\n', size: 16 },
  });
});

test('reports missing paths and lists one directory level', () => {
  fs.mkdirSync(path.join(testHome, '.codex', 'skills', 'demo'), { recursive: true });
  fs.writeFileSync(path.join(testHome, '.codex', 'skills', 'note.txt'), 'note');
  assert.deepEqual(fileRead({ path: '~/.codex/missing.json' }).result, { exists: false, kind: 'missing' });
  assert.deepEqual(fileRead({ path: '~/.codex/skills' }).result.entries, [
    { name: 'demo', kind: 'directory' },
    { name: 'note.txt', kind: 'file' },
  ]);
});

test('rejects relative paths and oversized writes while identifying binary content', () => {
  assert.equal(fileRead({ path: '../escape' }).ok, false);
  fs.writeFileSync(path.join(testHome, 'binary'), Buffer.from([0, 1]));
  assert.deepEqual(fileRead({ path: path.join(testHome, 'binary') }).result, {
    exists: true,
    kind: 'file',
    binary: true,
    size: 2,
  });
  assert.equal(fileWrite({ path: '~/large', content: 'x'.repeat(1024 * 1024 + 1) }).ok, false);
});

test('returns a bounded preview for large text files', () => {
  const largePath = path.join(testHome, 'large.log');
  fs.writeFileSync(largePath, 'x'.repeat(1024 * 1024 + 17));
  const read = fileRead({ path: largePath });
  assert.equal(read.ok, true);
  assert.equal(read.result.content.length, 1024 * 1024);
  assert.equal(read.result.size, 1024 * 1024 + 17);
  assert.equal(read.result.truncated, true);
});

test('updates a previewed external text file twice and preserves its permissions and symlink', () => {
  const root = fs.mkdtempSync(path.join(testHome, 'external-edit-'));
  const file = path.join(root, 'script.sh ');
  const link = path.join(root, 'linked.sh');
  fs.writeFileSync(file, '#!/bin/sh\n', { mode: 0o755 });
  fs.symlinkSync(file, link);
  assert.equal(fileRead({ path: link }).result.editVersion, undefined);
  const first = fileRead({ path: link, includeEditVersion: true }).result;
  assert.equal(first.textUpdates, 1);
  assert.match(first.editVersion, /^[a-f0-9]{64}$/);
  const update = (editVersion, content) => fileWrite({ operation: 'update-text', path: link, editVersion, content });
  const saved = update(first.editVersion, 'first edit\n');
  assert.equal(saved.ok, true, saved.error);
  assert.equal(saved.result.editVersion, fileRead({ path: link, includeEditVersion: true }).result.editVersion);
  assert.equal(update(saved.result.editVersion, 'second edit\n').ok, true);
  assert.equal(fs.readFileSync(file, 'utf8'), 'second edit\n');
  assert.equal(fs.statSync(file).mode & 0o777, 0o755);
  assert.equal(fs.readlinkSync(link), file);
  assert.deepEqual(fs.readdirSync(root).sort(), ['linked.sh', 'script.sh ']);
});

test('external saves reject changed, removed, truncated and read-only targets', () => {
  const target = path.join(testHome, 'changed.txt');
  fs.writeFileSync(target, 'before');
  const revision = () => fileRead({ path: target, includeEditVersion: true }).result.editVersion;
  const update = (editVersion) => fileWrite({ operation: 'update-text', path: target, editVersion, content: 'new' });
  const first = revision();
  fs.writeFileSync(target, 'edited');
  assert.equal(update(first).code, 'FILE_CHANGED');
  assert.equal(fs.readFileSync(target, 'utf8'), 'edited');
  const second = revision();
  fs.chmodSync(target, 0o444);
  assert.equal(revision(), undefined);
  assert.equal(update(second).code, 'FILE_READ_ONLY');
  fs.rmSync(target);
  assert.equal(update(second).code, 'FILE_CHANGED');
  assert.equal(fs.existsSync(target), false);
  for (const bytes of [Buffer.from([0xff]), Buffer.from([0]), Buffer.alloc(1024 * 1024 + 1, 65)]) {
    fs.writeFileSync(target, bytes);
    assert.equal(revision(), undefined);
  }
});

test('reads arbitrary and empty files as bounded binary chunks', () => {
  const binaryPath = path.join(testHome, 'download.bin');
  fs.writeFileSync(binaryPath, Buffer.from([0, 1, 2, 3, 4]));
  const first = fileRead({ path: binaryPath, encoding: 'base64', offset: 0, length: 3 });
  assert.equal(first.ok, true);
  assert.deepEqual(Buffer.from(first.result.dataBase64, 'base64'), Buffer.from([0, 1, 2]));
  assert.equal(first.result.eof, false);
  const second = fileRead({ path: binaryPath, encoding: 'base64', offset: 3, length: 3 });
  assert.deepEqual(Buffer.from(second.result.dataBase64, 'base64'), Buffer.from([3, 4]));
  assert.equal(second.result.eof, true);

  const emptyPath = path.join(testHome, 'empty.bin');
  fs.writeFileSync(emptyPath, '');
  const empty = fileRead({ path: emptyPath, encoding: 'base64' });
  assert.equal(empty.ok, true);
  assert.equal(empty.result.dataBase64, '');
  assert.equal(empty.result.eof, true);
});

test('enforces an allowed root across symlinks for reads and writes', () => {
  const root = path.join(testHome, 'workspace');
  const outside = path.join(testHome, 'outside');
  fs.mkdirSync(root);
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(root, 'inside.txt'), 'inside');
  fs.writeFileSync(path.join(outside, 'outside.txt'), 'outside');
  fs.symlinkSync(outside, path.join(root, 'escape'));
  assert.equal(fileRead({ path: path.join(root, 'inside.txt'), allowedRoot: root }).ok, true);
  assert.equal(fileRead({ path: path.join(root, 'escape', 'outside.txt'), allowedRoot: root }).ok, false);
  assert.equal(fileWrite({ path: path.join(root, 'escape', 'new.txt'), allowedRoot: root, content: 'nope' }).ok, false);
  assert.equal(fs.existsSync(path.join(outside, 'new.txt')), false);
});

test('accepts an allowed root when its parent path is a symlink', () => {
  const realHome = path.join(testHome, 'real-home');
  const linkedHome = path.join(testHome, 'linked-home');
  const root = path.join(linkedHome, 'workspace');
  fs.mkdirSync(path.join(realHome, 'workspace'), { recursive: true });
  fs.symlinkSync(realHome, linkedHome);
  fs.writeFileSync(path.join(realHome, 'workspace', 'inside.txt'), 'inside');
  assert.equal(fileRead({ path: path.join(root, 'inside.txt'), allowedRoot: root }).ok, true);
  assert.equal(fileWrite({ path: path.join(root, 'new.txt'), allowedRoot: root, content: 'new' }).ok, true);
  assert.equal(fs.readFileSync(path.join(realHome, 'workspace', 'new.txt'), 'utf8'), 'new');
});

test('preserves an in-root file symlink when saving through it', () => {
  const root = path.join(testHome, 'symlink-write');
  fs.mkdirSync(root);
  fs.writeFileSync(path.join(root, 'target.txt'), 'before');
  fs.symlinkSync('target.txt', path.join(root, 'link.txt'));
  assert.equal(fileWrite({ path: path.join(root, 'link.txt'), allowedRoot: root, content: 'after' }).ok, true);
  assert.equal(fs.lstatSync(path.join(root, 'link.txt')).isSymbolicLink(), true);
  assert.equal(fs.readFileSync(path.join(root, 'target.txt'), 'utf8'), 'after');
});

test('paginates directory reads without loading every entry', () => {
  const directory = path.join(testHome, 'many');
  fs.mkdirSync(directory);
  for (let index = 0; index < 5; index += 1) fs.writeFileSync(path.join(directory, `${index}.txt`), 'x');
  const first = fileRead({ path: directory, limit: 2 });
  assert.equal(first.ok, true);
  assert.equal(first.result.entries.length, 2);
  assert.equal(first.result.truncated, true);
  assert.ok(first.result.nextCursor);
  const second = fileRead({ path: directory, limit: 2, cursor: first.result.nextCursor });
  const third = fileRead({ path: directory, limit: 2, cursor: second.result.nextCursor });
  assert.equal(second.result.entries.length, 2);
  assert.equal(second.result.truncated, true);
  assert.equal(third.result.entries.length, 1);
  assert.equal(third.result.truncated, false);
  assert.equal(third.result.nextCursor, undefined);
  const names = [...first.result.entries, ...second.result.entries, ...third.result.entries]
    .map((entry) => entry.name)
    .sort();
  assert.deepEqual(names, ['0.txt', '1.txt', '2.txt', '3.txt', '4.txt']);
  assert.equal(fileRead({ path: directory, cursor: 'invalid' }).ok, false);
});

test('does not persist file content in action audit logs', async () => {
  const secret = 'must-not-appear-in-audit';
  logRequest({ type: 'file-write', actionId: 'write-secret', payload: { path: '~/.codex/config.toml', content: secret } });
  logResponse(
    { type: 'file-read', actionId: 'read-secret', payload: { path: '~/.codex/config.toml' } },
    { ok: true, type: 'file-read', result: { exists: true, kind: 'file', content: secret, size: secret.length } },
    1,
  );
  await flushActionLogs();
  const now = new Date();
  const day = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
  const log = fs.readFileSync(path.join(testHome, '.weacon', 'agent-log', day, 'actions.log'), 'utf8');
  assert.equal(log.includes(secret), false);
  assert.equal(log.match(/contentBytes/g)?.length, 2);
});

test('creates exclusively, renames binary files without overwriting, and deletes directories', () => {
  const root = fs.mkdtempSync(path.join(testHome, 'mutations-'));
  const source = path.join(root, 'file.bin');
  const mutate = (operation, target, name) => fileWrite({ operation, path: target, name, allowedRoot: root });
  assert.equal(mutate('create', source).ok, true);
  fs.writeFileSync(source, Buffer.from([0, 255, 1]));
  assert.equal(mutate('create', source).ok, false);
  fs.writeFileSync(path.join(root, 'occupied'), 'keep');
  assert.equal(mutate('rename', source, 'occupied').ok, false);
  assert.equal(fs.readFileSync(path.join(root, 'occupied'), 'utf8'), 'keep');
  for (const name of ['', '.', '..', '../escape', 'a/b', 'a\\b', 'bad\0name']) {
    assert.equal(mutate('rename', source, name).ok, false);
  }
  assert.equal(mutate('rename', source, '新文件.bin').ok, true);
  assert.equal(fs.existsSync(source), false);
  assert.deepEqual(fs.readFileSync(path.join(root, '新文件.bin')), Buffer.from([0, 255, 1]));
  const directory = path.join(root, 'directory');
  fs.mkdirSync(directory);
  fs.writeFileSync(path.join(directory, 'child'), 'content');
  assert.equal(mutate('delete', directory).ok, true);
  assert.equal(fs.existsSync(directory), false);
  assert.equal(mutate('delete', root).ok, false);
  assert.equal(fileWrite({ operation: 'delete', path: source }).ok, false);
  assert.equal(fileWrite({ operation: 'unknown', path: path.join(root, 'occupied'), content: 'overwrite' }).ok, false);
  assert.equal(fs.readFileSync(path.join(root, 'occupied'), 'utf8'), 'keep');
});

test('mutations preserve symlink targets, reject parent escapes and allow a symlinked root', () => {
  const root = fs.mkdtempSync(path.join(testHome, 'mutation-links-'));
  const outside = fs.mkdtempSync(path.join(testHome, 'mutation-outside-'));
  const externalFile = path.join(outside, 'keep');
  fs.writeFileSync(externalFile, 'keep');
  const rootAlias = `${root}-alias`;
  fs.symlinkSync(root, rootAlias);
  const mutate = (operation, target, name) => fileWrite({ operation, path: target, name, allowedRoot: rootAlias });
  assert.equal(mutate('create', path.join(rootAlias, 'new')).ok, true);
  fs.symlinkSync(outside, path.join(root, 'escape'));
  for (const operation of ['create', 'rename', 'delete']) {
    assert.equal(mutate(operation, path.join(root, 'escape', 'keep'), 'renamed').ok, false);
  }
  assert.equal(mutate('delete', path.join(root, 'escape')).ok, true);
  assert.equal(fs.readFileSync(externalFile, 'utf8'), 'keep');
  fs.symlinkSync('missing', path.join(root, 'broken'));
  assert.equal(mutate('create', path.join(root, 'broken')).ok, false);
  assert.equal(mutate('rename', path.join(root, 'broken'), 'broken-renamed').ok, true);
  assert.equal(fs.readlinkSync(path.join(root, 'broken-renamed')), 'missing');
  assert.equal(mutate('delete', path.join(root, 'broken-renamed')).ok, true);
  fs.symlinkSync(externalFile, path.join(root, 'external'));
  assert.equal(mutate('rename', path.join(root, 'external'), 'external-renamed').ok, true);
  assert.equal(fs.lstatSync(path.join(root, 'external-renamed')).isSymbolicLink(), true);
  assert.equal(mutate('delete', path.join(root, 'external-renamed')).ok, true);
  assert.equal(fs.readFileSync(externalFile, 'utf8'), 'keep');
});
