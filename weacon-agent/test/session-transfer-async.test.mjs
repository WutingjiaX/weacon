import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { chatSessionTransfer } from '../dist/actions/chat-session-transfer.js';
import { copySessionSnapshot } from '../dist/actions/session-file-io.js';
import { startServer } from '../dist/server.js';

function setup(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'weacon-session-async-'));
  t.mock.method(os, 'homedir', () => home);
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const scope = { chatId: 'chat-async-source', taskId: 'task-async-source', sessionId: '11111111-1111-4111-8111-111111111111', provider: 'pi' };
  const dir = path.join(home, '.weacon', 'tasks', scope.taskId, 'sessions', 'pi', 'sessions');
  fs.mkdirSync(dir, { recursive: true });
  const source = path.join(dir, `${scope.sessionId}.jsonl`);
  fs.writeFileSync(source, '{"type":"session"}\n');
  return { home, scope, source };
}

test('1 GiB export and completion keep HTTP health responsive with bounded memory', async (t) => {
  const { home, scope, source } = setup(t);
  const byteSize = 1024 * 1024 * 1024 + 17;
  fs.truncateSync(source, byteSize);
  const handle = await startServer(0, { auth: 'unit-test-binding' });
  t.after(() => handle.close());
  const url = `http://127.0.0.1:${handle.port}`;
  await fetch(`${url}/health`).then((r) => r.json());
  let reading = false;
  const open = fs.promises.open.bind(fs.promises);
  t.mock.method(fs.promises, 'open', async (...args) => {
    const file = await open(...args);
    if (args[0] === source) reading = true;
    return file;
  });
  const stream = fs.createReadStream;
  t.mock.method(fs, 'createReadStream', (...args) => {
    reading = true;
    return stream(...args);
  });
  const copy = fs.promises.copyFile.bind(fs.promises);
  t.mock.method(fs.promises, 'copyFile', (...args) => {
    reading = true;
    return copy(...args);
  });
  async function responsive(payload) {
    reading = false;
    let complete = false;
    const baseline = process.memoryUsage().rss;
    let peak = baseline;
    const timer = setInterval(() => { peak = Math.max(peak, process.memoryUsage().rss); }, 5);
    const pending = fetch(`${url}/action`, {
      method: 'POST', headers: { authorization: 'Bearer unit-test-binding', 'content-type': 'application/json' },
      body: JSON.stringify({ type: 'chat-session-transfer', payload: { ...scope, ...payload } }),
    }).then((r) => r.json()).then((result) => { complete = true; return result; });
    try {
      for (let attempt = 0; attempt < 1000 && !reading && !complete; attempt++) await delay(5);
      assert.equal(reading, true, 'action reached async file IO');
      const started = performance.now();
      const health = await fetch(`${url}/health`, { signal: AbortSignal.timeout(1000) }).then((r) => r.json());
      assert.equal(health.ok, true);
      const latency = performance.now() - started;
      assert.ok(latency < 1000);
      t.diagnostic(`${payload.operation}: health responded in ${Math.round(latency)} ms`);
      assert.equal(complete, false, 'health responds before the large file finishes');
    } finally {
      await pending;
      clearInterval(timer);
    }
    assert.ok(peak - baseline < 192 * 1024 * 1024, `RSS grew by ${peak - baseline}`);
    const result = await pending;
    assert.equal(result.ok, true, result.error);
    return result.result;
  }
  const exported = await responsive({ operation: 'export-init' });
  assert.equal(exported.byteSize, byteSize);
  const call = (operation, extra = {}) => chatSessionTransfer({ ...scope, operation, ...extra });
  assert.equal((await call('upload-init', exported)).ok, true);
  const cache = path.join(home, '.weacon', 'tmp', 'chat-session', scope.chatId);
  await fs.promises.copyFile(path.join(cache, 'export', 'session.jsonl'), path.join(cache, 'files', 'session.jsonl.part'));
  await responsive({ operation: 'upload-complete' });
  await responsive({ operation: 'upload-complete' }); // Idempotent ready-file verification is async too.
  const feature = { featureId: '42', featureChatId: 'chat-async-feature', userName: 'Alice', sessionName: 'Large history' };
  await call('prepare-feature-sessions', feature);
  await responsive({ operation: 'materialize-feature', ...feature });
});

