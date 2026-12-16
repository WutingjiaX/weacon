import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { ActionLogWriter } from '../dist/action-log-writer.js';
import { boundedLogData } from '../dist/action-log-data.js';

const tick = () => new Promise((resolve) => setImmediate(resolve));

test('slow log storage does not delay action responses or health; history stays ordered', async () => {
  const previousHome = process.env.HOME;
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'weacon-async-log-'));
  process.env.HOME = home;
  const { startServer } = await import('../dist/server.js');
  const { flushActionLogs, readActionHistory } = await import('../dist/logger.js');
  const append = fs.promises.appendFile;
  let release;
  const disk = new Promise((resolve) => { release = resolve; });
  let writeStarted;
  const writing = new Promise((resolve) => { writeStarted = resolve; });
  fs.promises.appendFile = async (...args) => { writeStarted(); await disk; return append(...args); };
  let server;
  try {
    server = await startServer(0, { auth: 'unit-test-binding' });
    const url = `http://127.0.0.1:${server.port}`;
    const result = await fetch(`${url}/action`, {
      method: 'POST', headers: { authorization: 'Bearer unit-test-binding', 'content-type': 'application/json' },
      body: JSON.stringify({ type: 'echo', actionId: 'slow-log', payload: { text: 'ok' } }),
      signal: AbortSignal.timeout(3_000),
    });
    assert.equal(result.status, 200);
    await result.json();
    // Wait for the write to be in flight, then prove the HTTP loop still serves.
    await writing;
    const health = await fetch(`${url}/health`, { signal: AbortSignal.timeout(3_000) });
    assert.equal(health.status, 200);
    await health.json();
    release();
    assert.equal(await flushActionLogs(), true);
    assert.deepEqual((await readActionHistory('slow-log')).map((event) => event.type), ['request', 'done']);
  } finally {
    release();
    await flushActionLogs();
    fs.promises.appendFile = append;
    await server?.close();
    process.env.HOME = previousHome;
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('writer bounds active plus queued bytes and flush waiting; storage errors are isolated', async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const written = [];
  const writer = new ActionLogWriter(async (file, text) => { await gate; written.push([file, text]); }, 8);
  writer.enqueue('day-1', '1111');
  await tick();
  writer.enqueue('day-2', '2222');
  writer.enqueue('day-2', '3');
  assert.equal(writer.stats.dropped, 1);
  assert.equal(await writer.flush(10), false);
  release();
  assert.equal(await writer.flush(), true);
  assert.deepEqual(written, [['day-1', '1111'], ['day-2', '2222']]);
  const failing = new ActionLogWriter(async () => { throw new Error('disk full'); });
  failing.enqueue('file', 'request\n');
  assert.equal(await failing.flush(), true);
  assert.equal(failing.stats.failed, 1);
  failing.enqueue('file', 'response\n');
  await failing.flush();
  assert.equal(failing.stats.failed, 2);
});

test('large arrays, deep cycles and strings have bounded traversal and serialized size', () => {
  let visited = 0;
  const huge = Array.from({ length: 50_000 }, () => ({ get text() { visited++; return 'x'.repeat(8192); } }));
  const serialized = JSON.stringify(boundedLogData(huge));
  assert.ok(visited < 10);
  assert.ok(Buffer.byteLength(serialized) < 64 * 1024);
  const circular = {}; circular.self = circular;
  assert.doesNotThrow(() => JSON.stringify(boundedLogData(circular)));
});

test('history streams legacy oversized/corrupt lines without blocking the event loop', async () => {
  const previousHome = process.env.HOME;
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'weacon-log-history-'));
  process.env.HOME = home;
  const { readActionHistory } = await import('../dist/logger.js');
  try {
    assert.deepEqual(await readActionHistory('missing'), []);
    const date = new Date();
    const day = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
    const dir = path.join(home, '.weacon', 'agent-log', day);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'actions.log'), `${'x'.repeat(1024 * 1024)}\n{broken\n${JSON.stringify({
      actionId: 'history', ts: date.toISOString(), stage: 'response', data: { ok: true },
    })}\n`);
    let progressed = false;
    setImmediate(() => { progressed = true; });
    assert.deepEqual((await readActionHistory('history')).map((event) => event.type), ['done']);
    assert.equal(progressed, true);
  } finally {
    process.env.HOME = previousHome;
    fs.rmSync(home, { recursive: true, force: true });
  }
});
