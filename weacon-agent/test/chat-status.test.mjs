import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { startServer } from '../dist/server.js';
import { CHAT_STATUSES, validateChatStatusInput } from '../dist/chat-status.js';
import { clearTaskContexts, taskContextEnv } from '../dist/task-context.js';

function cli(args, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['dist/cli.js', 'chat', 'status', ...args], {
      cwd: path.resolve(import.meta.dirname, '..'), env, stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '', stderr = '';
    child.stdout.on('data', (value) => { stdout += value; });
    child.stderr.on('data', (value) => { stderr += value; });
    child.on('error', reject);
    child.on('exit', (code) => resolve({ code, stdout, stderr }));
  });
}

test('accepts only the six business statuses and rejects invalid identities', () => {
  for (const status of CHAT_STATUSES) assert.equal(validateChatStatusInput({ chatId: 'chat-1', status }).status, status);
  for (const status of [null, '', 'running', 'failed', 'DONE', 1]) {
    assert.throws(() => validateChatStatusInput({ chatId: 'chat-1', status }), /status must/);
  }
  for (const chatId of ['', '../task', 'x?status=done', {}, 'a'.repeat(65)]) {
    assert.throws(() => validateChatStatusInput({ chatId, status: 'done' }), /Chat ID/);
  }
});

test('CLI and broker use trusted Task context, preserve errors and reject expired/cross-chat tokens', async (t) => {
  const previous = Object.fromEntries(['HOME', 'WEACON_URL', 'WEACON_AUTH', 'WEACON_AGENT_LOCAL_URL'].map((name) => [name, process.env[name]]));
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'weacon-status-'));
  process.env.HOME = home;
  process.env.WEACON_AUTH = 'machine-secret';
  const received = [];
  let platformStatus = 200;
  const platform = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString());
    received.push({ url: req.url, method: req.method, auth: req.headers.authorization, body });
    res.writeHead(platformStatus, { 'content-type': 'application/json' });
    res.end(JSON.stringify(platformStatus === 200
      ? { ok: true, chatId: 'chat-1', status: body.status }
      : { ok: false, error: 'chat belongs to another Task' }));
  });
  await new Promise((resolve) => platform.listen(0, '127.0.0.1', resolve));
  process.env.WEACON_URL = `http://127.0.0.1:${platform.address().port}/weacon`;
  const agent = await startServer(0);
  process.env.WEACON_AGENT_LOCAL_URL = `http://127.0.0.1:${agent.port}`;
  t.after(async () => {
    await agent.close();
    await new Promise((resolve) => platform.close(resolve));
    clearTaskContexts();
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
    fs.rmSync(home, { recursive: true, force: true });
  });
  for (const provider of ['claude-code', 'codex', 'traex', 'pi']) {
    const env = { ...process.env, ...taskContextEnv('task-1', provider), WEACON_AUTH: '' };
    const result = await cli(['--chat-id', 'chat-1', '--status', 'in_review', '--json'], env);
    assert.equal(result.code, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), { ok: true, chatId: 'chat-1', status: 'in_review' });
    const request = received.at(-1);
    assert.equal(request.url, '/weacon/api/agents/chats/chat-1/status');
    assert.equal(request.method, 'PATCH');
    assert.equal(request.auth, 'Bearer machine-secret');
    assert.equal(request.body.taskId, 'task-1');
    assert.equal(request.body.provider, provider);
    assert.equal(request.body.ownerSsoId, undefined);
  }
  const contextEnv = taskContextEnv('task-1', 'codex', 'chat-1');
  const crossChat = await cli(['--chat-id', 'chat-other', '--status', 'done', '--json'], { ...process.env, ...contextEnv });
  assert.equal(crossChat.code, 1);
  assert.match(crossChat.stderr, /does not match/);
  assert.equal(received.length, 4);

  platformStatus = 403;
  const denied = await cli(['--chat-id', 'chat-1', '--status', 'done', '--json'], { ...process.env, ...contextEnv });
  assert.equal(denied.code, 1);
  assert.equal(denied.stdout, '');
  assert.match(denied.stderr, /another Task/);

  const invalid = await fetch(`${process.env.WEACON_AGENT_LOCAL_URL}/internal/chat-status`, {
    method: 'PATCH', headers: { authorization: `Bearer ${contextEnv.WEACON_TASK_CONTEXT_TOKEN}` }, body: '{broken',
  });
  assert.equal(invalid.status, 400);
  clearTaskContexts();
  const expired = await cli(['--chat-id', 'chat-1', '--status', 'done', '--json'], { ...process.env, ...contextEnv });
  assert.equal(expired.code, 1);
  assert.match(expired.stderr, /invalid task context/);
});

test('CLI does not update outside Weacon or accept arbitrary status values', async () => {
  const env = { ...process.env, WEACON_AGENT_LOCAL_URL: '', WEACON_TASK_CONTEXT_TOKEN: '' };
  const outside = await cli(['--chat-id', 'chat-1', '--status', 'done'], env);
  assert.equal(outside.code, 1);
  assert.match(outside.stderr, /inside a Weacon Task chat/);
  const invalid = await cli(['--chat-id', 'chat-1', '--status', 'running'], env);
  assert.equal(invalid.code, 1);
  assert.match(invalid.stderr, /status must be one of/);
});
