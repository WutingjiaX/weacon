import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { boundCompletionPayload, completionNotificationsSupported, nativeCompletion, scanNativeCompletion } from '../dist/local-chats/completion.js';
import { drainLocalCompletions, localCompletionRoot } from '../dist/local-chats/completion-queue.js';
import { atomicJson, configureHome, fingerprint, homeKey, localChatsRoot, readLocator } from '../dist/local-chats/store.js';

const at = (n) => new Date(1_800_000_000_000 + n * 1000).toISOString();
const codex = (type, extra = {}, n = 2) => ({ timestamp: at(n), type: 'event_msg', payload: { type, ...extra } });
function fixture(t, rows, provider = 'codex') {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'weacon-local-completion-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const file = path.join(home, provider === 'claude-code' ? 'projects' : 'sessions', 'native.jsonl');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, rows.map((row) => JSON.stringify(row)).join('\n') + '\n');
  const stat = fs.statSync(file);
  const locator = { provider, sessionId: 'native-session', providerHome: home, realHome: home,
    nativeFile: file, nativeDevice: stat.dev, nativeInode: stat.ino, notificationsSince: at(0) };
  return { file, locator, read: (event = 'Stop', observedAt = at(99)) => nativeCompletion(locator, { event, observedAt }) };
}

test('Codex completion requires native success and reuses native text decoding', async (t) => {
  const f = fixture(t, [codex('task_started', { turn_id: 'turn-1' }, 1),
    codex('item_completed', { item: { type: 'AgentMessage', content: [{ type: 'output_text', text: '检查通过' }] } }),
    codex('task_complete', { turn_id: 'turn-1' }, 3)]);
  const completion = await f.read();
  assert.match(completion.id, /^[a-f0-9]{64}$/);
  assert.equal(completion.answer, '检查通过');
  assert.deepEqual(await f.read('NativeUpdate'), completion);
  f.locator.notifiedCompletionOffset = completion.offset;
  assert.equal(await f.read(), undefined);
  f.locator.notifiedCompletionOffset = 0;
  f.locator.lastNotifiedCompletionId = completion.id;
  assert.equal(await f.read(), undefined);
});

test('tool activity, interruptions, exit, unknown state and old history never send completion', async (t) => {
  for (const ending of ['turn_aborted', 'task_interrupted', 'error', 'task_started']) {
    const f = fixture(t, [codex('agent_message', { message: 'intermediate' }), codex(ending, {}, 3)]);
    assert.equal(await f.read(), undefined, ending);
  }
  const f = fixture(t, [codex('task_complete', { last_agent_message: 'old answer', turn_id: 'old' })]);
  for (const event of ['SessionStart', 'UserPromptSubmit', 'SessionEnd']) assert.equal(await f.read(event), undefined);
  f.locator.notificationsSince = at(3);
  assert.equal(await f.read(), undefined);
});

test('delayed Stop resolves its own round and later rounds get distinct stable IDs', async (t) => {
  const f = fixture(t, [codex('task_complete', { turn_id: 'one', last_agent_message: 'first answer' }, 1),
    codex('task_started', { turn_id: 'two' }, 3), codex('task_completed', { turn_id: 'two', last_agent_message: 'second answer' }, 4)]);
  const first = await f.read('Stop', at(2));
  assert.equal(first.answer, 'first answer');
  f.locator.notifiedCompletionOffset = first.offset;
  const second = await f.read('Stop', at(5));
  assert.equal(second.answer, 'second answer');
  assert.notEqual(first.id, second.id);
});

