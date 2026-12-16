import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { BotContextClient, runBotContextDownloads } from '../dist/bot-context-client.js';
const exec = promisify(execFile);
const cli = new URL('../dist/cli.js', import.meta.url).pathname;

async function fixture(t) {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'bot-grep-cli-'));
  const searchId = randomUUID(), snapshotId = randomUUID(), calls = [];
  const bytes = Buffer.from('{"type":"message","message":{"role":"assistant","content":"压缩历史"}}\n');
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const descriptor = { ok: true, exportId: snapshotId, chatId: 'chat-history-native', taskId: 'task-history-native', provider: 'pi',
    sessionId: 'session-history-native', status: 'ready', byteSize: bytes.length, sha256, snapshotAt: '2026-11-17T08:00:00Z' };
  let started = false;
  const server = http.createServer(async (req, res) => {
    const chunks = []; for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks)); calls.push(body);
    assert.equal(req.headers.authorization, 'Bearer scoped-token');
    const json = value => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(value)); };
    if (body.operation === 'scope') return json({ ok: true, taskId: 'task-current', chatId: 'chat-current', turnId: 'turn-current', workspace });
    if (body.operation === 'grep-init') { started = true; return json({ ok: true, searchId, status: 'running' }); }
    if (body.operation === 'grep-status') return json({ ok: true, searchId, status: started ? 'completed' : 'running' });
    if (body.operation === 'grep-results') return json({ ok: true, searchId, status: 'completed', coverage: { scannedSessions: 1 },
      hits: [{ sessionId: descriptor.sessionId, provider: 'pi', chatId: descriptor.chatId, snippet: '压缩历史', snapshotId, snapshotAt: descriptor.snapshotAt }] });
    if (body.operation === 'grep-cleanup') return json({ ok: true, searchId, status: 'cancelled' });
    if (body.operation === 'export-init') {
      assert.equal(body.sessionId, descriptor.sessionId); assert.equal(body.provider, 'pi'); assert.equal(body.snapshotId, snapshotId);
      return json(descriptor);
    }
    if (body.operation === 'export-status') return json(descriptor);
    if (body.operation === 'export-cleanup') return json({ ok: true });
    if (body.operation === 'export-file') {
      res.writeHead(200, { 'content-type': 'application/x-ndjson', 'x-weacon-session-sha256': sha256, 'x-weacon-session-bytes': String(bytes.length) }); return res.end(bytes);
    }
    json({ ok: false, error: 'unexpected operation' });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); fs.rmSync(workspace, { recursive: true, force: true }); });
  const origin = `http://127.0.0.1:${server.address().port}`;
  return { calls, descriptor, bytes, searchId, snapshotId, client: new BotContextClient({ url: `${origin}/internal/bot-context`, token: 'scoped-token' }),
    env: { ...process.env, WEACON_AGENT_LOCAL_URL: origin, WEACON_TASK_CONTEXT_TOKEN: 'scoped-token' } };
}

test('real grep CLI serializes repeat patterns/options and supports follow-up and cleanup', async t => {
  const f = await fixture(t);
  const run = args => exec(process.execPath, [cli, 'bot-context', 'grep', ...args, '--json'], { env: f.env });
  const result = JSON.parse((await run(['--pattern', '压缩', '--pattern', 'metadata', '--match', 'all', '--role', 'assistant', '--ignore-case', '--limit', '7'])).stdout);
  assert.equal(result.hits[0].snippet, '压缩历史');
  const request = f.calls.find(c => c.operation === 'grep-init');
  assert.deepEqual(request.patterns, ['压缩', 'metadata']); assert.equal(request.match, 'all'); assert.equal(request.role, 'assistant');
  assert.equal(request.ignoreCase, true); assert.equal(request.limit, 7);
  const follow = JSON.parse((await run(['--search-id', f.searchId])).stdout);
  assert.equal(follow.searchId, f.searchId);
  assert.equal(f.calls.filter(c => c.operation === 'grep-init').length, 1);
  assert.equal(JSON.parse((await run(['--search-id', f.searchId, '--cleanup'])).stdout).status, 'cancelled');
});

test('wait deadline returns a resumable ID and Session ID download validates and saves the selected snapshot', async t => {
  const f = await fixture(t);
  assert.equal((await f.client.grep({ searchId: f.searchId }, 0)).status, 'running');
  await assert.rejects(f.client.grep({}, -1), /wait-ms/);
  const result = await runBotContextDownloads(f.client, [], 1, { sessionId: f.descriptor.sessionId, provider: 'pi', snapshotId: f.snapshotId });
  assert.equal(result.failed, 0); assert.equal(result.items[0].chatId, f.descriptor.chatId);
  assert.equal(result.items[0].sessionId, f.descriptor.sessionId);
  assert.deepEqual(fs.readFileSync(result.items[0].path), f.bytes);
  assert.equal(result.items[0].sha256, f.descriptor.sha256);
  assert.equal(fs.statSync(result.items[0].path).mode & 0o777, 0o600);
  assert.equal(f.calls.filter(c => c.operation === 'export-cleanup').length, 0, 'search retains snapshots for later reads and continuation');
});
