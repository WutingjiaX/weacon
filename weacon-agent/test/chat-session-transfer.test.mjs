import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { chatSessionTransfer, prependChatSessionMentions, resolveChatSessionMention } from '../dist/actions/chat-session-transfer.js';
import { appendCodexSubagentHistoryEvent, readCodexSessionHistory } from '../dist/actions/session-history.js';
import { resolveChatReadContext, writeChatReadSnapshot } from '../dist/chat-read-context.js';
import { runAction } from '../dist/actions/index.js';
import { startServer } from '../dist/server.js';

test('Antigravity references isolate concurrent snapshots and preserve native download restrictions', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'weacon-antigravity-reference-transfer-'));
  t.mock.method(os, 'homedir', () => home);
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const taskId = crypto.randomUUID(), sourceChatId = crypto.randomUUID(), sessionId = crypto.randomUUID();
  const dir = path.join(home, '.weacon', 'tasks', taskId, 'sessions', 'antigravity', sourceChatId);
  const events = path.join(dir, 'events.jsonl');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'session.json'), JSON.stringify({ sessionId }));
  const event = (text) => JSON.stringify({ type: 'started', action_id: crypto.randomUUID(),
    payload: { taskId, chatId: sourceChatId, sessionId, text } }) + '\n';
  fs.writeFileSync(events, event('first user message'));
  const source = { taskId, sourceChatId, sessionId, provider: 'antigravity', format: 'antigravity-history-v1' };
  const act = (operation, chatId, payload) => runAction({ type: 'chat-session-transfer', payload: { operation, chatId, ...payload } });
  const firstId = `antigravity-${crypto.randomUUID()}`, secondId = `antigravity-${crypto.randomUUID()}`;
  const fakeId = `antigravity-${crypto.randomUUID()}`;
  assert.equal((await act('export-init', fakeId, { ...source, sourceChatId: crypto.randomUUID() })).ok, false);
  assert.equal((await act('export-init', fakeId, { ...source, sessionId: crypto.randomUUID() })).ok, false);
  assert.equal((await act('download-init', sourceChatId, { ...source, exportId: crypto.randomUUID() })).ok, false);
  assert.equal((await act('fork-native', sourceChatId, { ...source, newChatId: crypto.randomUUID(), newSessionId: crypto.randomUUID() })).ok, false);

  const first = await act('export-init', firstId, source);
  assert.equal(first.ok, true, first.error);
  fs.appendFileSync(events, event('newer user message'));
  const second = await act('export-init', secondId, source);
  assert.equal(second.ok, true, second.error);
  assert.notEqual(first.result.sha256, second.result.sha256);

  async function prepare(transferId, descriptor) {
    const result = await act('export-read', transferId, { format: source.format, offset: 0, length: descriptor.byteSize });
    assert.equal(result.ok, true, result.error);
    const bytes = Buffer.from(result.result.dataBase64, 'base64');
    assert.equal(crypto.createHash('sha256').update(bytes).digest('hex'), descriptor.sha256);
    const destination = { ...descriptor, sourceChatId, sourceTaskId: taskId, sourceSessionId: sessionId };
    assert.equal((await act('upload-init', transferId, destination)).ok, true);
    assert.equal((await act('upload-init', transferId, { ...destination, sourceChatId: crypto.randomUUID() })).ok, false);
    assert.equal((await act('upload-chunk', transferId, { offset: 0, dataBase64: result.result.dataBase64 })).ok, true);
    assert.equal((await act('upload-complete', transferId)).ok, true);
    assert.equal((await act('export-cleanup', transferId, { format: source.format })).ok, true);
    assert.equal((await act('export-read', transferId, { format: source.format, offset: 0, length: 1 })).ok, false);
    return { kind: 'chat', chatId: sourceChatId, taskId, sessionId, provider: 'antigravity', source: 'downloaded', transferId };
  }

  const [earlier, later] = await Promise.all([prepare(firstId, first.result), prepare(secondId, second.result)]);
  const earlierPath = resolveChatSessionMention(earlier), laterPath = resolveChatSessionMention(later);
  assert.match(fs.readFileSync(earlierPath, 'utf8'), /first user message/);
  assert.doesNotMatch(fs.readFileSync(earlierPath, 'utf8'), /newer user message/);
  assert.match(fs.readFileSync(laterPath, 'utf8'), /newer user message/);
  assert.throws(() => resolveChatSessionMention({ ...earlier, sessionId: crypto.randomUUID() }), /identity mismatch/);
  assert.match(prependChatSessionMentions(`@chat:${sourceChatId} summarize`, [earlier]), /format="antigravity-history-v1"/);

  const child = { ...later, chatId: crypto.randomUUID(), parentChatId: sourceChatId, sessionId: null, transferId: undefined };
  const indexPrompt = prependChatSessionMentions('summarize', [{ ...earlier, subchats: [child] }]);
  assert.match(indexPrompt, /format="session-index" subchat-count="1"/);
  assert.ok(indexPrompt.includes(path.join(path.dirname(earlierPath), 'session-index.json')));
  const laterIndexPrompt = prependChatSessionMentions('summarize', [{ ...later, subchats: [child] }]);
  assert.ok(laterIndexPrompt.includes(path.join(path.dirname(laterPath), 'session-index.json')));
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(path.dirname(earlierPath), 'session-index.json'), 'utf8')).sessions[0].absolutePath, earlierPath);
  const context = await resolveChatReadContext({ ok: true, chatId: sourceChatId, sessions: [{ ...earlier, parentChatId: null }, child] }, sourceChatId);
  const batch = await writeChatReadSnapshot(context, path.join(home, 'read-output'));
  assert.equal(batch.ok, true);
  assert.equal(batch.noSession, 1);
  assert.equal(fs.readFileSync(batch.sessions[0].path, 'utf8'), fs.readFileSync(earlierPath, 'utf8'));

  const expired = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000);
  fs.utimesSync(path.dirname(path.dirname(laterPath)), expired, expired);
  const server = await startServer(0, { auth: 'reference-test-binding' });
  t.after(() => server.server.close());
  const direct = (chatId, operation) => fetch(`http://127.0.0.1:${server.port}/action`, { method: 'POST',
    body: JSON.stringify({ type: 'chat-session-transfer', payload: { operation, chatId, format: source.format } }) });
  assert.equal((await direct(firstId, 'export-read')).status, 401);
  assert.equal((await (await direct(` ${firstId}`, 'cleanup-transfer')).json()).ok, false);
  for (let attempt = 0; attempt < 50 && fs.existsSync(laterPath); attempt += 1) await delay(10);
  assert.equal(fs.existsSync(laterPath), false);
  assert.ok(fs.existsSync(earlierPath));
});