test('Claude Stop handles native null stop_reason but rejects tool use, interruption and sidechains', async (t) => {
  const row = (stopReason, extra = {}) => ({ timestamp: at(2), type: 'assistant', uuid: 'answer-1',
    message: { id: 'message-1', stop_reason: stopReason, content: [{ type: 'text', text: '最终回答' }] }, ...extra });
  const normal = fixture(t, [row('end_turn')], 'claude-code');
  assert.equal((await normal.read('NativeUpdate')).answer, '最终回答');
  const nullReason = fixture(t, [row(null)], 'claude-code');
  assert.equal((await nullReason.read()).answer, '最终回答');
  assert.equal(await nullReason.read('NativeUpdate'), undefined);
  nullReason.locator.lastNativeStopAt = at(3);
  assert.equal((await nullReason.read('NativeUpdate')).answer, '最终回答', 'a late native write can reuse its already observed Stop');
  for (const value of [row('tool_use'), row(null, { isSidechain: true }), row(null, { isApiErrorMessage: true })]) {
    assert.equal(await fixture(t, [value], 'claude-code').read(), undefined);
  }
  const interrupted = fixture(t, [row(null), { timestamp: at(3), type: 'user',
    message: { content: '[Request interrupted by user]' } }], 'claude-code');
  assert.equal(await interrupted.read(), undefined);
  fs.appendFileSync(normal.file, '{"unfinished":');
  assert.equal((await normal.read()).answer, '最终回答');
});

test('native answers are bounded and replaced native files cannot supply completion', async (t) => {
  const f = fixture(t, [codex('task_complete', { last_agent_message: '字'.repeat(5000) })]);
  assert.equal((await f.read()).answer.length, 4000);
  fs.renameSync(f.file, f.file + '.old'); fs.writeFileSync(f.file, '');
  await assert.rejects(f.read(), /file changed/);
});

test('bounded UTF-8 native reads retain the exact completion offset and ignore partial writes', async (t) => {
  const f = fixture(t, [{ text: '字'.repeat(500_000) }, codex('task_complete', { last_agent_message: 'final', turn_id: 'turn' })]);
  const completion = await f.read();
  assert.equal(completion.offset, fs.statSync(f.file).size);
  fs.appendFileSync(f.file, '{"unfinished":');
  assert.deepEqual(await f.read(), completion);
});

test('delayed Stop survives later megabyte tool output and subsequent rounds drain from a persistent cursor', async (t) => {
  const f = fixture(t, [
    codex('agent_message', { message: 'short completed answer' }, 1), codex('task_complete', { turn_id: 'first' }, 2),
    codex('task_started', { turn_id: 'second' }, 4),
    { timestamp: at(5), type: 'response_item', payload: { type: 'function_call_output', output: 'x'.repeat(1_100_000) } },
    codex('task_complete', { turn_id: 'second', last_agent_message: 'second answer' }, 6),
  ]);
  const first = await scanNativeCompletion(f.locator, { event: 'Stop', observedAt: at(3) });
  assert.equal(first.completion.answer, 'short completed answer');
  assert.equal(first.cursor.more, true);
  f.locator.completionCursor = JSON.parse(JSON.stringify(first.cursor));
  const second = await scanNativeCompletion(f.locator, { event: 'NativeUpdate', observedAt: at(7) });
  assert.equal(second.completion.answer, 'second answer');
  assert.notEqual(second.completion.id, first.completion.id);
  assert.ok(second.cursor.offset > first.cursor.offset + 1_100_000);
  f.locator.completionCursor = JSON.parse(JSON.stringify(second.cursor));
  assert.equal((await scanNativeCompletion(f.locator, { event: 'Stop', observedAt: at(8) })).completion, undefined);
});

test('a final native message larger than one megabyte still supplies the bounded notification answer', async (t) => {
  const f = fixture(t, [
    { timestamp: at(1), type: 'response_item', payload: { role: 'assistant', content: [{ type: 'output_text', text: '字'.repeat(500_000) }] } },
    codex('task_complete', { turn_id: 'large-final' }, 2),
  ]);
  const completion = await f.read();
  assert.equal(completion.answer, '字'.repeat(4000));
  assert.equal(completion.offset, fs.statSync(f.file).size);
});

