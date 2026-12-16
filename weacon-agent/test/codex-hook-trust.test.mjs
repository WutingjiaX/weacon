import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { CodexGlobalHookTrust } from '../dist/codex-hook-trust.js';
import { AppServerResponseError } from '../dist/app-server-response-error.js';
import { CodexAppServerManager } from '../dist/codex-app-server.js';

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'weacon-global-hooks-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const shared = path.join(root, 'global');
  const home = path.join(root, 'task');
  fs.mkdirSync(shared); fs.mkdirSync(home);
  for (const name of ['config.toml', 'hooks.json']) {
    fs.writeFileSync(path.join(shared, name), '');
    fs.symlinkSync(path.join(shared, name), path.join(home, name));
  }
  const configFile = path.join(shared, 'config.toml');
  const hook = {
    key: `${path.join(home, 'hooks.json')}:session_start:0:0`, source: 'user',
    sourcePath: path.join(home, 'hooks.json'), enabled: true, isManaged: false,
    trustStatus: 'untrusted', currentHash: `sha256:${'a'.repeat(64)}`,
  };
  return { root, shared, home, configFile, hook, states: {} };
}

function server(f, hooks, onWrite = () => {}) {
  const calls = [];
  const rpc = async (method, params) => {
    calls.push({ method, params });
    if (method === 'hooks/list') return { data: [{ hooks }] };
    if (method === 'config/read') return { layers: [{ name: { type: 'user', file: f.configFile }, version: 'version-1', disabledReason: null, config: { hooks: { state: f.states } } }] };
    assert.equal(method, 'config/batchWrite');
    await onWrite(params);
    for (const edit of params.edits) {
      const hook = hooks.find(h => edit.keyPath.startsWith(`hooks.state.${JSON.stringify(h.key)}.`));
      const field = edit.keyPath.endsWith('.enabled') ? 'enabled' : 'trusted_hash';
      if (field === 'enabled') hook.enabled = edit.value;
      else hook.trustStatus = 'trusted';
      f.states[hook.key] = { ...f.states[hook.key], [field]: edit.value };
    }
    return { status: 'ok' };
  };
  return { rpc, calls };
}

test('trusts inherited global file and inline hooks, preserves disabled and other sources', async t => {
  const f = fixture(t);
  const project = path.join(f.root, 'project.json'); fs.writeFileSync(project, '{}');
  const missing = path.join(f.root, 'missing.json');
  const inline = { ...f.hook, key: 'inline.with.dots:session_start:0:0', sourcePath: f.configFile, trustStatus: 'modified' };
  const hooks = [f.hook, inline,
    { ...f.hook, key: 'disabled', enabled: false },
    { ...f.hook, key: 'trusted', trustStatus: 'trusted' },
    { ...f.hook, key: 'managed', isManaged: true },
    { ...f.hook, key: 'project', source: 'project', sourcePath: project },
    { ...f.hook, key: 'plugin', source: 'plugin', sourcePath: project },
    { ...f.hook, key: 'foreign-user', sourcePath: project },
    { ...f.hook, key: 'missing-source', sourcePath: missing }];
  const app = server(f, hooks);
  const trust = new CodexGlobalHookTrust();
  await trust.ensure(app.rpc, f.home, f.root, f.shared);
  const write = app.calls.find(c => c.method === 'config/batchWrite').params;
  assert.deepEqual(write, {
    filePath: f.configFile, expectedVersion: 'version-1', reloadUserConfig: true,
    edits: [f.hook, inline].map(h => ({ keyPath: `hooks.state.${JSON.stringify(h.key)}.trusted_hash`, value: h.currentHash, mergeStrategy: 'upsert' })),
  });
  assert.deepEqual(app.calls[0].params, { cwds: [f.root] });
  await trust.ensure(app.rpc, f.home, f.root, f.shared);
  assert.equal(app.calls.filter(c => c.method === 'config/batchWrite').length, 1);
});