test('snapshots, transfers, and resolves a chat session mention', async (t) => {
  const previousHome = process.env.HOME;
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'weacon-chat-session-'));
  process.env.HOME = home;
  t.after(() => {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    fs.rmSync(home, { recursive: true, force: true });
  });

  const taskId = 'task-source-1234';
  const chatId = 'chat-source-1234';
  const sessionId = '11111111-1111-4111-8111-111111111111';
  const sessionDir = path.join(home, '.weacon', 'tasks', taskId, 'sessions', 'claude', 'projects', 'project');
  const contents = '{"type":"user","message":{"content":"hello"}}\n';
  fs.mkdirSync(sessionDir, { recursive: true });
  fs.writeFileSync(path.join(sessionDir, `${sessionId}.jsonl`), contents);

  const exported = await chatSessionTransfer({ operation: 'export-init', chatId, taskId, sessionId, provider: 'claude-code' });
  assert.equal(exported.ok, true);
  const descriptor = exported.result;
  assert.equal(descriptor.byteSize, Buffer.byteLength(contents));
  assert.equal(descriptor.sha256, crypto.createHash('sha256').update(contents).digest('hex'));

  const read = await chatSessionTransfer({ operation: 'export-read', chatId, offset: 0, length: descriptor.byteSize });
  assert.equal(read.ok, true);
  assert.equal(Buffer.from(read.result.dataBase64, 'base64').toString(), contents);
  assert.equal((await chatSessionTransfer({ operation: 'upload-init', chatId, provider: 'claude-code', byteSize: descriptor.byteSize, sha256: descriptor.sha256 })).ok, true);
  assert.equal((await chatSessionTransfer({ operation: 'upload-chunk', chatId, offset: 0, dataBase64: read.result.dataBase64 })).ok, true);
  assert.equal((await chatSessionTransfer({ operation: 'upload-complete', chatId })).ok, true);

  const featureChatId = 'feature-chat-1234';
  const existingSnapshot = path.join(home, '.weacon', 'feature', '42', 'chat', 'sessions', 'existing-user', 'existing-chat', 'session.jsonl');
  fs.mkdirSync(path.dirname(existingSnapshot), { recursive: true });
  fs.writeFileSync(existingSnapshot, 'existing');
  assert.equal((await chatSessionTransfer({ operation: 'prepare-feature-sessions', chatId: featureChatId, featureChatId, featureId: '42' })).ok, true);
  assert.equal(fs.readFileSync(existingSnapshot, 'utf8'), 'existing');
  const materialized = await chatSessionTransfer({
    operation: 'materialize-feature', chatId, featureChatId, featureId: '42', userName: 'Alice / R&D', sessionName: 'Fix login',
  });
  assert.equal(materialized.ok, true);
  assert.equal(materialized.result.relativePath, path.join('sessions', 'Alice _ R&D', 'Fix login', 'session.jsonl'));
  const collision = await chatSessionTransfer({
    operation: 'materialize-feature', chatId, featureChatId, featureId: '42', userName: 'Alice / R&D', sessionName: 'Fix/login',
  });
  assert.equal(collision.ok, true);
  assert.equal(collision.result.relativePath, path.join('sessions', 'Alice _ R&D', 'Fix_login', 'session.jsonl'));
  const sanitizedCollision = await chatSessionTransfer({
    operation: 'materialize-feature', chatId, featureChatId, featureId: '42', userName: 'Alice / R&D', sessionName: 'Fix\\login',
  });
  assert.equal(sanitizedCollision.ok, true);
  assert.equal(sanitizedCollision.result.relativePath, path.join('sessions', 'Alice _ R&D', 'Fix_login (2)', 'session.jsonl'));
  const longSessionName = `@chat:${chatId} ${'看一下这个问题'.repeat(30)}${'🚀'.repeat(30)}`;
  const longName = await chatSessionTransfer({
    operation: 'materialize-feature', chatId, featureChatId, featureId: '42', userName: 'Alice / R&D', sessionName: longSessionName,
  });
  assert.equal(longName.ok, true);
  const longNameDirectory = path.basename(path.dirname(longName.result.relativePath));
  assert.ok(Buffer.byteLength(longNameDirectory, 'utf8') <= 255);
  assert.ok(longSessionName.startsWith(longNameDirectory));
  const longNameCollision = await chatSessionTransfer({
    operation: 'materialize-feature', chatId, featureChatId, featureId: '42', userName: 'Alice / R&D', sessionName: longSessionName,
  });
  assert.equal(longNameCollision.ok, true);
  const collisionDirectory = path.basename(path.dirname(longNameCollision.result.relativePath));
  assert.ok(Buffer.byteLength(collisionDirectory, 'utf8') <= 255);
  assert.match(collisionDirectory, / \(2\)$/);
  assert.equal((await chatSessionTransfer({ operation: 'publish-feature-sessions', chatId: featureChatId, featureChatId, featureId: '42' })).ok, true);
  assert.equal(fs.existsSync(existingSnapshot), false);
  assert.equal(fs.readFileSync(path.join(home, '.weacon', 'feature', '42', 'chat', materialized.result.relativePath), 'utf8'), contents);
  const prompt = prependChatSessionMentions(`@chat:${chatId} summarize it`, [{
    kind: 'chat', chatId, taskId, sessionId, provider: 'claude-code', source: 'downloaded', label: 'Earlier chat',
  }]);
  assert.match(prompt, /^<weacon-chat-session .*title="Earlier chat">/);
  assert.match(prompt, new RegExp(`${chatId}/files/session\\.jsonl`));
  assert.match(prompt, /<\/weacon-chat-session>\n\nsummarize it$/);
  assert.equal((await chatSessionTransfer({ operation: 'cleanup-transfer', chatId })).ok, true);
  assert.equal(fs.existsSync(path.join(home, '.weacon', 'tmp', 'chat-session', chatId)), false);
});