test('incremental cursor preserves answer state and waits for partial JSONL to finish after restart', async (t) => {
  const f = fixture(t, [codex('task_started', { turn_id: 'partial-turn' }, 1), codex('agent_message', { message: 'persisted answer' }, 2)]);
  const first = await scanNativeCompletion(f.locator, { event: 'NativeUpdate', observedAt: at(3) });
  assert.equal(first.completion, undefined);
  assert.equal(first.cursor.offset, fs.statSync(f.file).size);
  f.locator.completionCursor = JSON.parse(JSON.stringify(first.cursor));
  const ending = JSON.stringify(codex('task_complete', { turn_id: 'partial-turn' }, 4));
  fs.appendFileSync(f.file, ending.slice(0, 30));
  const partial = await scanNativeCompletion(f.locator, { event: 'NativeUpdate', observedAt: at(5) });
  assert.equal(partial.cursor.offset, first.cursor.offset);
  assert.equal(partial.cursor.more, false);
  f.locator.completionCursor = JSON.parse(JSON.stringify(partial.cursor));
  fs.appendFileSync(f.file, ending.slice(30) + '\n');
  const completed = await scanNativeCompletion(f.locator, { event: 'Stop', observedAt: at(6) });
  assert.equal(completed.completion.answer, 'persisted answer');
});

test('final answer metadata fits the existing event byte limit without splitting Unicode characters', () => {
  const answer = '😀'.repeat(2000);
  const payload = { cwd: '/' + '字'.repeat(4095), firstQuery: '\u0001'.repeat(4000),
    completion: { id: 'a'.repeat(64), answer } };
  boundCompletionPayload(payload);
  assert.ok(Buffer.byteLength(JSON.stringify(payload)) <= 32768);
  assert.ok(payload.completion.answer.length > 0);
  assert.ok(answer.startsWith(payload.completion.answer));
  assert.equal(payload.completion.answer.length % 2, 0);
});

test('old Platforms keep metadata-only sync and transient capability failures remain retryable', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'weacon-completion-capability-'));
  const previous = { HOME: process.env.HOME, WEACON_URL: process.env.WEACON_URL, WEACON_AUTH: process.env.WEACON_AUTH };
  const fetch = globalThis.fetch;
  process.env.HOME = home; process.env.WEACON_AUTH = 'test-binding';
  t.after(() => {
    globalThis.fetch = fetch;
    for (const [key, value] of Object.entries(previous)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    fs.rmSync(home, { recursive: true, force: true });
  });
  process.env.WEACON_URL = `http://old-platform-${randomUUID()}`;
  globalThis.fetch = async () => Response.json({ ok: true, protocolVersion: 1 });
  assert.equal(await completionNotificationsSupported(), false);
  process.env.WEACON_URL = `http://new-platform-${randomUUID()}`;
  globalThis.fetch = async () => Response.json({}, { status: 503 });
  await assert.rejects(completionNotificationsSupported(), /temporarily unavailable/);
  globalThis.fetch = async () => Response.json({ ok: true, completionNotifications: 1 });
  assert.equal(await completionNotificationsSupported(), true);
});

