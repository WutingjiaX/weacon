import assert from 'node:assert/strict';
import test from 'node:test';
import { parseScriptConfig } from '../dist/scripts/manager.js';

test('parses task scripts rooted under .weacon/scripts', () => {
  assert.deepEqual(parseScriptConfig({
    version: 1,
    scripts: [{ id: 'dev', name: 'Dev server', entry: 'dev.sh' }],
  }), [{
    id: 'dev', name: 'Dev server', entry: 'dev.sh', cwd: '.', args: [], env: {}, restart: 'never', stopTimeoutSeconds: 10,
  }]);
});

test('rejects duplicate ids and paths that escape the script root', () => {
  assert.throws(() => parseScriptConfig({
    version: 1,
    scripts: [
      { id: 'dev', name: 'one', entry: 'one.sh' },
      { id: 'dev', name: 'two', entry: 'two.sh' },
    ],
  }), /重复/);
  assert.throws(() => parseScriptConfig({
    version: 1,
    scripts: [{ id: 'dev', name: 'bad', entry: '../dev.sh' }],
  }), /不能越过/);
  assert.throws(() => parseScriptConfig({
    version: 1,
    scripts: [{ id: 'dev', name: 'bad', entry: '/tmp/dev.sh' }],
  }), /相对路径/);
});

test('validates args, env, restart policy, and stop timeout', () => {
  assert.throws(() => parseScriptConfig({ version: 1, scripts: [{ id: 'dev', name: 'bad', entry: 'dev.sh', args: 'x' }] }), /args/);
  assert.throws(() => parseScriptConfig({ version: 1, scripts: [{ id: 'dev', name: 'bad', entry: 'dev.sh', env: { 'BAD-KEY': 'x' } }] }), /env/);
  assert.throws(() => parseScriptConfig({ version: 1, scripts: [{ id: 'dev', name: 'bad', entry: 'dev.sh', restart: 'sometimes' }] }), /restart/);
  assert.throws(() => parseScriptConfig({ version: 1, scripts: [{ id: 'dev', name: 'bad', entry: 'dev.sh', stopTimeoutSeconds: 0 }] }), /1\.\.60/);
});
