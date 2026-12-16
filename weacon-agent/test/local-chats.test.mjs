import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import ts from 'typescript';
import { hookSource } from '../dist/local-chats/hook-resource.js';
import { configureHome, fingerprint, homeKey, localChatsRoot, readLocator, saveLocator, findLocator } from '../dist/local-chats/store.js';
import { nativeFirstQuery, nativeRuntimeState, registerLocator, resolveLocator, validateNativeFile } from '../dist/local-chats/locator.js';
import { localSessionContext } from '../dist/local-chats/context.js';
import { wakeLocalChats, gitBranch } from '../dist/local-chats/runtime.js';
import { localChatAction, localSessionFile } from '../dist/local-chats/actions.js';
import { chatSearch } from '../dist/actions/chat-search.js';
import { chatSessionTransfer } from '../dist/actions/chat-session-transfer.js';
import { localPluginStatus } from '../dist/local-chats/broker.js';
import { runAction } from '../dist/actions/index.js';

const protocolSource = fs.readFileSync(new URL('../../platform/module/local-chats/protocol.ts', import.meta.url), 'utf8');
const protocolJs = ts.transpileModule(protocolSource, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ES2022 } }).outputText;
const { parseLocalChatEvent } = await import(`data:text/javascript;base64,${Buffer.from(protocolJs).toString('base64')}`);