test('completion uses the existing durable queue, retries the identical event, and settles only after acknowledgement', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'weacon-local-completion-http-'));
  const previous = { HOME: process.env.HOME, WEACON_URL: process.env.WEACON_URL, WEACON_AUTH: process.env.WEACON_AUTH };
  process.env.HOME = home; process.env.WEACON_AUTH = 'test-binding';
  let fail = true; let supported = true; const sent = [];
  const server = http.createServer(async (req, res) => {
    assert.equal(req.headers.authorization, 'Bearer test-binding');
    if (req.url.includes('/status?')) { res.end(JSON.stringify({ ok: true, ...(supported ? { completionNotifications: 1 } : {}) })); return; }
    let text = ''; for await (const chunk of req) text += chunk;
    sent.push(JSON.parse(text));
    if (fail && sent.at(-1).completion) { fail = false; res.writeHead(503); res.end('{}'); return; }
    res.end(JSON.stringify({ ok: true, folderId: 'folder', taskId: 'task', chatId: 'chat' }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  process.env.WEACON_URL = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    for (const [key, value] of Object.entries(previous)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    fs.rmSync(home, { recursive: true, force: true });
  });
  const providerHome = path.join(home, 'codex'); fs.mkdirSync(path.join(providerHome, 'sessions'), { recursive: true });
  configureHome('codex', providerHome, true);
  const sessionId = randomUUID(); const timestamp = new Date().toISOString();
  const file = path.join(providerHome, 'sessions', `rollout-${sessionId}.jsonl`);
  fs.writeFileSync(file, [{ timestamp, type: 'session_meta', payload: { id: sessionId, cwd: home, source: 'cli' } },
    { timestamp, type: 'event_msg', payload: { type: 'user_message', message: 'please review' } },
    { timestamp, type: 'event_msg', payload: { type: 'task_complete', turn_id: 'turn-1', last_agent_message: 'ready for review' } }]
    .map((row) => JSON.stringify(row)).join('\n') + '\n');
  const queue = () => fs.existsSync(localCompletionRoot()) ? fs.readdirSync(localCompletionRoot()).filter((file) => file.endsWith('.json')) : [];
  const enqueue = () => {
    const eventId = randomUUID();
    atomicJson(path.join(localChatsRoot(), 'queue', `${Date.now()}-${eventId}.json`), { eventId, provider: 'codex',
      providerHome, providerHomeKey: homeKey('codex', providerHome), bindingFingerprint: fingerprint(), sessionId,
      cwd: home, event: 'Stop', observedAt: new Date(Date.now() + 1000).toISOString() });
  };
  enqueue();
  const runtime = await import(`../dist/local-chats/runtime.js?first=${randomUUID()}`);
  await runtime.wakeLocalChats(); await drainLocalCompletions();
  assert.equal(queue().length, 1);
  const attempted = sent.find((event) => event.completion);
  assert.ok(attempted);
  const locator = readLocator(attempted.locatorId);
  assert.equal(locator.chatId, 'chat', 'metadata acknowledges independently of Bot delivery');
  assert.equal(locator.lastNotifiedCompletionId, undefined);
  const restarted = await import(`../dist/local-chats/runtime.js?restart=${randomUUID()}`);
  await restarted.wakeLocalChats(); await drainLocalCompletions();
  assert.equal(sent.filter((event) => event.completion).length, 1, 'restart must preserve retry backoff');
  const pending = queue().find((name) => name.startsWith('completion-'));
  fs.renameSync(path.join(localCompletionRoot(), pending),
    path.join(localCompletionRoot(), `completion-0-${attempted.eventId}.json`));
  await drainLocalCompletions();
  assert.deepEqual(sent.filter((event) => event.completion)[1], attempted);
  assert.equal(queue().length, 0);
  assert.equal(readLocator(attempted.locatorId).lastNotifiedCompletionId, attempted.completion.id);
  enqueue(); await restarted.wakeLocalChats(); await drainLocalCompletions();
  assert.equal(sent.filter((event) => event.completion).length, 2);
  supported = false; process.env.WEACON_URL += '/old-platform';
  configureHome('codex', providerHome, true);
  fs.appendFileSync(file, JSON.stringify({ timestamp: new Date(Date.now() + 1).toISOString(), type: 'event_msg',
    payload: { type: 'task_complete', turn_id: 'legacy-platform-turn', last_agent_message: 'metadata still works' } }) + '\n');
  enqueue(); await restarted.wakeLocalChats(); await drainLocalCompletions();
  assert.equal(queue().length, 0);
  assert.equal(sent.at(-1).completion, undefined, 'an old Platform must receive only its original event schema');
});
