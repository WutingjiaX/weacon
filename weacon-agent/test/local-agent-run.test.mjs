import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash, createHmac, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { handleLocalChatsBroker } from '../dist/local-chats/broker.js';
import { atomicJson, configureHome, fingerprint, homeRegistrations, localChatsRoot, locatorFile, readLocator, saveLocator } from '../dist/local-chats/store.js';
import { localChatAction } from '../dist/local-chats/actions.js';
import { publishLocalControl } from '../dist/local-control.js';

test('local Agent uses explicit plugin identity and registers the existing native Chat after restart', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'weacon-local-agent-test-'));
  const oldEnv = { HOME: process.env.HOME, TMPDIR: process.env.TMPDIR, WEACON_URL: process.env.WEACON_URL, WEACON_AUTH: process.env.WEACON_AUTH };
  t.after(async () => {
    for (const [name, value] of Object.entries(oldEnv)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    await fs.rm(root, { recursive: true, force: true });
  });
  const providerHome = path.join(root, 'codex');
  const temporary = path.join(root, 'tmp');
  await fs.mkdir(providerHome);
  await fs.mkdir(temporary);
  process.env.HOME = root;
  process.env.TMPDIR = temporary;
  process.env.WEACON_AUTH = 'test-platform-binding';
  const calls = [];
  let mayRun = true;
  let hide = false;
  let losePrepare = true;
  let receipt;
  const ref = { scope: 'team', teamId: 3, agentId: 42 };
  const chatId = randomUUID();
  const taskId = randomUUID();
  const folderId = randomUUID();
  const platform = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks));
    calls.push({ url: req.url, auth: req.headers.authorization, body });
    res.setHeader('content-type', 'application/json');
    if (body.operation === 'list') {
      res.end(JSON.stringify({ ok: true, agents: [{ ...ref, name: '测试 Agent', runnable: true }] }));
    } else if (body.operation === 'get') {
      res.end(JSON.stringify({ ok: true, agent: { scope: ref.scope, id: ref.agentId, teamId: ref.teamId,
        globalId: 52, name: '测试 Agent', version: 'team:4', revision: 4, agentsMd: 'Read the local assets.', skills: [],
        files: [{ path: 'skills/demo/SKILL.md', content: 'Test skill' }, { path: 'data/sample.bin', encoding: 'base64', content: 'AAH/' }] } }));
    } else if (body.operation === 'check') {
      if (mayRun) res.end(JSON.stringify({ ok: true, agent: { ...ref, globalId: 52 } }));
      else {
        res.statusCode = 403;
        res.end(JSON.stringify({ ok: false, code: 'TEAM_ACCESS_REVOKED', error: '团队访问已撤销' }));
      }
    } else if (body.operation === 'prepare') {
      receipt ??= { ok: true, activationId: randomUUID(), requestId: body.requestId, state: 'pending_native' };
      assert.equal(receipt.requestId, body.requestId, 'lost receipt retries same request ID');
      if (losePrepare) { losePrepare = false; res.destroy(); return; }
      res.end(JSON.stringify(receipt));
    } else if (body.operation === 'attach') {
      receipt = { ...receipt, state: 'attached', chatId, taskId, folderId, chatUrl: `/weacon/tasks?task=${taskId}&chat=${chatId}` };
      res.end(JSON.stringify(receipt));
    } else if (body.operation === 'status') {
      res.end(JSON.stringify(hide ? { ...receipt, state: 'failed', code: 'LOCAL_CHAT_NOT_REGISTERED' } : receipt));
    } else res.end(JSON.stringify({ ok: false }));
  }).listen(0, '127.0.0.1');
  t.after(() => platform.close());
  await once(platform, 'listening');
  process.env.WEACON_URL = `http://127.0.0.1:${platform.address().port}/weacon`;
  const broker = http.createServer((req, res) => handleLocalChatsBroker(req, res, async () => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    return Buffer.concat(chunks).toString();
  })).listen(0, '127.0.0.1');
  t.after(() => broker.close());
  await once(broker, 'listening');
  const control = publishLocalControl(broker.address().port, undefined, fingerprint());
  configureHome('codex', providerHome, true);
  const registration = homeRegistrations()[0];
  const sessionId = randomUUID();
  const session = Buffer.from(JSON.stringify({ bindingFingerprint: fingerprint(), provider: registration.provider,
    providerHomeKey: registration.providerHomeKey, sessionId, issuedAt: Date.now(), cwd: root })).toString('base64url');
  const sessionProof = `${session}.${createHmac('sha256', control.token).update(session).digest('base64url')}`;
  const locatorId = createHash('sha256').update(JSON.stringify([fingerprint(), registration.provider, registration.providerHomeKey, sessionId])).digest('hex');
  const invoke = async (operation, options = {}) => {
    const response = await fetch(`${control.url}/internal/local-chats/agent`, { method: 'POST',
      headers: { authorization: `Bearer ${control.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ operation, sessionProof, ...options }) });
    return response.json();
  };

  assert.equal((await invoke('list', { sessionProof: 'made-up' })).ok, false);
  assert.equal(calls.length, 0);
  const { stdout } = await promisify(execFile)(process.execPath, [fileURLToPath(new URL('../dist/cli.js', import.meta.url)),
    'local-chats', 'agent', 'list', '--session-proof', sessionProof]);
  assert.deepEqual(JSON.parse(stdout).agents, [{ ...ref, name: '测试 Agent', runnable: true }]);
  const unknown = await invoke('start', { agentRef: ref });
  assert.equal(unknown.code, 'LOCAL_AGENT_PLATFORM_UNAVAILABLE');
  assert.equal(unknown.entrypoint, undefined, 'a lost response must not allow execution');
  const started = await invoke('start', { agentRef: ref });
  assert.equal(started.state, 'pending_native');
  assert.equal(started.activationId, receipt.activationId);
  assert.equal(started.chatId, undefined);
  assert.equal(await fs.readFile(started.entrypoint, 'utf8'), 'Read the local assets.');
  assert.equal(await fs.readFile(path.join(started.directory, 'skills/demo/SKILL.md'), 'utf8'), 'Test skill');
  assert.deepEqual(await fs.readFile(path.join(started.directory, 'data/sample.bin')), Buffer.from([0, 1, 255]));
  assert.equal((await fs.stat(started.directory)).mode & 0o777, 0o700);
  assert.equal((await fs.stat(started.entrypoint)).mode & 0o777, 0o600);
  assert.equal((await invoke('start', { agentRef: ref })).entrypoint, started.entrypoint);
  assert.equal((await invoke('start', { agentRef: { ...ref, agentId: 43 } })).code, 'LOCAL_AGENT_ALREADY_SELECTED');
  assert.equal((await invoke('read', { resource: { path: 'data/sample.bin' } })).content, 'AAH/');
  assert.equal((await invoke('read', { resource: { path: '../installation.json' } })).ok, false);
  await fs.unlink(path.join(started.directory, 'skills/demo/SKILL.md'));
  const restored = await invoke('start', { agentRef: ref });
  assert.notEqual(restored.directory, started.directory);
  assert.equal(await fs.readFile(path.join(restored.directory, 'skills/demo/SKILL.md'), 'utf8'), 'Test skill');

  const queue = path.join(localChatsRoot(), 'queue');
  await fs.mkdir(queue);
  for (let batch = 0; batch < 100; batch++) {
    await Promise.all(Array.from({ length: 100 }, (_, index) => fs.writeFile(path.join(queue, `filler-${batch}-${index}`), '')));
  }
  const native = path.join(providerHome, 'sessions', '2026', `rollout-${sessionId}.jsonl`);
  await fs.mkdir(path.dirname(native), { recursive: true });
  await fs.writeFile(native, [
    { type: 'session_meta', payload: { id: sessionId, cwd: root, source: 'cli' } },
    { type: 'event_msg', payload: { type: 'user_message', message: 'Run the selected Agent' } },
  ].map((row) => JSON.stringify(row)).join('\n') + '\n');

  const restarted = await import(`../dist/local-chats/agent-run.js?restart=${randomUUID()}`);
  const runPath = path.join(localChatsRoot(), 'agent-activations', fingerprint(), `${locatorId}.json`);
  const rename = fsSync.renameSync;
  let durableAttachments = 0;
  let locatorWriteFailed = false;
  const monitor = t.mock.method(fsSync, 'renameSync', (source, target) => {
    if (target === locatorFile(locatorId) && !locatorWriteFailed && JSON.parse(fsSync.readFileSync(source, 'utf8')).chatId === chatId) {
      locatorWriteFailed = true;
      throw new Error('injected locator publish failure after the Platform committed');
    }
    if (target === runPath && JSON.parse(fsSync.readFileSync(source, 'utf8')).receipt?.state === 'attached') {
      assert.equal(readLocator(locatorId).chatId, chatId, 'persist the history locator before committing an attached receipt');
      durableAttachments += 1;
    }
    return rename(source, target);
  });
  await restarted.drainLocalAgentRuns();
  assert.equal(locatorWriteFailed, true);
  assert.equal(receipt.state, 'attached');
  assert.equal(JSON.parse(await fs.readFile(runPath, 'utf8')).receipt.state, 'pending_native');
  const retryTime = Date.now() + 5000;
  const clock = t.mock.method(Date, 'now', () => retryTime);
  try {
    const retryWorker = await import(`../dist/local-chats/agent-run.js?retry=${randomUUID()}`);
    await retryWorker.drainLocalAgentRuns();
    await retryWorker.drainLocalAgentRuns();
  } finally { clock.mock.restore(); }
  monitor.mock.restore();
  assert.equal(durableAttachments, 1);
  const completed = await invoke('status');
  assert.equal(completed.state, 'attached');
  assert.equal(completed.chatId, chatId);
  assert.equal(completed.chatUrl, `${process.env.WEACON_URL}/tasks?task=${taskId}&chat=${chatId}`);
  assert.equal(completed.entrypoint, undefined);
  const [attachment, replay, ...extraAttachments] = calls.filter((call) => call.body.operation === 'attach');
  assert.ok(replay);
  assert.equal(extraAttachments.length, 0);
  assert.deepEqual(attachment.body, replay.body, 'retry the exact immutable attachment event');
  assert.equal(attachment.url, '/weacon/api/agents/local-chats/activations');
  assert.equal(attachment.auth, 'Bearer test-platform-binding');
  assert.equal(attachment.body.event.locatorId, locatorId);
  assert.equal(attachment.body.event.firstQuery, 'Run the selected Agent');
  assert.equal(readLocator(locatorId).folderId, folderId);
  const { chatId: _chat, taskId: _task, folderId: _folder, ...unlinked } = readLocator(locatorId);
  // An in-flight observer may still hold the locator it loaded before attachment.
  saveLocator({ ...unlinked, sequence: 0 });
  assert.equal(readLocator(locatorId).chatId, chatId);
  assert.equal(readLocator(locatorId).sequence, unlinked.sequence);
  // Recreate the old crash window as it was persisted, bypassing the new merge.
  atomicJson(locatorFile(locatorId), unlinked);
  const historyRequest = { chatId, taskId, sessionId, operation: 'history', localSession: { locatorId } };
  assert.equal((await localChatAction('task-chat-send-codex', historyRequest)).ok, false);
  const afterCrash = await import(`../dist/local-chats/agent-run.js?repair=${randomUUID()}`);
  const beforeRepair = calls.length;
  await afterCrash.drainLocalAgentRuns();
  assert.equal(readLocator(locatorId).chatId, chatId);
  assert.equal((await localChatAction('task-chat-send-codex', historyRequest)).ok, true);
  assert.equal(calls.length, beforeRepair, 'a persisted attached receipt repairs the local locator without creating or binding another Chat');
  mayRun = false;
  assert.equal((await invoke('start', { agentRef: ref })).code, 'TEAM_ACCESS_REVOKED');
  hide = true;
  assert.equal((await invoke('status')).ok, false, 'status must recheck the platform after hiding the Chat');
});