test('terminal hooks, private durable registration, native reads and binding fences', async (t) => {
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'weacon-local-chats-'));
  const previous = { HOME: process.env.HOME, WEACON_URL: process.env.WEACON_URL, WEACON_AUTH: process.env.WEACON_AUTH };
  process.env.HOME = temporary;
  process.env.WEACON_AUTH = 'binding-for-tests';
  const requests = [];
  let rejectNext = 0;
  const server = http.createServer(async (req, res) => {
    assert.equal(req.headers.authorization, 'Bearer binding-for-tests');
    if (req.url.startsWith('/api/agents/local-chats/status')) { res.end(JSON.stringify({ ok: true, protocolVersion: 1 })); return; }
    let data = ''; for await (const chunk of req) data += chunk;
    const request = JSON.parse(data);
    try { parseLocalChatEvent(request); } catch (error) { res.writeHead(400); res.end(JSON.stringify({ ok: false, error: error.message })); return; }
    requests.push(request);
    if (rejectNext) { res.writeHead(rejectNext); rejectNext = 0; res.end(JSON.stringify({ ok: false })); return; }
    res.end(JSON.stringify({ ok: true, folderId: 'folder_123456', taskId: 'task_12345678', chatId: 'chat_12345678' }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  process.env.WEACON_URL = `http://127.0.0.1:${server.address().port}`;
  const providerHome = path.join(temporary, 'my codex');
  const cwd = path.join(temporary, 'work folder');
  fs.mkdirSync(cwd); fs.mkdirSync(path.join(providerHome, 'sessions', '2026'), { recursive: true });
  const sessionId = randomUUID();
  const nativeFile = path.join(providerHome, 'sessions', '2026', `rollout-${sessionId}.jsonl`);
  fs.writeFileSync(nativeFile, [
    { type: 'session_meta', payload: { id: sessionId, cwd, source: 'cli' } },
    { timestamp: new Date().toISOString(), type: 'event_msg', payload: { type: 'item_completed', turn_id: 'first-turn',
      item: { id: 'first-user-message', type: 'UserMessage', content: [{ type: 'text', text: 'first native request' }] } } },
    { timestamp: new Date().toISOString(), type: 'event_msg', payload: { type: 'agent_message', message: 'native answer' } },
  ].map((row) => JSON.stringify(row)).join('\n') + '\n');
  const hook = path.join(temporary, 'hook.cjs'); fs.writeFileSync(hook, hookSource);
  const invoke = (event, extraEnv = {}, body = {}) => spawnSync(process.execPath,
    [hook, '--provider', 'codex', '--event', event, '--provider-home', providerHome], {
      env: { ...process.env, WEACON_TASK_CONTEXT_TOKEN: '', WEACON_MANAGED_SESSION: '', ...extraEnv },
      input: JSON.stringify({ session_id: sessionId, cwd, transcript_path: nativeFile, prompt: 'untrusted hook prompt', ...body }), encoding: 'utf8',
    });
  const queueFiles = () => fs.readdirSync(path.join(localChatsRoot(), 'queue')).filter((name) => name.endsWith('.json'));
  try {
    configureHome('codex', providerHome, true);
    await t.test('plugin readiness uses live authenticated Platform response', async () => {
      const status = await localPluginStatus();
      assert.equal(status.connected, true); assert.equal(status.platformSupported, true);
      assert.ok(status.resources.hookSource.includes('installation.json'));
      assert.ok(status.resources.skills.some((skill) => skill.files['.weacon-managed.json']));
    });
    await t.test('exact installed hook queues private events and skips managed sessions', async () => {
      assert.equal(invoke('SessionStart').status, 0);
      assert.equal(queueFiles().length, 1);
      assert.equal(fs.statSync(path.join(localChatsRoot(), 'queue')).mode & 0o777, 0o700);
      const eventFile = path.join(localChatsRoot(), 'queue', queueFiles()[0]);
      assert.equal(fs.statSync(eventFile).mode & 0o777, 0o600);
      assert.equal(fs.readFileSync(eventFile, 'utf8').includes('untrusted hook prompt'), false);
      assert.equal(invoke('SessionStart', { WEACON_TASK_CONTEXT_TOKEN: 'managed' }).status, 0);
      assert.equal(invoke('SessionStart', { WEACON_MANAGED_SESSION: '1' }).status, 0);
      assert.equal(invoke('SessionStart', {}, { parent_session_id: 'subagent' }).status, 0);
      assert.equal(queueFiles().length, 1);
    });
    let locator;
    await t.test('resident processor recovers files and reports proven first query', async () => {
      await wakeLocalChats();
      assert.equal(queueFiles().length, 0); assert.equal(requests.length, 1);
      assert.equal(requests[0].firstQuery, 'first native request');
      assert.equal(requests[0].branchKind, 'non_git'); assert.equal(requests[0].runtimeState, 'unknown');
      assert.equal(requests[0].sequence, 1);
      locator = readLocator(requests[0].locatorId);
      assert.equal(locator.chatId, 'chat_12345678'); assert.equal(nativeFirstQuery(locator), 'first native request');
      assert.equal(invoke('Stop').status, 0); await wakeLocalChats();
      assert.equal(requests[1].sequence, 2); assert.equal(requests[1].eventType, 'stop');
    });
    await t.test('history, search and transfer reuse native storage without task homes', async () => {
      const input = { taskId: locator.taskId, chatId: locator.chatId, sessionId, localSession: locator };
      const history = await localChatAction('task-chat-send-codex', { ...input, operation: 'history' });
      assert.equal(history.ok, true); assert.ok(history.result.events.length > 0);
      assert.equal(localSessionFile(locator.taskId, sessionId, 'codex'), nativeFile);
      const search = await chatSearch({ query: 'native request', sessions: [{ ...input, provider: 'codex' }] });
      assert.equal(search.ok, true); assert.ok(search.result.matches.length > 0);
      const snapshot = await chatSessionTransfer({ ...input, provider: 'codex', operation: 'export-init' });
      assert.equal(snapshot.ok, true);
      assert.equal(fs.existsSync(path.join(temporary, '.weacon', 'tasks', locator.taskId)), false);
    });
    await t.test('native tail updates prove running and idle without another Hook', async () => {
      fs.appendFileSync(nativeFile, `${JSON.stringify({ type: 'event_msg', payload: { type: 'task_started' } })}\n`);
      await wakeLocalChats();
      assert.equal(requests.at(-1).eventType, 'native-update');
      assert.equal(requests.at(-1).runtimeState, 'running');
      fs.appendFileSync(nativeFile, `${JSON.stringify({ type: 'event_msg', payload: { type: 'task_complete' } })}\n`);
      await wakeLocalChats();
      assert.equal(requests.at(-1).eventType, 'native-update');
      assert.equal(requests.at(-1).runtimeState, 'idle');
    });
    await t.test('current-session context is explicit and fenced to the active binding', async () => {
      const control = path.join(temporary, '.weacon', 'agent-local-control.json');
      fs.writeFileSync(control, JSON.stringify({ url: 'http://127.0.0.1:1', token: 'local-token', pid: process.pid, bindingFingerprint: fingerprint() }));
      const output = invoke('UserPromptSubmit');
      assert.equal(output.status, 0);
      const context = JSON.parse(output.stdout).hookSpecificOutput;
      assert.equal(context.hookEventName, 'UserPromptSubmit');
      assert.ok(context.additionalContext.includes('<chat-id>chat_12345678</chat-id>'));
      assert.ok(context.additionalContext.includes('<task-id>task_12345678</task-id>'));
      assert.equal(context.additionalContext.includes('local-token'), false);
      assert.deepEqual(localSessionContext('codex', sessionId, providerHome), { provider: 'codex', chatId: locator.chatId, taskId: locator.taskId });
      assert.throws(() => localSessionContext('codex', randomUUID(), providerHome), /unavailable/);
      fs.writeFileSync(control, JSON.stringify({ url: 'http://127.0.0.1:1', token: 'local-token', pid: process.pid, bindingFingerprint: 'different-binding' }));
      assert.equal(invoke('SessionStart').stdout, '');
      fs.unlinkSync(control);
      await wakeLocalChats();
    });
    await t.test('Git metadata passes the real Platform parser and invalid records do not block the queue', async () => {
      const git = (...args) => spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8' });
      assert.equal(git('init', '-b', 'feature/test').status, 0);
      rejectNext = 400;
      invoke('Stop'); invoke('UserPromptSubmit'); await wakeLocalChats();
      assert.equal(queueFiles().length, 0);
      assert.equal(requests.at(-1).branchName, 'feature/test');
      assert.equal('repoRoot' in requests.at(-1), false);
      assert.ok(fs.readdirSync(path.join(localChatsRoot(), 'rejected')).length > 0);
    });
    await t.test('transient failures persist an identical receipt across a fresh processor', async () => {
      rejectNext = 503;
      invoke('Stop'); await wakeLocalChats();
      assert.equal(queueFiles().length, 1);
      const attempted = requests.at(-1);
      const file = path.join(localChatsRoot(), 'queue', queueFiles()[0]);
      assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).payload.eventId, attempted.eventId);
      // A fresh module has no in-memory retry/sequence state; durable payload remains authoritative.
      const fresh = await import(`../dist/local-chats/runtime.js?recovery=${randomUUID()}`);
      await fresh.wakeLocalChats();
      assert.equal(queueFiles().length, 0);
      assert.equal(requests.at(-1).eventId, attempted.eventId);
      assert.equal(requests.at(-1).sequence, attempted.sequence);
    });
    await t.test('Claude native identity, initial directory, first user text and stop evidence are validated', async () => {
      const home = path.join(temporary, 'claude-config');
      const id = randomUUID();
      const file = path.join(home, 'projects', 'work', `${id}.jsonl`);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, [
        { type: 'user', sessionId: id, cwd, gitBranch: 'initial-branch', message: { content: [{ type: 'tool_result', content: 'not first query' }] } },
        { type: 'user', sessionId: id, cwd, message: { content: [{ type: 'text', text: 'real Claude request' }] } },
        { type: 'assistant', sessionId: id, message: { stop_reason: 'end_turn', content: [{ type: 'text', text: 'answer' }] } },
      ].map((row) => JSON.stringify(row)).join('\n') + '\n');
      configureHome('claude-code', home, true);
      const record = { eventId: randomUUID(), provider: 'claude-code', providerHome: home, providerHomeKey: homeKey('claude-code', home), bindingFingerprint: fingerprint(), sessionId: id, cwd: temporary, event: 'SessionStart', observedAt: new Date().toISOString(), transcriptPath: file };
      const claude = registerLocator(record);
      assert.equal(claude.cwd, cwd);
      assert.equal(claude.initialBranch.branchName, 'initial-branch');
      assert.equal(nativeFirstQuery(claude), 'real Claude request');
      assert.equal(nativeRuntimeState(claude, 'Stop'), 'idle');
      assert.throws(() => registerLocator({ ...record, transcriptPath: nativeFile }), /unsafe native/);
    });
    await t.test('mutations rejected even when locator omitted', async () => {
      for (const operation of ['turn', 'steer', 'command', 'approve', 'stop']) {
        const result = await localChatAction('task-chat-send-codex', { taskId: locator.taskId, chatId: locator.chatId, sessionId, operation });
        assert.equal(result.ok, false); assert.match(result.error, /LOCAL_CHAT_READ_ONLY/);
      }
      const result = await localChatAction('chat-session-transfer', { taskId: locator.taskId, chatId: locator.chatId, sessionId, provider: 'codex', operation: 'delete-native' });
      assert.equal(result.ok, false); assert.equal(fs.existsSync(nativeFile), true);
    });
    await t.test('local Task identity alone fences managed runtimes and fake history identities', async () => {
      for (const type of ['task-create', 'task-delete', 'task-archive', 'task-add-repo', 'task-script-start', 'task-script-stop', 'task-automation-retry', 'terminal-ticket', 'task-chat-send', 'task-chat-send-codex']) {
        const result = await runAction({ type, payload: { taskId: locator.taskId, chatId: 'new_chat_123', sessionId: null } });
        assert.equal(result.ok, false, type); assert.match(result.error, /LOCAL_CHAT_READ_ONLY/, type);
      }
      for (const input of [
        { taskId: locator.taskId, chatId: locator.chatId },
        { taskId: locator.taskId, chatId: 'wrong_chat_123', sessionId },
        { taskId: locator.taskId, chatId: locator.chatId, sessionId: randomUUID() },
      ]) {
        const result = await runAction({ type: 'task-chat-send-codex', payload: { ...input, operation: 'history' } });
        assert.equal(result.ok, false);
      }
      assert.equal(fs.existsSync(path.join(temporary, '.weacon', 'tasks', locator.taskId)), false);
      assert.equal(fs.existsSync(nativeFile), true);
    });
    await t.test('reject changed inode, arbitrary identity and binding replay', async () => {
      assert.throws(() => resolveLocator({ ...locator, locatorId: '../outside' }), /invalid local locator/);
      assert.throws(() => resolveLocator(locator, 'codex', randomUUID()), /identity mismatch/);
      fs.renameSync(nativeFile, nativeFile + '.saved'); fs.writeFileSync(nativeFile, 'different file');
      assert.throws(() => validateNativeFile(locator), /changed/);
      fs.unlinkSync(nativeFile); fs.renameSync(nativeFile + '.saved', nativeFile);
      process.env.WEACON_AUTH = 'new-owner-binding';
      assert.throws(() => readLocator(locator.locatorId), /binding is unavailable/);
      process.env.WEACON_AUTH = 'binding-for-tests';
    });
    await t.test('same-owner reconnect prefers the current locator while retaining stale-generation fences', async () => {
      for (let index = 0; ; index += 1) {
        process.env.WEACON_AUTH = `new-binding-${index}`;
        const candidate = createHash('sha256').update(JSON.stringify([fingerprint(), 'codex', homeKey('codex', providerHome), sessionId])).digest('hex');
        if (candidate > locator.locatorId) break; // Old generation deterministically sorts before the new one.
      }
      configureHome('codex', providerHome, true);
      const current = registerLocator({ eventId: randomUUID(), provider: 'codex', providerHome, providerHomeKey: homeKey('codex', providerHome), bindingFingerprint: fingerprint(), sessionId, cwd, event: 'SessionStart', observedAt: new Date().toISOString(), transcriptPath: nativeFile });
      Object.assign(current, { taskId: locator.taskId, chatId: locator.chatId, folderId: locator.folderId }); saveLocator(current);
      assert.equal(findLocator(locator.chatId).locatorId, current.locatorId);
      const history = await localChatAction('task-chat-send-codex', { taskId: locator.taskId, chatId: locator.chatId, sessionId, operation: 'history' });
      assert.equal(history.ok, true);
      fs.unlinkSync(path.join(localChatsRoot(), 'locators', `${current.locatorId}.json`));
      const stale = await localChatAction('task-chat-send-codex', { taskId: locator.taskId, chatId: locator.chatId, sessionId, operation: 'history' });
      assert.equal(stale.ok, false); assert.match(stale.error, /binding is unavailable/);
      process.env.WEACON_AUTH = 'binding-for-tests'; configureHome('codex', providerHome, true);
    });
    await t.test('branch probe supports unborn and detached branches', async () => {
      const git = (...args) => spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8' });
      assert.equal((await gitBranch(cwd)).branchName, 'feature/test');
      assert.equal(git('-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '--allow-empty', '-m', 'test').status, 0);
      assert.equal(git('checkout', '--detach').status, 0);
      const branch = await gitBranch(cwd); assert.equal(branch.branchKind, 'detached'); assert.equal(branch.branchKey.length, 40);
    });
  } finally {
    await new Promise((resolve) => server.close(resolve));
    for (const [key, value] of Object.entries(previous)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    fs.rmSync(temporary, { recursive: true, force: true });
  }
});