test('same-session completion retries and cleanup cannot overtake async work', async (t) => {
  const { home, scope } = setup(t);
  const data = Buffer.from('session bytes');
  const call = (operation, extra = {}) => chatSessionTransfer({ ...scope, operation, ...extra });
  assert.equal((await call('upload-init', { byteSize: data.length, sha256: crypto.createHash('sha256').update(data).digest('hex') })).ok, true);
  assert.equal((await call('upload-chunk', { offset: 0, dataBase64: data.toString('base64') })).ok, true);
  const results = await Promise.all([call('upload-complete'), call('upload-complete'), call('cleanup-transfer')]);
  for (const result of results) assert.equal(result.ok, true, result.error);
  assert.equal(fs.existsSync(path.join(home, '.weacon', 'tmp', 'chat-session', scope.chatId)), false);
  assert.equal((await call('export-init')).ok, true, 'cleanup releases the queue for later work');
});

test('snapshot fixes inode and byte range, and truncated copies leave no temp file', async (t) => {
  const { home, source } = setup(t);
  const original = fs.readFileSync(source);
  const open = fs.promises.open.bind(fs.promises);
  let truncate = false;
  t.mock.method(fs.promises, 'open', async (...args) => {
    const file = await open(...args);
    if (args[0] === source) {
      const stat = file.stat.bind(file);
      file.stat = async () => {
        const initial = await stat();
        if (truncate) fs.truncateSync(source, 1);
        else {
          fs.appendFileSync(source, 'later append');
          fs.renameSync(source, `${source}.old`);
          fs.writeFileSync(source, 'replacement inode');
        }
        return initial;
      };
    }
    return file;
  });
  const target = path.join(home, 'snapshot.jsonl');
  const result = await copySessionSnapshot(source, target);
  assert.deepEqual(fs.readFileSync(target), original);
  assert.equal(result.sha256, crypto.createHash('sha256').update(original).digest('hex'));
  truncate = true;
  await assert.rejects(copySessionSnapshot(source, target), /truncated/);
  assert.deepEqual(fs.readFileSync(target), original, 'failed export preserves the prior snapshot');
  assert.equal(fs.readdirSync(home).some((name) => name.endsWith('.part')), false);
  assert.equal(fs.statSync(target).mode & 0o777, 0o600);
});

test('feature copies reserve distinct names before awaiting IO', async (t) => {
  const { home, scope } = setup(t);
  const data = Buffer.from('feature bytes');
  const call = (operation, extra = {}) => chatSessionTransfer({ ...scope, operation, ...extra });
  await call('upload-init', { byteSize: data.length, sha256: crypto.createHash('sha256').update(data).digest('hex') });
  await call('upload-chunk', { offset: 0, dataBase64: data.toString('base64') });
  await call('upload-complete');
  const args = { featureId: '42', featureChatId: 'chat-async-feature', userName: 'Alice', sessionName: 'History' };
  await call('prepare-feature-sessions', args);
  // Different source chats have different queues but share a feature directory.
  const other = { ...scope, chatId: 'chat-async-other' };
  await chatSessionTransfer({ ...other, operation: 'upload-init', byteSize: data.length, sha256: crypto.createHash('sha256').update(data).digest('hex') });
  await chatSessionTransfer({ ...other, operation: 'upload-chunk', offset: 0, dataBase64: data.toString('base64') });
  await chatSessionTransfer({ ...other, operation: 'upload-complete' });
  const results = await Promise.all([call('materialize-feature', args), chatSessionTransfer({ ...other, operation: 'materialize-feature', ...args })]);
  for (const result of results) assert.equal(result.ok, true, result.error);
  assert.notEqual(results[0].result.relativePath, results[1].result.relativePath);
  await call('publish-feature-sessions', args);
  for (const result of results) {
    assert.deepEqual(fs.readFileSync(path.join(home, '.weacon', 'feature', '42', 'chat', result.result.relativePath)), data);
  }
});

test('aborting an active stream removes its temp file and preserves the prior snapshot', async (t) => {
  const { home, source } = setup(t);
  fs.truncateSync(source, 4 * 1024 * 1024);
  const target = path.join(home, 'snapshot.jsonl');
  fs.writeFileSync(target, 'previous snapshot');
  const controller = new AbortController();
  const create = fs.createWriteStream;
  t.mock.method(fs, 'createWriteStream', (...args) => {
    const stream = create(...args);
    stream.once('open', () => controller.abort());
    return stream;
  });
  await assert.rejects(copySessionSnapshot(source, target, controller.signal), { name: 'AbortError' });
  assert.equal(fs.readFileSync(target, 'utf8'), 'previous snapshot');
  assert.equal(fs.readdirSync(home).some((name) => name.endsWith('.part')), false);
});
