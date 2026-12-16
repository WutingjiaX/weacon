import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { chatSessionTransfer } from '../dist/actions/chat-session-transfer.js';
import { cleanupSessionDownloads, sessionDownloadExport } from '../dist/actions/session-download-export.js';

function setup(t, provider = 'pi') {
  const previousHome = process.env.HOME;
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'weacon-session-download-test-'));
  process.env.HOME = home;
  t.after(() => {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    fs.rmSync(home, { recursive: true, force: true });
  });
  const scope = {
    chatId: 'chat-download-1234', taskId: 'task-download-1234',
    sessionId: '11111111-1111-4111-8111-111111111111', provider,
  };
  const subdir = provider === 'pi' ? ['pi', 'sessions'] : provider === 'claude-code'
    ? ['claude', 'projects', 'project'] : provider === 'traex'
      ? ['traex', 'cli', 'sessions', '2026', '10', '15'] : [provider, 'sessions', '2026', '10', '15'];
  const sessions = path.join(home, '.weacon', 'tasks', scope.taskId, 'sessions', ...subdir);
  fs.mkdirSync(sessions, { recursive: true });
  const name = provider === 'codex' || provider === 'traex' ? `rollout-now-${scope.sessionId}.jsonl` : `${scope.sessionId}.jsonl`;
  const source = path.join(sessions, name);
  fs.writeFileSync(source, '{"type":"session"}\n');
  const call = (operation, exportId, extra = {}) => chatSessionTransfer({ ...scope, operation, exportId, ...extra });
  return { home, scope, source, call };
}

async function ready(call, id) {
  for (let attempt = 0; attempt < 2000; attempt++) {
    const response = await call('download-status', id);
    assert.equal(response.ok, true, response.error);
    if (response.result.status !== 'preparing') {
      assert.equal(response.result.status, 'ready', response.result.error);
      return response.result;
    }
    await delay(10);
  }
  assert.fail('snapshot did not finish');
}

test('all four providers export raw bytes without changing the native file', async (t) => {
  for (const provider of ['claude-code', 'codex', 'traex', 'pi']) {
    await t.test(provider, async (t) => {
      const { source, call } = setup(t, provider);
      const original = fs.readFileSync(source);
      const id = crypto.randomUUID();
      const init = await call('download-init', id);
      assert.equal(init.ok, true, init.error);
      const state = await ready(call, id);
      assert.equal(state.sha256, crypto.createHash('sha256').update(original).digest('hex'));
      const read = await call('download-read', id, { offset: 2, length: original.length - 2 });
      assert.equal(read.ok, true, read.error);
      assert.deepEqual(Buffer.from(read.result.dataBase64, 'base64'), original.subarray(2));
      assert.deepEqual(fs.readFileSync(source), original);
      assert.equal((await call('download-cleanup', id)).ok, true);
    });
  }
});

test('a GB-sized snapshot uses bounded memory and does not block status/actions', async (t) => {
  const { source, home, call } = setup(t);
  const bytes = 1024 * 1024 * 1024 + 17;
  const fd = fs.openSync(source, 'r+');
  fs.ftruncateSync(fd, bytes);
  fs.writeSync(fd, Buffer.from('end\n'), 0, 4, bytes - 4);
  fs.closeSync(fd);
  const baseline = process.memoryUsage().rss;
  let peak = baseline;
  let ticks = 0;
  const timer = setInterval(() => { ticks++; peak = Math.max(peak, process.memoryUsage().rss); }, 5);
  t.after(() => clearInterval(timer));
  const id = crypto.randomUUID();
  const started = Date.now();
  const init = await call('download-init', id);
  assert.equal(init.ok, true, init.error);
  assert.equal(init.result.status, 'preparing');
  assert.ok(Date.now() - started < 1000, 'init must not copy or hash the file synchronously');
  const state = await ready(call, id);
  assert.equal(state.byteSize, bytes);
  assert.ok(ticks > 5, 'event loop stayed responsive');
  assert.ok(peak - baseline < 192 * 1024 * 1024, `RSS grew by ${peak - baseline} bytes`);
  // A resumed read beyond the former 64 MiB ceiling returns the exact tail.
  const tail = await call('download-read', id, { offset: bytes - 4, length: 4 });
  assert.equal(Buffer.from(tail.result.dataBase64, 'base64').toString(), 'end\n');
  fs.appendFileSync(source, 'new bytes after snapshot\n');
  assert.equal((await call('download-status', id)).result.byteSize, bytes);
  const exported = path.join(home, '.weacon', 'tmp', 'session-downloads', id);
  assert.equal(fs.statSync(path.join(exported, 'session.jsonl')).mode & 0o777, 0o600);
  assert.equal((await call('download-read', id, { offset: 0, length: 1024 * 1024 + 1 })).ok, false);
  await call('download-cleanup', id);
  assert.equal(fs.existsSync(exported), false);
});