test('transfers and publishes a feature session larger than 64 MiB with resume and checksum validation', async (t) => {
  const previousHome = process.env.HOME;
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'weacon-large-feature-session-'));
  process.env.HOME = home;
  t.after(() => {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    fs.rmSync(home, { recursive: true, force: true });
  });
  const taskId = 'task-large-source';
  const chatId = 'chat-large-source';
  const featureChatId = 'chat-large-feature';
  const sessionId = '11111111-1111-4111-8111-111111111111';
  const dir = path.join(home, '.weacon', 'tasks', taskId, 'sessions', 'claude', 'projects', 'project');
  fs.mkdirSync(dir, { recursive: true });
  const source = path.join(dir, `${sessionId}.jsonl`);
  const block = Buffer.from('{"type":"user","message":{"content":"history"}}\n'.repeat(20_000));
  const tail = Buffer.from('{"type":"assistant","message":{"content":"超过 64 MiB 的末尾"}}\n');
  const hash = crypto.createHash('sha256');
  const fd = fs.openSync(source, 'w');
  try {
    for (let index = 0; index < 75; index++) {
      fs.writeSync(fd, block);
      hash.update(block);
    }
    fs.writeSync(fd, tail);
    hash.update(tail);
  } finally { fs.closeSync(fd); }
  const byteSize = fs.statSync(source).size;
  assert.ok(byteSize > 64 * 1024 * 1024);
  const sha256 = hash.digest('hex');
  const exported = await chatSessionTransfer({ operation: 'export-init', chatId, taskId, sessionId, provider: 'claude-code' });
  assert.equal(exported.ok, true, exported.error);
  assert.equal(exported.result.byteSize, byteSize);
  assert.equal(exported.result.sha256, sha256);
  const init = () => chatSessionTransfer({ operation: 'upload-init', chatId, provider: 'claude-code', byteSize, sha256 });
  assert.equal((await init()).ok, true);
  const downloadedHash = crypto.createHash('sha256');
  let offset = 0;
  while (offset < byteSize) {
    const read = await chatSessionTransfer({ operation: 'export-read', chatId, offset, length: Math.min(768 * 1024, byteSize - offset) });
    assert.equal(read.ok, true, read.error);
    downloadedHash.update(Buffer.from(read.result.dataBase64, 'base64'));
    const uploaded = await chatSessionTransfer({ operation: 'upload-chunk', chatId, offset, dataBase64: read.result.dataBase64 });
    assert.equal(uploaded.ok, true, uploaded.error);
    offset = uploaded.result.nextOffset;
    if (offset === 768 * 1024) {
      assert.equal((await init()).result.nextOffset, offset, 'retry resumes at the received prefix');
      assert.equal((await chatSessionTransfer({ operation: 'upload-complete', chatId })).ok, false, 'incomplete files cannot be published');
    }
  }
  assert.equal(downloadedHash.digest('hex'), sha256);
  const part = path.join(home, '.weacon', 'tmp', 'chat-session', chatId, 'files', 'session.jsonl.part');
  const partFd = fs.openSync(part, 'r+');
  try { fs.writeSync(partFd, Buffer.from('!'), 0, 1, 0); } finally { fs.closeSync(partFd); }
  assert.equal((await chatSessionTransfer({ operation: 'upload-complete', chatId })).ok, false, 'corrupt large files fail checksum');
  const repairedFd = fs.openSync(part, 'r+');
  try { fs.writeSync(repairedFd, block, 0, 1, 0); } finally { fs.closeSync(repairedFd); }
  assert.equal((await chatSessionTransfer({ operation: 'upload-complete', chatId })).ok, true);
  assert.equal((await init()).result.nextOffset, byteSize);
  assert.equal((await init()).result.status, 'ready');
  assert.equal((await chatSessionTransfer({ operation: 'prepare-feature-sessions', chatId: featureChatId, featureChatId, featureId: '42' })).ok, true);
  const materialized = await chatSessionTransfer({ operation: 'materialize-feature', chatId, featureChatId, featureId: '42', userName: 'Alice', sessionName: 'Large history' });
  assert.equal(materialized.ok, true, materialized.error);
  assert.equal((await chatSessionTransfer({ operation: 'publish-feature-sessions', chatId: featureChatId, featureChatId, featureId: '42' })).ok, true);
  const published = path.join(home, '.weacon', 'feature', '42', 'chat', materialized.result.relativePath);
  assert.equal(fs.statSync(published).size, byteSize);
  const publishedFd = fs.openSync(published, 'r');
  const actualHash = crypto.createHash('sha256');
  const buffer = Buffer.alloc(1024 * 1024);
  try {
    let count;
    while ((count = fs.readSync(publishedFd, buffer, 0, buffer.length, null))) actualHash.update(buffer.subarray(0, count));
  } finally { fs.closeSync(publishedFd); }
  assert.equal(actualHash.digest('hex'), sha256);
});

