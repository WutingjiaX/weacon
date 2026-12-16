import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { drainLocalCompletions, localCompletionRoot } from '../dist/local-chats/completion-queue.js';
import { nativeCompletion } from '../dist/local-chats/completion.js';
import { registerLocator } from '../dist/local-chats/locator.js';
import { atomicJson, configureHome, fingerprint, homeKey, localChatsRoot, readLocator } from '../dist/local-chats/store.js';
import { wakeLocalChats } from '../dist/local-chats/runtime.js';

async function fixture(t, handler, statusHandler) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'weacon-completion-isolation-'));
  const before = { HOME: process.env.HOME, WEACON_URL: process.env.WEACON_URL, WEACON_AUTH: process.env.WEACON_AUTH };
  process.env.HOME = home; process.env.WEACON_AUTH = 'isolated-test-binding';
  const requests = [];
  const server = http.createServer(async (req, res) => {
    if (req.url.includes('/status?')) {
      if (statusHandler) statusHandler(res);
      else res.end(JSON.stringify({ ok: true, completionNotifications: 1 }));
      return;
    }
    let raw = ''; for await (const bytes of req) raw += bytes;
    const body = JSON.parse(raw); requests.push(body);
    await handler(body, res);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  process.env.WEACON_URL = `http://127.0.0.1:${server.address().port}`;
  const providerHome = path.join(home, 'codex'); fs.mkdirSync(path.join(providerHome, 'sessions'), { recursive: true });
  configureHome('codex', providerHome, true);
  t.after(async () => {
    await drainLocalCompletions();
    await new Promise((resolve) => server.close(resolve));
    for (const [key, value] of Object.entries(before)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    fs.rmSync(home, { recursive: true, force: true });
  });
  const make = (completed = false) => {
    const sessionId = randomUUID(); const timestamp = new Date().toISOString();
    const rows = [{ timestamp, type: 'session_meta', payload: { id: sessionId, cwd: home, source: 'cli' } }];
    rows.push({ timestamp, type: 'event_msg', payload: { type: 'user_message', message: 'a real user request' } });
    if (completed) rows.push({ timestamp, type: 'event_msg', payload: { type: 'task_complete', turn_id: sessionId, last_agent_message: 'completed answer' } });
    const file = path.join(providerHome, 'sessions', `rollout-${sessionId}.jsonl`);
    fs.writeFileSync(file, rows.map(JSON.stringify).join('\n') + '\n');
    return { eventId: randomUUID(), provider: 'codex', providerHome, providerHomeKey: homeKey('codex', providerHome),
      bindingFingerprint: fingerprint(), sessionId, cwd: home, event: completed ? 'Stop' : 'SessionStart',
      observedAt: new Date(Date.now() + 1000).toISOString() };
  };
  const enqueue = (record) => atomicJson(path.join(localChatsRoot(), 'queue', `${Date.now()}-${record.eventId}.json`), record);
  const queued = () => fs.existsSync(localCompletionRoot()) ? fs.readdirSync(localCompletionRoot()).filter((name) => name.endsWith('.json')) : [];
  const due = () => {
    for (const name of queued().filter((name) => /^completion-\d+-/.test(name))) {
      const job = JSON.parse(fs.readFileSync(path.join(localCompletionRoot(), name), 'utf8'));
      fs.renameSync(path.join(localCompletionRoot(), name), path.join(localCompletionRoot(), `completion-0-${job.record.eventId}.json`));
    }
  };
  return { home, providerHome, requests, make, enqueue, queued, due };
}
const acknowledge = (res) => res.end(JSON.stringify({ ok: true, chatId: 'chat', taskId: 'task', folderId: 'folder' }));

test('desktop receipts settle a queued completion with a null folder, but missing or invalid fields still retry', async (t) => {
  const receipt = { ok: true, chatId: 'chat', taskId: 'task', folderId: null };
  const invalid = [{ folderId: undefined }, { folderId: '' }, { folderId: 1 }, { taskId: '' }, { chatId: null }, { ok: false }];
  let attempt = 0;
  const f = await fixture(t, (body, res) => {
    res.end(JSON.stringify(body.completion ? { ...receipt, duplicate: true, ...invalid[attempt++] } : receipt));
  });
  f.enqueue(f.make(true));
  await wakeLocalChats();
  await drainLocalCompletions();
  const first = f.requests.find((body) => body.completion);
  assert.ok(first);
  for (let index = 0; index < invalid.length; index++) {
    assert.equal(f.queued().length, 1);
    assert.equal(readLocator(first.locatorId).lastNotifiedCompletionId, undefined);
    f.due();
    await drainLocalCompletions();
    assert.deepEqual(f.requests.at(-1), first);
  }
  assert.deepEqual(f.queued(), []);
  const locator = readLocator(first.locatorId);
  assert.equal(locator.lastNotifiedCompletionId, first.completion.id);
  assert.equal(locator.notifiedCompletionOffset, locator.completionCursor.offset);
  const count = f.requests.length;
  await drainLocalCompletions();
  assert.equal(f.requests.length, count);
});

for (const phase of ['capability', 'delivery']) test(`a slow ${phase} and persistent Bot failure never block another local session`, { timeout: 10_000 }, async (t) => {
  let release; let entered;
  const active = new Promise((resolve) => { entered = resolve; });
  const hold = (res) => {
    entered(); release = () => { if (!res.writableEnded) { res.writeHead(503); res.end('{}'); } };
  };
  let block = true;
  const f = await fixture(t, (body, res) => {
    if (body.completion) { if (block && phase === 'delivery') hold(res); else { res.writeHead(503); res.end('{}'); } }
    else acknowledge(res);
  }, phase === 'capability' ? (res) => { if (block) hold(res); else res.end(JSON.stringify({ ok: true, completionNotifications: 1 })); } : undefined);
  t.after(() => release?.());
  const first = f.make(true); f.enqueue(first);
  await wakeLocalChats(); await active;
  const firstMetadata = f.requests.find((row) => row.sessionId === first.sessionId && !row.completion);
  assert.equal(readLocator(firstMetadata.locatorId).chatId, 'chat');
  const second = f.make(); f.enqueue(second);
  let timeout;
  try {
    await Promise.race([wakeLocalChats(), new Promise((_, reject) => { timeout = setTimeout(() => reject(new Error('notification blocked metadata')), 2000); })]);
    assert.ok(f.requests.some((row) => row.sessionId === second.sessionId && !row.completion));
  } finally { clearTimeout(timeout); block = false; release?.(); }
  await drainLocalCompletions();
  assert.ok(f.queued().every((name) => name.startsWith('completion-')));
  f.due();
  const third = f.make(); f.enqueue(third);
  await wakeLocalChats(); await drainLocalCompletions();
  assert.ok(f.requests.some((row) => row.sessionId === third.sessionId && !row.completion));
  assert.ok(f.queued().some((name) => name.startsWith('completion-')));
});

test('queued completion delivery respects offline uninstall', async (t) => {
  const f = await fixture(t, (body, res) => { if (body.completion) { res.writeHead(503); res.end('{}'); } else acknowledge(res); });
  f.enqueue(f.make(true)); await wakeLocalChats(); await drainLocalCompletions();
  assert.equal(f.requests.filter((row) => row.completion).length, 1);
  configureHome('codex', f.providerHome, false); f.due();
  await drainLocalCompletions();
  assert.equal(f.requests.filter((row) => row.completion).length, 1);
  assert.equal(f.queued().length, 0);
});

test('a full completion backlog cannot consume Hook capacity or lose its unread native completion', async (t) => {
  const f = await fixture(t, (_body, res) => acknowledge(res));
  fs.mkdirSync(localCompletionRoot(), { recursive: true, mode: 0o700 });
  for (let index = 0; index < 10_000; index++) {
    fs.writeFileSync(path.join(localCompletionRoot(), `completion-9999999999999-00000000-0000-4000-8000-${String(index).padStart(12, '0')}.json`), '');
  }
  const record = f.make(true); f.enqueue(record);
  await wakeLocalChats(); await drainLocalCompletions();
  const metadata = f.requests.find((body) => body.sessionId === record.sessionId);
  assert.ok(metadata && !metadata.completion);
  assert.equal(fs.readdirSync(path.join(localChatsRoot(), 'queue')).length, 0, 'ordinary Hook queue keeps its full capacity');
  assert.equal(readLocator(metadata.locatorId).completionCursor.more, true);
  assert.equal(f.requests.filter((body) => body.completion).length, 0);
  fs.rmSync(localCompletionRoot(), { recursive: true });
  await wakeLocalChats(); await drainLocalCompletions();
  assert.equal(f.requests.filter((body) => body.completion).length, 1, 'the preserved native cursor retries once capacity returns');
  assert.equal(readLocator(metadata.locatorId).completionCursor.more, false);
});

test('unavailable notification storage never prevents metadata acknowledgement', async (t) => {
  const f = await fixture(t, (_body, res) => acknowledge(res));
  fs.writeFileSync(localCompletionRoot(), 'not a directory');
  const record = f.make(true); f.enqueue(record);
  await wakeLocalChats(); await drainLocalCompletions();
  const metadata = f.requests.find((body) => body.sessionId === record.sessionId);
  assert.equal(readLocator(metadata.locatorId).chatId, 'chat');
  assert.equal(readLocator(metadata.locatorId).completionCursor.more, true);
  assert.equal(fs.readdirSync(path.join(localChatsRoot(), 'queue')).length, 0);
  fs.unlinkSync(localCompletionRoot());
  await wakeLocalChats(); await drainLocalCompletions();
  assert.equal(f.requests.filter((body) => body.completion).length, 1);
});

test('Claude nullable native stop reason keeps idle after completion and running on the next prompt', async (t) => {
  const f = await fixture(t, (_body, res) => acknowledge(res));
  const providerHome = path.join(f.home, 'claude');
  fs.mkdirSync(path.join(providerHome, 'projects', 'project'), { recursive: true });
  configureHome('claude-code', providerHome, true);
  const sessionId = randomUUID(); const timestamp = new Date().toISOString();
  const file = path.join(providerHome, 'projects', 'project', `${sessionId}.jsonl`);
  fs.writeFileSync(file, [
    { timestamp, type: 'user', sessionId, cwd: f.home, message: { content: 'request' } },
    { timestamp, type: 'assistant', sessionId, uuid: randomUUID(), message: { stop_reason: null, content: [{ type: 'text', text: 'final answer' }] } },
    { timestamp, type: 'system', subtype: 'turn_duration' },
  ].map(JSON.stringify).join('\n') + '\n');
  f.enqueue({ eventId: randomUUID(), provider: 'claude-code', providerHome, providerHomeKey: homeKey('claude-code', providerHome),
    bindingFingerprint: fingerprint(), sessionId, cwd: f.home, event: 'Stop', observedAt: new Date(Date.now() + 1000).toISOString() });
  await wakeLocalChats(); await drainLocalCompletions();
  assert.equal(f.requests.find((body) => !body.completion).runtimeState, 'idle');
  fs.appendFileSync(file, JSON.stringify({ timestamp: new Date().toISOString(), type: 'user', sessionId,
    message: { content: 'next request' } }) + '\n');
  await wakeLocalChats(); await drainLocalCompletions();
  assert.equal(f.requests.filter((body) => !body.completion).at(-1).runtimeState, 'running');
  assert.equal(f.requests.filter((body) => body.completion).length, 1);
});

test('pre-fix prepared completion bodies retain their original receipt identity during upgrade', async (t) => {
  let original;
  const f = await fixture(t, (body, res) => {
    if (body.eventId === original?.eventId) assert.deepEqual(body, original, 'an accepted event ID must never be reused with changed data');
    acknowledge(res);
  });
  const record = f.make(true); const locator = registerLocator(record);
  const completion = await nativeCompletion(locator, record);
  original = { protocolVersion: 1, eventId: record.eventId, agentId: 'test-agent', provider: 'codex', sessionId: record.sessionId,
    providerHomeKey: record.providerHomeKey, locatorId: locator.locatorId, cwd: f.home, branchKind: 'non_git', branchName: 'default',
    eventType: 'stop', sequence: 1, observedAt: record.observedAt, runtimeState: 'idle', completion: { id: completion.id, answer: completion.answer } };
  atomicJson(path.join(localChatsRoot(), 'queue', `${Date.now()}-${record.eventId}.json`), {
    record, locatorId: locator.locatorId, payload: original, completionOffset: completion.offset,
  });
  await wakeLocalChats(); await drainLocalCompletions();
  assert.ok(f.requests.some((row) => row.eventId !== original.eventId && !row.completion));
  assert.deepEqual(f.requests.find((row) => row.eventId === original.eventId), original);
  assert.equal(f.queued().length, 0);
});