test('isolates concurrent snapshots, rejects wrong scope, and cleans expired exports only', async (t) => {
  const { home, call } = setup(t);
  const ids = [crypto.randomUUID(), crypto.randomUUID()];
  for (const id of ids) assert.equal((await call('download-init', id)).ok, true);
  for (const id of ids) await ready(call, id);
  assert.equal((await call('download-status', ids[0], { chatId: 'another-chat-123' })).ok, false);
  assert.equal((await call('download-cleanup', ids[0], { taskId: 'another-task-123' })).ok, false);
  assert.equal((await call('download-read', ids[0], { offset: -1, length: 1 })).ok, false);
  assert.equal((await call('download-status', '../escape')).ok, false);
  await call('download-cleanup', ids[0]);
  assert.equal((await call('download-status', ids[1])).ok, true);
  const unrelated = path.join(home, '.weacon', 'tmp', 'chat-session', 'keep-me');
  fs.mkdirSync(unrelated, { recursive: true });
  cleanupSessionDownloads(Date.now() + 25 * 60 * 60 * 1000);
  assert.equal((await call('download-status', ids[1])).ok, false);
  assert.equal(fs.existsSync(unrelated), true);
});

test('cancels queued work without recreating its directory', async (t) => {
  const { home, call } = setup(t);
  const id = crypto.randomUUID();
  await call('download-init', id);
  assert.equal((await call('download-cleanup', id)).ok, true);
  await delay(30);
  assert.equal(fs.existsSync(path.join(home, '.weacon', 'tmp', 'session-downloads', id)), false);
});

test('generated bundles stay inside each managed export and are removed on cleanup, failure and expiry', async t => {
  const { home, scope } = setup(t);
  const unrelated = path.join(home, '.weacon/tmp/chat-session/keep-reference/export/session.jsonl');
  fs.mkdirSync(path.dirname(unrelated), { recursive: true }); fs.writeFileSync(unrelated, 'keep');
  const call = (id, fail = false) => (operation) => sessionDownloadExport({ ...scope, provider: 'dsh', exportId: id, operation }, target => async signal => {
    signal.throwIfAborted();
    assert.equal(target, path.join(home, '.weacon/tmp/session-downloads', id, 'session.jsonl'));
    await fs.promises.writeFile(target, 'complete-bundle', { mode: 0o600 });
    if (fail) {
      await fs.promises.writeFile(target + '.fixture.part', 'partial history');
      throw new Error('fixture export failed after writing');
    }
    return target;
  });
  const ids = [crypto.randomUUID(), crypto.randomUUID()];
  for (const id of ids) {
    const run = call(id);
    assert.equal((await run('download-init')).ok, true);
    const state = await ready((op) => run(op), id);
    assert.equal(state.format, 'dsh-bundle-v1');
    assert.equal(state.sha256, crypto.createHash('sha256').update('complete-bundle').digest('hex'));
  }
  await call(ids[0])('download-cleanup');
  assert.equal(fs.existsSync(path.join(home, '.weacon/tmp/session-downloads', ids[0])), false);
  assert.equal((await call(ids[1])('download-status')).result.status, 'ready');
  const failedId = crypto.randomUUID(), failing = call(failedId, true);
  await failing('download-init');
  let state;
  do { await delay(10); state = await failing('download-status'); } while (state.result.status === 'preparing');
  assert.equal(state.result.status, 'failed');
  assert.equal(fs.existsSync(path.join(home, '.weacon/tmp/session-downloads', failedId, 'session.jsonl')), false);
  assert.deepEqual(fs.readdirSync(path.join(home, '.weacon/tmp/session-downloads', failedId)), ['state.json']);
  cleanupSessionDownloads(Date.now() + 25 * 60 * 60 * 1000);
  assert.equal(fs.existsSync(path.join(home, '.weacon/tmp/session-downloads', ids[1])), false);
  assert.equal(fs.readFileSync(unrelated, 'utf8'), 'keep');
});