test('does not mutate independent homes or query absent global config', async t => {
  const f = fixture(t);
  fs.unlinkSync(path.join(f.home, 'config.toml'));
  fs.writeFileSync(path.join(f.home, 'config.toml'), '');
  await new CodexGlobalHookTrust().ensure(assert.fail, f.home, f.root, f.shared);
  fs.unlinkSync(f.configFile);
  await new CodexGlobalHookTrust().ensure(assert.fail, f.home, f.root, f.shared);
});

test('old Codex without hooks/list stays usable and probes only once', async t => {
  const f = fixture(t);
  for (const error of [new AppServerResponseError('Method not found', -32601), new AppServerResponseError('unknown variant `hooks/list`, expected `thread/start`', -32600)]) {
    const trust = new CodexGlobalHookTrust(); let calls = 0;
    const rpc = async () => { calls++; throw error; };
    await trust.ensure(rpc, f.home, f.root, f.shared);
    await trust.ensure(rpc, f.home, f.root, f.shared);
    assert.equal(calls, 1);
  }
});

test('retries config version conflicts and grants trust to updated definitions', async t => {
  const f = fixture(t); let attempts = 0;
  const app = server(f, [f.hook], () => {
    if (++attempts === 1) {
      f.hook.currentHash = `sha256:${'b'.repeat(64)}`;
      throw new AppServerResponseError('configuration version mismatch');
    }
  });
  await new CodexGlobalHookTrust().ensure(app.rpc, f.home, f.root, f.shared);
  assert.equal(attempts, 2);
  assert.equal(app.calls.filter(c => c.method === 'config/batchWrite')[1].params.edits[0].value, f.hook.currentHash);
});

test('permission and transport errors propagate, and the write queue recovers', async t => {
  const f = fixture(t);
  const trust = new CodexGlobalHookTrust();
  await assert.rejects(trust.ensure(async () => { throw new Error('transport closed'); }, f.home, f.root, f.shared), /transport closed/);
  const failed = server(f, [f.hook], () => { throw new AppServerResponseError('permission denied'); });
  await assert.rejects(trust.ensure(failed.rpc, f.home, f.root, f.shared), /permission denied/);
  const app = server(f, [f.hook]);
  await trust.ensure(app.rpc, f.home, f.root, f.shared);
  assert.equal(f.hook.trustStatus, 'trusted');
});

test('serializes writes to a shared config across concurrent task managers', async t => {
  const f = fixture(t); let active = 0; let peak = 0;
  const onWrite = async () => {
    peak = Math.max(peak, ++active);
    await new Promise(resolve => setTimeout(resolve, 10)); active--;
  };
  const first = server(f, [{ ...f.hook, key: 'first' }], onWrite);
  const second = server(f, [{ ...f.hook, key: 'second' }], onWrite);
  await Promise.all([first, second].map(app => new CodexGlobalHookTrust().ensure(app.rpc, f.home, f.root, f.shared)));
  assert.equal(peak, 1);
});

test('reloads definitions trusted elsewhere, disabled hooks and removed hooks in loaded threads', async t => {
  const f = fixture(t); f.hook.trustStatus = 'trusted';
  const hooks = [f.hook]; const app = server(f, hooks);
  const trust = new CodexGlobalHookTrust();
  await trust.ensure(app.rpc, f.home, f.root, f.shared);
  assert.equal(app.calls.filter(c => c.method === 'config/batchWrite').length, 0);
  f.hook.currentHash = `sha256:${'c'.repeat(64)}`;
  await trust.ensure(app.rpc, f.home, f.root, f.shared);
  f.hook.enabled = false;
  await trust.ensure(app.rpc, f.home, f.root, f.shared);
  hooks.length = 0;
  await trust.ensure(app.rpc, f.home, f.root, f.shared);
  const writes = app.calls.filter(c => c.method === 'config/batchWrite');
  assert.equal(writes.length, 3);
  assert(writes.every(c => c.params.reloadUserConfig === true && c.params.edits.length === 0));
});

