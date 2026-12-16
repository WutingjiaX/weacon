import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { applyManagedRepositoryConfigs } from '../dist/managed-repository-config.js';

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'weacon-managed-config-'));
  fs.mkdirSync(path.join(root, 'repo'), { recursive: true });
  return root;
}

test('managed repository config materializes the existing weacon file contracts', () => {
  const root = fixture();
  const sources = applyManagedRepositoryConfigs(root, ['repo'], [{
    repoName: 'repo',
    scriptConfig: {
      version: 1,
      scripts: [{
        id: 'dev',
        name: 'Dev',
        entry: 'dev.sh',
        cwd: '.',
        args: [],
        env: {},
        restart: 'never',
        stopTimeoutSeconds: 10,
      }],
    },
    automationConfig: { version: 1, automations: [] },
    files: [{ relativePath: '.weacon/scripts/dev.sh', content: '#!/bin/sh\\n', executable: true }],
  }]);
  const snapshot = path.join(root, 'scripts/snapshots/repo/.weacon');
  assert.deepEqual(sources, ['scripts/snapshots/repo/.weacon (task snapshot)']);
  assert.equal(JSON.parse(fs.readFileSync(path.join(snapshot, 'script.json'), 'utf8')).scripts[0].id, 'dev');
  assert.equal(JSON.parse(fs.readFileSync(path.join(snapshot, 'automations.json'), 'utf8')).version, 1);
  assert.ok((fs.statSync(path.join(snapshot, 'scripts/dev.sh')).mode & 0o100) !== 0);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(root, 'scripts/snapshot.json'), 'utf8')).repos, ['repo']);
  assert.equal(fs.existsSync(path.join(root, 'repo/.weacon/script.json')), false);
});

test('managed repository config rejects files outside the supported weacon directories', () => {
  const root = fixture();
  assert.throws(() => applyManagedRepositoryConfigs(root, ['repo'], [{
    repoName: 'repo',
    scriptConfig: { version: 1, scripts: [] },
    automationConfig: { version: 1, automations: [] },
    files: [{ relativePath: '../escape.sh', content: '', executable: true }],
  }]), /must stay inside/);
});

test('an empty managed config list still seals the task against repository config fallback', () => {
  const root = fixture();
  assert.deepEqual(applyManagedRepositoryConfigs(root, ['repo'], []), []);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(root, 'scripts/snapshot.json'), 'utf8')).repos, []);
});