test('cancelling an active generated export aborts the writer before it can recreate files', async t => {
  const { home, scope } = setup(t);
  const id = crypto.randomUUID();
  let entered;
  const started = new Promise(resolve => { entered = resolve; });
  const call = operation => sessionDownloadExport({ ...scope, provider: 'dsh', exportId: id, operation }, target => async signal => {
    entered();
    await delay(1000, undefined, { signal });
    await fs.promises.writeFile(target, 'must-not-exist');
    return target;
  });
  await call('download-init'); await started;
  assert.equal((await call('download-cleanup')).ok, true);
  await delay(30);
  assert.equal(fs.existsSync(path.join(home, '.weacon/tmp/session-downloads', id)), false);
});

test('revoked export IDs reject a late init and preserve their scoped fence until expiry', async t => {
  const { call, home } = setup(t);
  const id = crypto.randomUUID();
  const cancelled = await call('download-cleanup', id, { revoke: true });
  assert.equal(cancelled.ok, true); assert.equal(cancelled.result.revoked, true);
  const init = await call('download-init', id);
  assert.equal(init.ok, false); assert.match(init.error, /cancelled/);
  assert.equal((await call('download-cleanup', id)).result.revoked, true, 'ordinary cleanup cannot remove a cancellation fence');
  assert.equal((await call('download-init', id)).ok, false);
  assert.equal((await call('download-cleanup', id, { revoke: true, taskId: 'task-wrong-scope' })).ok, false);
  const dir = path.join(home, '.weacon/tmp/session-downloads', id);
  assert.deepEqual(fs.readdirSync(dir), ['state.json']);
  assert.equal(fs.statSync(path.join(dir, 'state.json')).mode & 0o777, 0o600);
  cleanupSessionDownloads(Date.now() + 25 * 60 * 60 * 1000);
  assert.equal(fs.existsSync(dir), false);
});

test('revocation aborts an active export and removes byte files whose writes finish late', async t => {
  const { home, scope } = setup(t);
  const id = crypto.randomUUID();
  let release, started, wrote;
  const begun = new Promise(resolve => { started = resolve; });
  const blocked = new Promise(resolve => { release = resolve; });
  const written = new Promise(resolve => { wrote = resolve; });
  const call = operation => sessionDownloadExport({ ...scope, exportId: id, operation, revoke: true }, target => async () => {
    started(); await blocked;
    await fs.promises.writeFile(target, 'late native writer');
    wrote();
    return target;
  });
  await call('download-init'); await begun;
  assert.equal((await call('download-cleanup')).result.revoked, true);
  release();
  const dir = path.join(home, '.weacon/tmp/session-downloads', id);
  await written; await delay(0);
  assert.deepEqual(fs.readdirSync(dir), ['state.json']);
  assert.equal((await call('download-init')).ok, false);
});

test('revocation never follows an export-directory symlink when removing byte files', async t => {
  const { home, scope, call } = setup(t);
  const id = crypto.randomUUID(), outside = path.join(home, 'keep-outside');
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, 'keep.txt'), 'must survive');
  fs.writeFileSync(path.join(outside, 'state.json'), JSON.stringify({ ...scope, exportId: id, status: 'ready', expiresAt: Date.now() + 60000 }));
  const root = path.join(home, '.weacon/tmp/session-downloads');
  fs.mkdirSync(root, { recursive: true }); fs.symlinkSync(outside, path.join(root, id));
  const result = await call('download-cleanup', id, { revoke: true });
  assert.equal(result.ok, false); assert.match(result.error, /unsafe export directory/);
  assert.equal(fs.readFileSync(path.join(outside, 'keep.txt'), 'utf8'), 'must survive');
});
