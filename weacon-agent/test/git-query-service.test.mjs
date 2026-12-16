import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { GitQueryService } from '../dist/actions/git-query-service.js';
import { GitCommandScheduler } from '../dist/actions/git-command-scheduler.js';

const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'weacon-git-worker-'));
const worker = path.join(directory, 'worker.mjs');
fs.writeFileSync(worker, `
import { spawn } from 'node:child_process';
import fs from 'node:fs';
let count = 0;
process.on('message', ({ id, payload }) => {
  count++;
  if (payload.operation === 'crash') process.exit(1);
  if (payload.pidFile) {
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)']);
    fs.writeFileSync(payload.pidFile, String(child.pid));
  }
  if (payload.operation === 'hang') {
    if (payload.readyFile) fs.writeFileSync(payload.readyFile, String(process.pid));
    while (true) {}
  }
  setTimeout(() => process.send({ id, result: { ok: true, type: 'task-git', result: { count } } }), 100);
});
`);
const workerUrl = pathToFileURL(worker);
test.after(() => fs.rmSync(directory, { recursive: true, force: true }));

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function waitFor(check) {
  for (let index = 0; index < 200; index++) {
    if (await check()) return;
    await delay(10);
  }
  assert.fail('condition was not met');
}

test('duplicate queries share work and overload is rejected without starting more workers', async (t) => {
  const service = new GitQueryService(workerUrl, 2_000, 1);
  t.after(() => service.close());
  const first = service.run({ taskId: 'task', operation: 'status', repos: ['repo'] });
  const duplicate = service.run({ repos: ['repo'], operation: 'status', taskId: 'task' });
  assert.equal(first, duplicate);
  const overloaded = await service.run({ operation: 'commits', taskId: 'task', repo: 'repo' });
  assert.equal(overloaded.ok, false);
  assert.match(overloaded.error, /busy/);
  assert.equal((await first).result.count, 1);
  assert.equal((await service.run({ operation: 'commits' })).result.count, 2);
});

test('blocked query process leaves parent HTTP responsive, times out and can restart', async (t) => {
  const service = new GitQueryService(workerUrl, 1_000);
  const readyFile = path.join(directory, 'ready');
  const pidFile = path.join(directory, 'descendant');
  t.after(() => service.close());
  const server = http.createServer((_req, res) => res.end('healthy'));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const pending = service.run({ operation: 'hang', readyFile, pidFile });
  await waitFor(() => fs.existsSync(readyFile));
  const start = Date.now();
  const response = await new Promise((resolve, reject) => {
    http.get(`http://127.0.0.1:${server.address().port}/health`, (res) => {
      res.resume();
      res.on('end', () => resolve(res.statusCode));
    }).on('error', reject);
  });
  assert.equal(response, 200);
  assert.ok(Date.now() - start < 500);
  const result = await pending;
  assert.equal(result.ok, false);
  assert.match(result.error, /timed out/);
  if (process.platform !== 'win32') {
    const pid = Number(fs.readFileSync(pidFile, 'utf8'));
    await waitFor(() => {
      try {
        process.kill(pid, 0);
        return process.platform === 'linux' && /\) Z /.test(fs.readFileSync(`/proc/${pid}/stat`, 'utf8'));
      } catch { return true; }
    });
  }
  await waitFor(async () => (await service.run({ operation: 'status' })).ok);
});

test('worker crash and shutdown settle queries rather than hanging callers', async (t) => {
  const service = new GitQueryService(workerUrl, 2_000);
  t.after(() => service.close());
  const crash = await service.run({ operation: 'crash' });
  assert.equal(crash.ok, false);
  assert.match(crash.error, /exited|disconnected/);
  await waitFor(async () => (await service.run({ operation: 'status' })).ok);
  const pending = service.run({ operation: 'hang' });
  service.close();
  assert.match((await pending).error, /shutting down/);
  assert.match((await service.run({ operation: 'status' })).error, /shutting down/);
});

test('all queries share a Git concurrency limit and coalesce status across operations', async () => {
  const scheduler = new GitCommandScheduler(2, 2);
  let active = 0;
  let peak = 0;
  let scans = 0;
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const execute = async () => {
    scans++;
    active++;
    peak = Math.max(peak, active);
    await gate;
    active--;
    return { output: '', truncated: false };
  };
  const first = scheduler.status('/repo', execute);
  assert.equal(scheduler.status('/repo', execute), first);
  const jobs = [first, scheduler.run(execute), scheduler.run(execute), scheduler.run(execute)];
  await assert.rejects(scheduler.run(execute), /busy/);
  release();
  await Promise.all(jobs);
  assert.equal(peak, 2);
  assert.equal(scans, 4);
  await scheduler.status('/repo', execute);
  assert.equal(scans, 5, 'completed scans must not hide subsequent edits');
  await assert.rejects(scheduler.run(async () => { throw new Error('failed'); }), /failed/);
  await scheduler.run(execute);
});
