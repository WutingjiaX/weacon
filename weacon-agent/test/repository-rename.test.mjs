import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'weacon-rename-'));
const originalHome = process.env.HOME;
process.env.HOME = home;
const { fileWrite } = await import('../dist/actions/file-content.js');
const { linkExistingRepository, listManagedRepositories } = await import('../dist/repositories/registry.js');
const { acquireRepoLock } = await import('../dist/actions/repo-runtime.js');
test.after(() => { process.env.HOME = originalHome; fs.rmSync(home, { recursive: true, force: true }); });

function repository(name, linked = false) {
  const directory = path.join(home, linked ? 'external' : '.weacon/repos', name);
  fs.mkdirSync(directory, { recursive: true });
  execFileSync('git', ['init', directory], { stdio: 'ignore' });
  fs.writeFileSync(path.join(directory, 'keep'), 'unchanged');
  if (linked) linkExistingRepository(directory);
  return directory;
}
const rename = (repositoryName, name) => fileWrite({ operation: 'rename', repositoryName, name });

test('renames cloned folder and list entry without retaining an old-path symlink', () => {
  const oldPath = repository('clone');
  const result = rename('clone', 'clone_2');
  assert.equal(result.ok, true, result.error);
  assert.equal(fs.existsSync(oldPath), false);
  assert.equal(fs.readFileSync(path.join(result.result.path, 'keep'), 'utf8'), 'unchanged');
  assert.equal(listManagedRepositories().some((repo) => repo.name === 'clone_2'), true);
  assert.equal(listManagedRepositories().some((repo) => repo.name === 'clone'), false);
});

test('renames linked folder and keeps path identity registration healthy', () => {
  const oldPath = repository('linked', true);
  assert.equal(rename('linked', 'linked_2').ok, true);
  const repo = listManagedRepositories().find((item) => item.name === 'linked_2');
  assert.equal(repo.status, 'ready');
  assert.equal(repo.path, path.join(path.dirname(oldPath), 'linked_2'));
  const registry = JSON.parse(fs.readFileSync(path.join(home, '.weacon/repositories.json')));
  assert.equal(registry.repositories[0].gitCommonDir, path.join(repo.path, '.git'));
});

test('rejects occupied directories, dangling links, invalid names, and busy names', () => {
  const source = repository('source');
  const parent = path.dirname(source);
  fs.mkdirSync(path.join(parent, 'occupied'));
  fs.symlinkSync('missing', path.join(parent, 'dangling'));
  for (const name of ['occupied', 'dangling', '../escape', '.', '..', '', 'a/b', 'a\\b', 'a\0b']) {
    assert.equal(rename('source', name).ok, false, name);
    assert.equal(fs.readFileSync(path.join(source, 'keep'), 'utf8'), 'unchanged');
  }
  for (const name of ['source', 'next']) {
    const lock = acquireRepoLock(name);
    try { assert.equal(rename('source', 'next').ok, false); } finally { lock.release(); }
  }
  assert.equal(rename('source', 'next').ok, true);
});

test('registry write failure rolls linked folder back', () => {
  const source = repository('rollback', true);
  const temporary = path.join(home, `.weacon/repositories.json.${process.pid}.tmp`);
  fs.mkdirSync(temporary);
  try {
    assert.equal(rename('rollback', 'rollback_2').ok, false);
    assert.equal(fs.existsSync(source), true);
    assert.equal(fs.existsSync(path.join(path.dirname(source), 'rollback_2')), false);
    assert.equal(listManagedRepositories().find((repo) => repo.name === 'rollback').status, 'ready');
  } finally { fs.rmdirSync(temporary); }
});

test('generic directory rename enforces root and preserves existing target entries', () => {
  const root = path.join(home, 'files');
  fs.mkdirSync(path.join(root, 'source'), { recursive: true });
  fs.mkdirSync(path.join(root, 'occupied'));
  const mutate = (name, target = path.join(root, 'source')) => fileWrite({ operation: 'rename', path: target, allowedRoot: root, name });
  assert.equal(mutate('occupied').ok, false);
  assert.equal(mutate('root_2', root).ok, false);
  assert.equal(mutate('new').ok, true);
  assert.equal(fs.existsSync(path.join(root, 'new')), true);
});