test('bounds retries if another writer continually changes the config', async t => {
  const f = fixture(t);
  const app = server(f, [f.hook], () => { throw new AppServerResponseError('configuration version mismatch'); });
  await assert.rejects(new CodexGlobalHookTrust().ensure(app.rpc, f.home, f.root, f.shared), /version mismatch/);
  assert.equal(app.calls.filter(c => c.method === 'config/batchWrite').length, 3);
});

test('manager grants trust before start and resume, excludes read-only queries and ephemeral titles', async t => {
  const f = fixture(t);
  const oldHome = process.env.CODEX_HOME;
  process.env.CODEX_HOME = f.shared;
  t.after(() => { if (oldHome === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = oldHome; });
  const app = server(f, [f.hook]);
  const manager = new CodexAppServerManager(f.home);
  manager.ensureStarted = async () => {};
  manager.requestWithoutEnsure = app.rpc;
  const messages = [];
  manager.child = { stdin: { writable: true, write(line) {
    const message = JSON.parse(line); messages.push(message);
    if (['thread/start', 'thread/resume'].includes(message.method) && !message.params.ephemeral) {
      assert.equal(f.hook.trustStatus, 'trusted');
    }
    manager.handleMessage({ id: message.id, result: {} });
  } } };
  await manager.request('model/list', {});
  await manager.request('thread/start', { cwd: f.root, ephemeral: true });
  assert.equal(app.calls.length, 0);
  await manager.request('thread/start', { cwd: f.root, sandbox: 'workspace-write', approvalPolicy: 'on-request' });
  f.hook.trustStatus = 'modified'; f.hook.currentHash = `sha256:${'d'.repeat(64)}`;
  await manager.request('thread/resume', { cwd: f.root, threadId: 'persisted' });
  assert.equal(app.calls.filter(c => c.method === 'config/batchWrite').length, 2);
  assert.deepEqual(messages[2].params, { cwd: f.root, sandbox: 'workspace-write', approvalPolicy: 'on-request' });
});

test('manager preserves protocol error codes needed for old Codex compatibility', async () => {
  const manager = new CodexAppServerManager('/unused');
  const response = new Promise((resolve, reject) => {
    manager.pending.set(1, { resolve, reject, timer: setTimeout(assert.fail, 1000) });
  });
  manager.handleMessage({ id: 1, error: { code: -32601, message: 'Method not found' } });
  await assert.rejects(response, error => error instanceof AppServerResponseError && error.code === -32601);
});

function globalKey(f, hook = f.hook) {
  return path.join(f.shared, path.basename(hook.sourcePath)) + hook.key.slice(hook.sourcePath.length);
}

test('inherits global disables before trust and restores global enables after an Agent restart', async t => {
  const f = fixture(t);
  const key = globalKey(f);
  f.states[key] = { enabled: false };
  const app = server(f, [f.hook]);
  await new CodexGlobalHookTrust().ensure(app.rpc, f.home, f.root, f.shared);
  assert.equal(f.hook.enabled, false);
  assert.equal(f.hook.trustStatus, 'untrusted');
  assert.equal(f.states[key].enabled, false);
  const provenance = path.join(f.home, 'weacon-global-hook-disables.json');
  assert.deepEqual(JSON.parse(fs.readFileSync(provenance, 'utf8')), { [f.hook.key]: true });
  assert(app.calls.filter(c => c.method === 'config/batchWrite').every(c => c.params.edits.every(e => e.keyPath.endsWith('.enabled'))));
  f.states[key].enabled = true;
  await new CodexGlobalHookTrust().ensure(app.rpc, f.home, f.root, f.shared);
  assert.equal(f.hook.enabled, true);
  assert.equal(f.hook.trustStatus, 'trusted');
  assert.equal(fs.existsSync(provenance), false);
});

test('global re-enables preserve independent Task disables and other Task disables are not global policy', async t => {
  const f = fixture(t); f.hook.enabled = false;
  const key = globalKey(f); f.states[key] = { enabled: false };
  const app = server(f, [f.hook]);
  const trust = new CodexGlobalHookTrust();
  await trust.ensure(app.rpc, f.home, f.root, f.shared);
  f.states[key].enabled = true;
  await trust.ensure(app.rpc, f.home, f.root, f.shared);
  assert.equal(f.hook.enabled, false);
  assert.equal(app.calls.filter(c => c.method === 'config/batchWrite').length, 0);
  const other = path.join(f.root, 'other-task'); fs.mkdirSync(other);
  fs.symlinkSync(path.join(f.shared, 'hooks.json'), path.join(other, 'hooks.json'));
  f.states[path.join(other, 'hooks.json') + ':session_start:0:0'] = { enabled: false };
  f.hook.enabled = true;
  await trust.ensure(app.rpc, f.home, f.root, f.shared);
  assert.equal(f.hook.enabled, true);
  assert.equal(f.hook.trustStatus, 'trusted');
});

test('matches global path aliases and inline config hooks by source and position', async t => {
  const f = fixture(t);
  const alias = path.join(f.root, 'global-alias'); fs.symlinkSync(f.shared, alias, 'dir');
  f.states[path.join(alias, 'hooks.json') + ':session_start:0:0'] = { enabled: false };
  const adjacent = { ...f.hook, key: f.hook.sourcePath + ':session_start:0:1' };
  const inline = { ...f.hook, sourcePath: path.join(f.home, 'config.toml'), key: path.join(f.home, 'config.toml') + ':user_prompt_submit:0:0' };
  f.states[globalKey(f, inline)] = { enabled: false };
  const app = server(f, [f.hook, adjacent, inline]);
  await new CodexGlobalHookTrust().ensure(app.rpc, f.home, f.root, f.shared);
  assert.equal(f.hook.enabled, false);
  assert.equal(inline.enabled, false);
  assert.equal(adjacent.enabled, true);
  assert.equal(adjacent.trustStatus, 'trusted');
});

test('a config conflict rolls back inherited provenance before considering an independent disable', async t => {
  const f = fixture(t); const key = globalKey(f); f.states[key] = { enabled: false };
  let attempts = 0;
  const app = server(f, [f.hook], () => {
    if (++attempts === 1) {
      f.hook.enabled = false; // Another process independently disabled this Task.
      throw new AppServerResponseError('configuration version mismatch');
    }
  });
  const trust = new CodexGlobalHookTrust();
  await trust.ensure(app.rpc, f.home, f.root, f.shared);
  f.states[key].enabled = true;
  await trust.ensure(app.rpc, f.home, f.root, f.shared);
  assert.equal(f.hook.enabled, false);
  assert.equal(fs.existsSync(path.join(f.home, 'weacon-global-hook-disables.json')), false);
});

test('provenance survives a lost write acknowledgement and removed hooks clean it up', async t => {
  const f = fixture(t); const key = globalKey(f); f.states[key] = { enabled: false };
  const hooks = [f.hook];
  const failed = server(f, hooks, () => {
    f.hook.enabled = false; // Native write succeeded, then the transport closed.
    throw new Error('transport closed');
  });
  await assert.rejects(new CodexGlobalHookTrust().ensure(failed.rpc, f.home, f.root, f.shared), /transport closed/);
  const provenance = path.join(f.home, 'weacon-global-hook-disables.json');
  assert.equal(JSON.parse(fs.readFileSync(provenance, 'utf8'))[f.hook.key], true);
  f.states[key].enabled = true;
  const app = server(f, hooks); const trust = new CodexGlobalHookTrust();
  await trust.ensure(app.rpc, f.home, f.root, f.shared);
  assert.equal(f.hook.enabled, true);
  f.states[key].enabled = false;
  await trust.ensure(app.rpc, f.home, f.root, f.shared);
  assert.equal(fs.existsSync(provenance), true);
  hooks.length = 0;
  await trust.ensure(app.rpc, f.home, f.root, f.shared);
  assert.equal(fs.existsSync(provenance), false);
});