test('rejects empty sessions, invalid total sizes and oversized chunks', async (t) => {
  const previousHome = process.env.HOME;
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'weacon-session-transfer-validation-'));
  process.env.HOME = home;
  t.after(() => {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    fs.rmSync(home, { recursive: true, force: true });
  });
  const scope = { chatId: 'chat-empty-source', taskId: 'task-empty-source', sessionId: '11111111-1111-4111-8111-111111111111', provider: 'claude-code' };
  const dir = path.join(home, '.weacon', 'tasks', scope.taskId, 'sessions', 'claude', 'projects', 'project');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${scope.sessionId}.jsonl`), '');
  assert.equal((await chatSessionTransfer({ ...scope, operation: 'export-init' })).ok, false);
  const sha256 = 'a'.repeat(64);
  for (const byteSize of [0, -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    assert.equal((await chatSessionTransfer({ ...scope, operation: 'upload-init', byteSize, sha256 })).ok, false);
  }
  assert.equal((await chatSessionTransfer({ ...scope, operation: 'upload-init', byteSize: 2 * 1024 * 1024, sha256 })).ok, true);
  assert.equal((await chatSessionTransfer({ ...scope, operation: 'upload-chunk', offset: 0, dataBase64: Buffer.alloc(1024 * 1024 + 1).toString('base64') })).ok, false);
  assert.equal(fs.statSync(path.join(home, '.weacon', 'tmp', 'chat-session', scope.chatId, 'files', 'session.jsonl.part')).size, 0);
  assert.equal((await chatSessionTransfer({ ...scope, operation: 'export-read', offset: 0, length: 1024 * 1024 + 1 })).ok, false);
});

test('uploads and resolves a cross-DevBox TraeX session snapshot', async (t) => {
  const previousHome = process.env.HOME;
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'weacon-chat-session-traex-'));
  process.env.HOME = home;
  t.after(() => {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    fs.rmSync(home, { recursive: true, force: true });
  });
  const chatId = '91919191-9191-4191-8191-919191919191';
  const contents = [
    JSON.stringify({ type: 'event_msg', payload: { type: 'user_message', message: 'hello traex' } }),
    JSON.stringify({ type: 'event_msg', payload: { type: 'agent_message', message: 'hello weacon' } }),
  ].join('\n');
  const data = Buffer.from(contents);
  const sha256 = crypto.createHash('sha256').update(data).digest('hex');

  const init = await chatSessionTransfer({
    operation: 'upload-init',
    chatId,
    provider: 'traex',
    byteSize: data.length,
    sha256,
  });
  assert.equal(init.ok, true);

  const chunk = await chatSessionTransfer({
    operation: 'upload-chunk',
    chatId,
    offset: 0,
    dataBase64: data.toString('base64'),
  });
  assert.equal(chunk.ok, true);

  const complete = await chatSessionTransfer({ operation: 'upload-complete', chatId });
  assert.equal(complete.ok, true);
  const resolved = resolveChatSessionMention({
    kind: 'chat',
    chatId,
    taskId: 'remote-task',
    sessionId: '92929292-9292-4292-8292-929292929292',
    provider: 'traex',
    source: 'downloaded',
  });
  assert.equal(fs.readFileSync(resolved, 'utf8'), contents);
  assert.ok(resolved.startsWith(path.join(home, '.weacon', 'tmp', 'chat-session')));
});

test('forks and deletes a native task session', async (t) => {
  const previousHome = process.env.HOME;
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'weacon-chat-fork-'));
  process.env.HOME = home;
  t.after(() => {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    fs.rmSync(home, { recursive: true, force: true });
  });

  const taskId = 'task-source-5678';
  const chatId = 'chat-source-5678';
  const newChatId = 'chat-target-5678';
  const sessionId = '22222222-2222-4222-8222-222222222222';
  const newSessionId = '33333333-3333-4333-8333-333333333333';
  const sessionDir = path.join(home, '.weacon', 'tasks', taskId, 'sessions', 'claude', 'projects', 'project');
  fs.mkdirSync(sessionDir, { recursive: true });
  fs.writeFileSync(path.join(sessionDir, `${sessionId}.jsonl`), `${JSON.stringify({ sessionId, chatId, type: 'user' })}\n`);

  const forked = await chatSessionTransfer({
    operation: 'fork-native', chatId, newChatId, taskId, sessionId, newSessionId, provider: 'claude-code',
  });
  assert.equal(forked.ok, true);
  const forkPath = path.join(sessionDir, `${newSessionId}.jsonl`);
  assert.match(fs.readFileSync(forkPath, 'utf8'), new RegExp(newSessionId));
  assert.match(fs.readFileSync(forkPath, 'utf8'), new RegExp(newChatId));

  const deleted = await chatSessionTransfer({
    operation: 'delete-native', chatId: newChatId, taskId, sessionId: newSessionId, provider: 'claude-code',
  });
  assert.equal(deleted.ok, true);
  assert.equal(fs.existsSync(forkPath), false);
});

test('forks and deletes Codex subagent history with its parent session', async (t) => {
  const previousHome = process.env.HOME;
  const previousCodexHome = process.env.CODEX_HOME;
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'weacon-codex-subagent-fork-'));
  process.env.HOME = home;
  process.env.CODEX_HOME = path.join(home, '.codex');
  t.after(() => {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    if (previousCodexHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = previousCodexHome;
    fs.rmSync(home, { recursive: true, force: true });
  });

  const taskId = 'task-codex-subagent';
  const chatId = 'chat-codex-source';
  const newChatId = 'chat-codex-target';
  const sessionId = '88888888-8888-4888-8888-888888888888';
  const newSessionId = '99999999-9999-4999-8999-999999999999';
  const codexHome = path.join(home, '.weacon', 'tasks', taskId, 'sessions', 'codex');
  const sessions = path.join(codexHome, 'sessions', '2026', '08', '21');
  fs.mkdirSync(sessions, { recursive: true });
  fs.writeFileSync(path.join(sessions, `rollout-now-${sessionId}.jsonl`), `${JSON.stringify({
    timestamp: '2026-08-21T01:00:00.000Z', type: 'session_meta', payload: { id: sessionId },
  })}\n`);
  appendCodexSubagentHistoryEvent(sessionId, codexHome, {
    method: 'item/completed',
    params: { threadId: sessionId, item: { id: 'spawn-1', type: 'collabToolCall', tool: 'spawn_agent', newThreadId: 'child-1' } },
  });

  const forked = await chatSessionTransfer({
    operation: 'fork-native', chatId, newChatId, taskId, sessionId, newSessionId, provider: 'codex',
  });
  assert.equal(forked.ok, true);
  const forkHistory = readCodexSessionHistory(newSessionId, codexHome);
  assert.equal(forkHistory.events[0].payload.event.params.threadId, newSessionId);

  const deleted = await chatSessionTransfer({
    operation: 'delete-native', chatId: newChatId, taskId, sessionId: newSessionId, provider: 'codex',
  });
  assert.equal(deleted.ok, true);
  assert.equal(fs.existsSync(path.join(codexHome, 'weacon-subagents', `${newSessionId}.jsonl`)), false);

  // Deletion remains complete when the native rollout is already missing and
  // only an orphaned sidecar survives in the legacy Codex home.
  const orphanSessionId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const legacyCodexHome = path.join(home, '.codex');
  appendCodexSubagentHistoryEvent(orphanSessionId, legacyCodexHome, {
    method: 'item/completed', params: { threadId: 'child-orphan', item: { type: 'agentMessage', text: 'orphan' } },
  });
  const orphanDeleted = await chatSessionTransfer({
    operation: 'delete-native', chatId: 'chat-codex-orphan', taskId, sessionId: orphanSessionId, provider: 'codex',
  });
  assert.equal(orphanDeleted.ok, true);
  assert.equal(fs.existsSync(path.join(legacyCodexHome, 'weacon-subagents', `${orphanSessionId}.jsonl`)), false);
});

test('forks, exports, and deletes a native Pi session', async (t) => {
  const previousHome = process.env.HOME;
  const previousPiDir = process.env.PI_CODING_AGENT_DIR;
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'weacon-chat-pi-'));
  process.env.HOME = home;
  delete process.env.PI_CODING_AGENT_DIR;
  t.after(() => {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    if (previousPiDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousPiDir;
    fs.rmSync(home, { recursive: true, force: true });
  });

  const taskId = 'task-source-pi12';
  const chatId = 'chat-source-pi12';
  const newChatId = 'chat-target-pi12';
  const sessionId = '66666666-6666-4666-8666-666666666666';
  const newSessionId = '77777777-7777-4777-8777-777777777777';
  const sessions = path.join(home, '.weacon', 'tasks', taskId, 'sessions', 'pi', 'sessions');
  fs.mkdirSync(sessions, { recursive: true });
  fs.writeFileSync(path.join(sessions, `${sessionId}.jsonl`), `${JSON.stringify({ type: 'session', id: sessionId })}\n`);

  const forked = await chatSessionTransfer({
    operation: 'fork-native', chatId, newChatId, taskId, sessionId, newSessionId, provider: 'pi',
  });
  assert.equal(forked.ok, true);
  const forkPath = path.join(sessions, `${newSessionId}.jsonl`);
  assert.match(fs.readFileSync(forkPath, 'utf8'), new RegExp(newSessionId));

  const exported = await chatSessionTransfer({ operation: 'export-init', chatId, taskId, sessionId, provider: 'pi' });
  assert.equal(exported.ok, true);

  const deleted = await chatSessionTransfer({
    operation: 'delete-native', chatId: newChatId, taskId, sessionId: newSessionId, provider: 'pi',
  });
  assert.equal(deleted.ok, true);
  assert.equal(fs.existsSync(forkPath), false);
});

test('deleting a platform-minted session is idempotent when no native file was created', async (t) => {
  const previousHome = process.env.HOME;
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'weacon-chat-delete-missing-'));
  process.env.HOME = home;
  t.after(() => {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    fs.rmSync(home, { recursive: true, force: true });
  });

  const deleted = await chatSessionTransfer({
    operation: 'delete-native',
    chatId: 'chat-missing-5678',
    taskId: 'task-source-5678',
    sessionId: '44444444-4444-4444-8444-444444444444',
    provider: 'claude-code',
  });
  assert.equal(deleted.ok, true);
  assert.deepEqual(deleted.result, { chatId: 'chat-missing-5678', deleted: true });
});

test('inspects missing and active native sessions without mutating them', async (t) => {
  const previousHome = process.env.HOME;
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'weacon-chat-inspect-'));
  process.env.HOME = home;
  t.after(() => {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    fs.rmSync(home, { recursive: true, force: true });
  });
  const result = await chatSessionTransfer({
    operation: 'inspect-native',
    chatId: 'chat-inspect-5678',
    taskId: 'task-inspect-5678',
    sessionId: '55555555-5555-4555-8555-555555555555',
    provider: 'claude-code',
  });
  assert.equal(result.ok, true);
  assert.equal(result.result.exists, false);
  assert.equal(result.result.active, false);
});
