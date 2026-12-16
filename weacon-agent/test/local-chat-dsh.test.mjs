import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { configureHome, fingerprint, homeRegistrations, saveLocator } from '../dist/local-chats/store.js';
import { nativeFirstQuery, nativeRuntimeState, registerLocator } from '../dist/local-chats/locator.js';
import { hasNativeUserQuery } from '../dist/local-chats/admission.js';
import { nativeCompletion, scanNativeCompletion } from '../dist/local-chats/completion.js';
import { localChatAction } from '../dist/local-chats/actions.js';
import { readActivationAsset } from '../dist/local-chats/activation-assets.js';
import { verifyLocalSessionProof } from '../dist/local-chats/session-proof.js';
import { publishLocalControl } from '../dist/local-control.js';
import { apply as installLocalDshTools } from '../dist/dsh/local-weacon-plugin.js';

test('local DSH validates V4 root history, excludes inherited turns from admission and notification, and disallows export', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'weacon-local-dsh-test-'));
  const originalHome = process.env.HOME; process.env.HOME = root;
  try {
    const home = path.join(root, '.dsh');
    const sessionId = randomUUID();
    const project = path.join(home, 'sessions', '--project--');
    const directory = path.join(project, sessionId);
    const file = path.join(directory, 'session.v4.jsonl');
    fs.mkdirSync(directory, { recursive: true });
    configureHome('dsh', home, true);
    const registration = homeRegistrations()[0];
    const now = Date.now() + 1000;
    const header = { type: 'session', version: 4, id: sessionId, cwd: root, createdAt: now, delegationDepth: 0, isSeeded: true, parentSession: 'fork-source' };
    fs.writeFileSync(file, `${JSON.stringify(header)}\n`);
    let seq = 0;
    const append = (type, data) => fs.appendFileSync(file, `${JSON.stringify({ seq: seq++, time: now, type, data })}\n`);
    const observation = { ...registration, sessionId, cwd: root, observedAt: new Date(now).toISOString(), event: 'NativeUpdate', eventId: randomUUID() };
    const message = value => ({ source: { kind: 'user' }, content: [{ type: 'text', text: value }] });
    const answer = value => ({ message: { content: [{ type: 'text', text: value }] } });
    append('turn/start', { turn: 0 });
    append('user/message', message('inherited prompt'));
    append('assistant/message', answer('inherited answer'));
    append('turn/end', { turn: 0, reason: { kind: 'completed' } });
    append('session/end-seed', { inherited: true });
    const locator = registerLocator(observation);
    assert.equal(nativeFirstQuery(locator), undefined);
    assert.equal(await hasNativeUserQuery(locator), false);
    assert.equal(await nativeCompletion(locator, observation), undefined);

    append('turn/start', { turn: 1 });
    append('user/message', message('new prompt'));
    append('assistant/message', answer('cancelled text'));
    append('turn/end', { turn: 1, reason: { kind: 'cancelled' } });
    assert.equal(await nativeCompletion(locator, observation), undefined);
    assert.equal(await hasNativeUserQuery(locator), true);
    assert.equal(nativeFirstQuery(locator), 'new prompt');

    append('turn/start', { turn: 2 });
    append('user/message', message('second prompt'));
    append('assistant/message', answer('second answer'));
    assert.equal(nativeRuntimeState(locator, 'NativeUpdate'), 'running');
    append('turn/end', { turn: 2, reason: { kind: 'completed' } });
    assert.equal(nativeRuntimeState(locator, 'NativeUpdate'), 'idle');
    const result = await scanNativeCompletion(locator, observation);
    assert.equal(result.completion.answer, 'second answer');

    locator.chatId = 'local-chat'; locator.taskId = 'local-task'; saveLocator(locator);
    const identity = { sessionId, taskId: locator.taskId, chatId: locator.chatId };
    const history = await localChatAction('task-chat-send-dsh', { ...identity, operation: 'history' });
    assert.equal(history.ok, true);
    assert.match(JSON.stringify(history.result), /inherited answer/);
    assert.match(JSON.stringify(history.result), /second answer/);
    assert.equal((await localChatAction('task-chat-send-dsh', { ...identity, operation: 'turn' })).ok, false);
    assert.equal((await localChatAction('chat-session-transfer', { ...identity, provider: 'dsh', operation: 'export-init' })).ok, false);

    const other = path.join(home, 'sessions', '--another-project--', sessionId);
    fs.mkdirSync(other, { recursive: true });
    fs.copyFileSync(file, path.join(other, 'session.v4.jsonl'));
    assert.throws(() => registerLocator(observation), /identity mismatch/);
  } finally {
    if (originalHome === undefined) delete process.env.HOME; else process.env.HOME = originalHome;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('DSH native Agent read passes byte offsets and retrieves the entire binary asset', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'weacon-local-dsh-assets-'));
  const previous = { ...process.env };
  process.env.HOME = root;
  for (const key of ['WEACON_MANAGED_SESSION', 'WEACON_TASK_CONTEXT_TOKEN', 'WEACON_CHAT_ID', 'WEACON_TASK_ID']) delete process.env[key];
  const home = path.join(root, '.dsh');
  process.env.DSH_HOME = home;
  fs.mkdirSync(home);
  configureHome('dsh', home, true);
  const sessionId = randomUUID();
  const session = { id: sessionId, header: { id: sessionId, cwd: root, version: 4 } };
  const assets = new Map([['image.bin', Buffer.concat([Buffer.alloc(64 * 1024, 0xff), Buffer.from([0, 0x81, 0xda])])]]);
  const requests = [];
  const server = http.createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    requests.push({ body, authorization: req.headers.authorization });
    res.end(JSON.stringify(readActivationAsset(assets, body.resource)));
  });
  try {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const control = publishLocalControl(server.address().port, undefined, fingerprint());
    const tools = new Map();
    installLocalDshTools({ tools: { register: tool => tools.set(tool.name, tool), guard() {} }, systemPrompt: { section() {} }, on() {} }, { providerHome: home });
    const read = tools.get('weacon_agent_read');
    assert.equal(read.parameters.properties.offset.type, 'integer');
    assert.equal(read.parameters.properties.offset.minimum, 0);
    assert.deepEqual(read.parameters.required, ['path']);
    const invoke = async (args) => JSON.parse(await read.execute(args, { agent: { session }, signal: new AbortController().signal }));
    const first = await invoke({ path: 'image.bin' });
    const last = await invoke({ path: 'image.bin', offset: first.nextOffset });
    assert.equal(first.nextOffset, 64 * 1024);
    assert.equal(last.nextOffset, undefined);
    assert.equal(first.encoding, 'base64');
    assert.equal(last.encoding, 'base64');
    assert.deepEqual(Buffer.concat([Buffer.from(first.content, 'base64'), Buffer.from(last.content, 'base64')]), assets.get('image.bin'));
    assert.deepEqual(requests.map(({ body }) => body.resource), [{ path: 'image.bin' }, { path: 'image.bin', offset: first.nextOffset }]);
    for (const { body, authorization } of requests) {
      assert.equal(authorization, `Bearer ${control.token}`);
      assert.equal(verifyLocalSessionProof(body.sessionProof).sessionId, sessionId);
    }
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    process.env = previous;
    fs.rmSync(root, { recursive: true, force: true });
  }
});
