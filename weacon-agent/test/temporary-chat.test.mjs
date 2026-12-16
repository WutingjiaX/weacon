import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { runAction } from '../dist/actions/index.js';
import { claudeHomeForSession, codexHomeForSession, taskClaudeHome } from '../dist/actions/provider-homes.js';
import { readTemporaryChat, temporaryChatRoot, withTemporaryChatAction, assertTemporaryChatActive } from '../dist/actions/temporary-chat.js';
import { prependChatSessionMentions } from '../dist/actions/chat-session-transfer.js';
import { taskContextEnv, resolveTaskContext } from '../dist/task-context.js';
import { flushActionLogs } from '../dist/logger.js';

function setup(t) {
  const previous = { HOME: process.env.HOME, WEACON_CLAUDE_CONFIG_DIR: process.env.WEACON_CLAUDE_CONFIG_DIR, CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR, CODEX_HOME: process.env.CODEX_HOME, WEACON_AGENT_LOCAL_URL: process.env.WEACON_AGENT_LOCAL_URL, WEACON_URL: process.env.WEACON_URL };
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'weacon-temporary-chat-'));
  process.env.HOME = home;
  delete process.env.WEACON_URL;
  process.env.WEACON_AGENT_LOCAL_URL = 'http://localhost:1';
  delete process.env.WEACON_CLAUDE_CONFIG_DIR; delete process.env.CLAUDE_CONFIG_DIR; delete process.env.CODEX_HOME;
  t.after(async () => {
    assert.equal(await flushActionLogs(), true, 'finish action logging before removing the fixture Home');
    for (const [key, value] of Object.entries(previous)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    fs.rmSync(home, { recursive: true, force: true });
  });
  const taskId = 'task-temporary-1234';
  const chatId = 'chat-temporary-1234';
  fs.mkdirSync(path.join(home, '.weacon', 'tasks', taskId, 'worktree'), { recursive: true });
  const payload = { taskId, chatId, temporaryChat: { generation: 1 }, provider: 'claude-code', requestId: 'request-temporary-1' };
  return { home, taskId, chatId, payload };
}
const reset = (payload) => runAction({ type: 'chat-session-transfer', payload: { ...payload, operation: 'reset-temporary' } });

test('temporary storage stays isolated from task and legacy sessions, and titles create no history', async (t) => {
  const { home, taskId, payload } = setup(t);
  assert.equal((await reset(payload)).ok, true);
  const ordinary = taskClaudeHome(taskId);
  await withTemporaryChatAction('task-chat-send', payload, async () => {
    assert.equal(claudeHomeForSession(taskId, '11111111-1111-4111-8111-111111111111'), path.join(temporaryChatRoot(taskId), 'current', 'claude'));
    assert.notEqual(claudeHomeForSession(taskId), ordinary);
  });
  const legacyDir = path.join(home, '.claude', 'projects', 'legacy');
  fs.mkdirSync(legacyDir, { recursive: true });
  const sessionId = '11111111-1111-4111-8111-111111111111';
  fs.writeFileSync(path.join(legacyDir, `${sessionId}.jsonl`), '{"type":"user","message":{"content":"secret"}}\n');
  await withTemporaryChatAction('task-chat-send', payload, async () => assert.notEqual(claudeHomeForSession(taskId, sessionId), path.join(home, '.claude')));
  const title = await runAction({ type: 'task-chat-title-generate', payload: { ...payload, text: 'test' } });
  assert.equal(title.result.title, '临时对话');
  assert.equal(fs.existsSync(path.join(temporaryChatRoot(taskId), 'current', 'codex')), false);
});

test('new generation removes exactly the old temporary history, attachments, sidecars and tokens', async (t) => {
  const { home, taskId, chatId, payload } = setup(t);
  await reset(payload);
  const ordinary = taskClaudeHome(taskId);
  fs.writeFileSync(path.join(ordinary, 'keep'), 'ordinary');
  const root = temporaryChatRoot(taskId);
  const files = [path.join(root, 'current', 'claude', 'history.jsonl'), path.join(home, '.weacon', 'tmp', 'resource', chatId, 'image.png'), path.join(home, '.weacon', 'tasks', taskId, 'message-deliveries', chatId, 'receipt.json')];
  for (const file of files) { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, 'old'); }
  const token = taskContextEnv(taskId, 'claude-code', chatId).WEACON_TASK_CONTEXT_TOKEN;
  assert.ok(resolveTaskContext(token));
  const next = { ...payload, chatId: 'chat-temporary-next', temporaryChat: { generation: 2 }, previousChatId: chatId, previousGeneration: 1, requestId: 'request-temporary-2', provider: 'codex' };
  const result = await reset(next);
  assert.equal(result.ok, true, result.error);
  for (const file of files) assert.equal(fs.existsSync(file), false);
  assert.equal(fs.readFileSync(path.join(ordinary, 'keep'), 'utf8'), 'ordinary');
  assert.equal(resolveTaskContext(token), null);
  assert.deepEqual(await reset(next), result);
  await withTemporaryChatAction('task-chat-send-codex', next, async () => assert.equal(codexHomeForSession(taskId), path.join(root, 'current', 'codex')));
  assert.equal((await runAction({ type: 'task-chat-send', payload: { ...payload, operation: 'interaction-state' } })).ok, false);
  assert.equal((await runAction({ type: 'task-chat-send', payload: { taskId, chatId, operation: 'interaction-state' } })).ok, false);
});

test('reset fences accepted delayed setup before deleting storage and prevents resurrection', async (t) => {
  const { taskId, chatId, payload } = setup(t);
  await reset(payload);
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const action = withTemporaryChatAction('task-chat-send', payload, async () => {
    await gate;
    assert.throws(() => taskClaudeHome(taskId), /TEMPORARY_CHAT_REPLACED/);
  });
  const resetting = reset({ ...payload, chatId: 'chat-temporary-next', temporaryChat: { generation: 2 }, previousChatId: chatId, previousGeneration: 1, requestId: 'request-temporary-2' });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(readTemporaryChat(taskId).state, 'resetting');
  release(); await action;
  assert.equal((await resetting).ok, true);
  assert.equal(fs.existsSync(path.join(temporaryChatRoot(taskId), 'current')), false);
});

test('reset retries require identical identities; stale and competing generations cannot overwrite current', async (t) => {
  const { taskId, chatId, payload } = setup(t);
  await reset(payload);
  assert.equal((await reset({ ...payload, chatId: 'different-chat-id' })).ok, false);
  assert.equal((await reset({ ...payload, requestId: 'different-request' })).ok, false);
  assert.equal(readTemporaryChat(taskId).chatId, chatId);
  const next = { ...payload, temporaryChat: { generation: 2 }, chatId: 'chat-temporary-next', previousChatId: chatId, previousGeneration: 1, requestId: 'request-next' };
  const results = await Promise.all([reset(next), reset({ ...next, chatId: 'chat-competing-next', requestId: 'request-competing' })]);
  assert.deepEqual(results.map((result) => result.ok), [true, false]);
  assert.equal((await reset(payload)).ok, false);
});

test('temporary consumer can read an ordinary chat reference without changing its own provider home', async (t) => {
  const { taskId, payload } = setup(t); await reset(payload);
  const sourceTask = 'ordinary-source-task';
  const sourceChat = 'ordinary-source-chat';
  const sourceSession = '11111111-1111-4111-8111-111111111111';
  const dir = path.join(taskClaudeHome(sourceTask), 'projects', 'project');
  fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(path.join(dir, `${sourceSession}.jsonl`), 'ordinary');
  await withTemporaryChatAction('task-chat-send', payload, async () => {
    const text = prependChatSessionMentions(`@chat:${sourceChat} inspect`, [{ kind: 'chat', chatId: sourceChat, taskId: sourceTask, sessionId: sourceSession, provider: 'claude-code', source: 'local' }], { taskId, chatId: payload.chatId });
    assert.match(text, /weacon-chat-session/); assert.match(text, /ordinary-source-task/);
    assert.match(taskClaudeHome(taskId), /temporary\/current\/claude$/);
    assertTemporaryChatActive();
  });
});

test('reset recovers durable resetting state and refuses a new requestId while cleanup is incomplete', async (t) => {
  const { taskId, chatId, payload } = setup(t); await reset(payload);
  const runtimeDir = path.join(temporaryChatRoot(taskId), 'runtimes');
  fs.mkdirSync(runtimeDir, { recursive: true }); fs.writeFileSync(path.join(runtimeDir, '12345.json'), '{');
  const next = { ...payload, chatId: 'chat-temporary-next', temporaryChat: { generation: 2 }, previousChatId: chatId, previousGeneration: 1, requestId: 'request-next' };
  assert.equal((await reset(next)).ok, false);
  assert.equal(readTemporaryChat(taskId).state, 'resetting');
  assert.equal((await reset({ ...next, requestId: 'different-request' })).ok, false);
  fs.rmSync(path.join(runtimeDir, '12345.json'));
  assert.equal((await reset(next)).ok, true);
  assert.equal(readTemporaryChat(taskId).state, 'ready');
});

test('reset kills a journaled writer even when no live Agent runtime map owns it', { skip: process.platform === 'win32' }, async (t) => {
  const { spawn } = await import('node:child_process');
  const { once } = await import('node:events');
  const { journalTemporaryProcess } = await import('../dist/actions/temporary-chat-processes.js');
  const { taskId, chatId, payload } = setup(t); await reset(payload);
  const root = temporaryChatRoot(taskId);
  const output = path.join(root, 'current', 'writer', 'history');
  let child;
  await withTemporaryChatAction('task-chat-send', payload, async () => {
    const source = 'const fs=require("fs"),p=require("path"); const file=process.argv[1]; function write(){fs.mkdirSync(p.dirname(file),{recursive:true});fs.appendFileSync(file,"history\\n");} write(); console.log("ready"); setInterval(write,5);';
    child = spawn(process.execPath, ['-e', source, output], { detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    t.after(() => { try { process.kill(-child.pid, 'SIGKILL'); } catch {} });
    journalTemporaryProcess(child, taskId);
    await once(child.stdout, 'data');
  });
  const exited = once(child, 'close');
  const next = { ...payload, chatId: 'chat-temporary-next', temporaryChat: { generation: 2 }, previousChatId: chatId, previousGeneration: 1, requestId: 'request-next' };
  assert.equal((await reset(next)).ok, true);
  await exited;
  assert.equal(fs.existsSync(output), false);
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(fs.existsSync(output), false);
  assert.equal(fs.existsSync(path.join(root, 'runtimes')), false);
});

test('reset fences a Claude turn delayed before spawn by its started callback', { timeout: 15_000 }, async (t) => {
  const http = await import('node:http');
  const { once } = await import('node:events');
  const { listActiveChatIds } = await import('../dist/actions/tasks.js');
  const { home, taskId, chatId, payload } = setup(t); await reset(payload);
  const previousUrl = process.env.WEACON_URL;
  t.after(() => { if (previousUrl === undefined) delete process.env.WEACON_URL; else process.env.WEACON_URL = previousUrl; });
  fs.mkdirSync(path.join(home, '.weacon', 'tasks', taskId, 'worktree'), { recursive: true });
  let release;
  let seen;
  const received = new Promise((resolve) => { seen = resolve; });
  const server = http.createServer((req, res) => {
    req.resume(); req.once('end', () => { release = () => { res.writeHead(200); res.end('{}'); }; seen(); });
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  process.env.WEACON_URL = `http://127.0.0.1:${server.address().port}`;
  const accepted = await runAction({ type: 'task-chat-send', actionId: 'temporary-delayed-started', payload: { ...payload, operation: 'turn', sessionId: '11111111-1111-4111-8111-111111111111', text: 'hello', subagentEnabled: false } });
  assert.equal(accepted.ok, true, accepted.error);
  await received;
  const resetting = reset({ ...payload, chatId: 'chat-temporary-next', temporaryChat: { generation: 2 }, previousChatId: chatId, previousGeneration: 1, requestId: 'request-next' });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(readTemporaryChat(taskId).state, 'resetting');
  release();
  const result = await resetting;
  assert.equal(result.ok, true, result.error);
  assert.equal(listActiveChatIds().includes(chatId), false);
  assert.equal(fs.existsSync(path.join(temporaryChatRoot(taskId), 'current')), false);
});

test('reset drains a real Codex manager initialization and prevents its delayed query from running', { timeout: 15_000, skip: process.platform === 'win32' }, async (t) => {
  const { home, taskId, chatId, payload } = setup(t);
  payload.provider = 'codex';
  await reset(payload);
  fs.mkdirSync(path.join(home, '.weacon', 'tasks', taskId, 'worktree'), { recursive: true });
  const previousPath = process.env.PATH;
  t.after(() => { process.env.PATH = previousPath; });
  const bin = path.join(home, 'bin'); fs.mkdirSync(bin);
  const gate = path.join(home, 'gate'); const marker = path.join(home, 'manager-started'); const queries = path.join(home, 'queries');
  fs.writeFileSync(gate, 'wait');
  const source = `#!${process.execPath}\nconst fs = require('node:fs'), readline = require('node:readline');
if (process.argv.includes('--help')) { console.log('app-server'); process.exit(0); }
if (!process.argv.includes('--stdio')) process.exit(0);
fs.writeFileSync(${JSON.stringify(marker)}, 'started');
readline.createInterface({input: process.stdin}).on('line', (line) => { const m=JSON.parse(line); if(m.method==='initialize') { const timer=setInterval(()=>{ if(!fs.existsSync(${JSON.stringify(gate)})){clearInterval(timer);console.log(JSON.stringify({id:m.id,result:{}}));}},5); } else if(m.id) { fs.appendFileSync(${JSON.stringify(queries)},m.method+'\\n');console.log(JSON.stringify({id:m.id,result:{}})); } });\n`;
  fs.writeFileSync(path.join(bin, 'codex'), source, { mode: 0o700 }); process.env.PATH = `${bin}:${previousPath}`;
  const pending = runAction({ type: 'task-chat-send-codex', payload: { ...payload, operation: 'options' } });
  const deadline = Date.now() + 5_000;
  while (!fs.existsSync(marker)) { if (Date.now() > deadline) throw new Error('fake manager did not start'); await new Promise((resolve) => setTimeout(resolve, 10)); }
  const resetting = reset({ ...payload, chatId: 'chat-temporary-next', temporaryChat: { generation: 2 }, previousChatId: chatId, previousGeneration: 1, requestId: 'request-next' });
  await new Promise((resolve) => setImmediate(resolve));
  fs.rmSync(gate);
  const rejected = await pending;
  assert.equal(rejected.ok, false);
  assert.match(rejected.error, /TEMPORARY_CHAT_REPLACED/);
  const result = await resetting;
  assert.equal(result.ok, true, result.error);
  assert.equal(fs.existsSync(queries), false, fs.existsSync(queries) ? fs.readFileSync(queries, 'utf8') : '');
  assert.equal(fs.existsSync(path.join(temporaryChatRoot(taskId), 'current')), false);
});

test('a Task deleted while reset awaits accepted work cannot be recreated by late publication', async (t) => {
  const { home, taskId, chatId, payload } = setup(t); await reset(payload);
  let release;
  const action = withTemporaryChatAction('task-chat-send', payload, () => new Promise((resolve) => { release = resolve; }));
  const next = { ...payload, chatId: 'chat-temporary-next', temporaryChat: { generation: 2 }, previousChatId: chatId, previousGeneration: 1, requestId: 'request-next' };
  const resetting = reset(next);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(readTemporaryChat(taskId).state, 'resetting');
  assert.equal((await runAction({ type: 'task-delete', payload: { taskId } })).ok, true);
  const { assertTemporaryTaskWritable } = await import('../dist/actions/tasks.js');
  assert.throws(() => assertTemporaryTaskWritable(taskId), /deleting|archived/);
  const taskRoot = path.join(home, '.weacon', 'tasks', taskId);
  const deadline = Date.now() + 5_000;
  while (fs.existsSync(taskRoot)) { if (Date.now() > deadline) throw new Error('Task delete did not finish'); await new Promise((resolve) => setTimeout(resolve, 10)); }
  release(); await action;
  assert.equal((await resetting).ok, false);
  assert.equal(fs.existsSync(taskRoot), false);
  assert.equal((await reset(next)).ok, false);
  assert.equal(fs.existsSync(taskRoot), false);
  await new Promise((resolve) => setImmediate(resolve));
});

test('a Task archived while reset awaits accepted work stays archived and cannot publish a ready slot', async (t) => {
  const { home, taskId, chatId, payload } = setup(t); await reset(payload);
  let release;
  const action = withTemporaryChatAction('task-chat-send', payload, () => new Promise((resolve) => { release = resolve; }));
  const next = { ...payload, chatId: 'chat-temporary-next', temporaryChat: { generation: 2 }, previousChatId: chatId, previousGeneration: 1, requestId: 'request-next' };
  const resetting = reset(next);
  await new Promise((resolve) => setImmediate(resolve));
  const archived = await runAction({ type: 'task-archive', payload: { taskId, expectedRepos: [] } });
  assert.equal(archived.ok, true, archived.error);
  release(); await action;
  assert.equal((await resetting).ok, false);
  assert.equal(readTemporaryChat(taskId).state, 'resetting');
  assert.equal(fs.existsSync(path.join(home, '.weacon', 'tasks', taskId, 'worktree')), false);
  assert.equal((await reset(next)).ok, false);
});

test('Task delete reaps journaled temporary writers before removing the workspace', { skip: process.platform === 'win32' }, async (t) => {
  const { spawn } = await import('node:child_process');
  const { once } = await import('node:events');
  const { journalTemporaryProcess } = await import('../dist/actions/temporary-chat-processes.js');
  const { home, taskId, payload } = setup(t); await reset(payload);
  let child;
  await withTemporaryChatAction('task-chat-send', payload, async () => {
    child = spawn(process.execPath, ['-e', 'console.log("ready");setInterval(()=>{},1000)'], { detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    t.after(() => { try { process.kill(-child.pid, 'SIGKILL'); } catch {} });
    journalTemporaryProcess(child, taskId); await once(child.stdout, 'data');
  });
  const exited = once(child, 'close');
  assert.equal((await runAction({ type: 'task-delete', payload: { taskId } })).ok, true);
  await exited;
  const taskRoot = path.join(home, '.weacon', 'tasks', taskId);
  const deadline = Date.now() + 5_000;
  while (fs.existsSync(taskRoot)) { if (Date.now() > deadline) throw new Error('Task delete did not finish'); await new Promise((resolve) => setTimeout(resolve, 10)); }
  assert.equal(fs.existsSync(taskRoot), false);
  await new Promise((resolve) => setImmediate(resolve));
});

test('retired Chat cleanup without a generation can finish pending User reference cleanup without reviving history', async (t) => {
  const { home, taskId, chatId, payload } = setup(t); await reset(payload);
  const referenceId = 'user-reference-temporary';
  const init = await runAction({ type: 'chat-session-transfer', payload: { ...payload, operation: 'user-reference-init', referenceId } });
  assert.equal(init.ok, true, init.error);
  const previousRoot = path.join(home, '.weacon', 'tasks', taskId, 'worktree', '.weacon-context', 'user-sessions', chatId);
  assert.equal(fs.existsSync(previousRoot), true);
  assert.equal((await reset({ ...payload, chatId: 'chat-temporary-next', temporaryChat: { generation: 2 }, previousChatId: chatId, previousGeneration: 1, requestId: 'request-next' })).ok, true);
  const cleanup = { type: 'chat-session-transfer', payload: { taskId, chatId, operation: 'user-reference-cleanup', referenceId } };
  assert.equal((await runAction(cleanup)).ok, true);
  assert.equal((await runAction(cleanup)).ok, true);
  assert.equal(fs.existsSync(previousRoot), false);
  assert.equal(fs.existsSync(path.join(temporaryChatRoot(taskId), 'current')), false);
  assert.equal((await runAction({ type: 'chat-session-transfer', payload: { taskId, chatId, operation: 'user-reference-init', referenceId } })).ok, false);
});

test('temporary Claude inherits only the Task safe state snapshot without mutating the ordinary home', async (t) => {
  const { home, taskId, payload } = setup(t); await reset(payload);
  const ordinary = taskClaudeHome(taskId);
  const taskState = JSON.stringify({ mcpServers: { taskMcp: { command: 'task-mcp' } }, autoConnectIde: true, projects: { '/secret': { sessionId: 'old' } }, recentSessions: ['old'] });
  fs.writeFileSync(path.join(ordinary, '.claude.json'), taskState);
  fs.writeFileSync(path.join(home, '.claude.json'), JSON.stringify({ mcpServers: { globalMcp: { command: 'global-mcp' } } }));
  await withTemporaryChatAction('task-chat-send', payload, async () => {
    const temporary = taskClaudeHome(taskId);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(temporary, '.claude.json'), 'utf8')), { mcpServers: { taskMcp: { command: 'task-mcp' } }, autoConnectIde: true });
  });
  assert.equal(fs.readFileSync(path.join(ordinary, '.claude.json'), 'utf8'), taskState);
});

test('a genuine Claude setup error after started emits chat-failed with no fabricated native session', { timeout: 15_000 }, async (t) => {
  const http = await import('node:http');
  const { once } = await import('node:events');
  const { home, taskId, payload } = setup(t); await reset(payload);
  const ordinary = taskClaudeHome(taskId);
  fs.writeFileSync(path.join(ordinary, '.claude.json'), '{}');
  let finish;
  const terminal = new Promise((resolve) => { finish = resolve; });
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.once('end', () => {
      const event = JSON.parse(body);
      if (event.type === 'started') {
        fs.rmSync(path.join(temporaryChatRoot(taskId), 'current', 'claude', '.claude.json'));
        fs.writeFileSync(path.join(ordinary, '.claude.json'), '{broken');
      }
      if (event.type === 'chat-failed') finish(event);
      res.writeHead(200); res.end('{}');
    });
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  process.env.WEACON_URL = `http://127.0.0.1:${server.address().port}`;
  const accepted = await runAction({ type: 'task-chat-send', actionId: 'temporary-setup-error', payload: { ...payload, operation: 'turn', sessionId: '11111111-1111-4111-8111-111111111111', text: 'hello' } });
  assert.equal(accepted.ok, true, accepted.error);
  const failed = await terminal;
  assert.match(failed.payload.error, /cannot initialize task Claude state/);
  assert.equal(failed.payload.sessionExists, false);
  const { listActiveChatIds } = await import('../dist/actions/tasks.js');
  assert.equal(listActiveChatIds().includes(payload.chatId), false);
});

function byMain(payload, mainChatId, provider = 'claude-code') {
  return { ...payload, chatId: `temporary-${mainChatId}`, requestId: `reset-${mainChatId}`, provider, temporaryChat: { generation: 1, mainChatId } };
}
function nextScope(payload) {
  return { ...payload, chatId: `${payload.chatId}-next`, requestId: `${payload.requestId}-next`,
    previousChatId: payload.chatId, previousGeneration: payload.temporaryChat.generation,
    temporaryChat: { ...payload.temporaryChat, generation: payload.temporaryChat.generation + 1 } };
}
test('each main Chat owns independent generations and homes while legacy Task slot stays compatible', async (t) => {
  const { taskId, payload } = setup(t);
  const a = byMain(payload, 'main-a'); const b = byMain(payload, 'main-b');
  for (const input of [payload, a, b]) assert.equal((await reset(input)).ok, true);
  const files = [payload, a, b].map((input) => path.join(temporaryChatRoot(taskId, input.temporaryChat.mainChatId), 'current', 'claude', 'history'));
  for (const file of files) { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, 'history'); }
  const result = await reset(nextScope(a));
  assert.equal(result.ok, true, result.error); assert.equal(result.result.mainChatId, 'main-a');
  assert.equal(fs.existsSync(files[0]), true); assert.equal(fs.existsSync(files[1]), false); assert.equal(fs.existsSync(files[2]), true);
  for (const input of [payload, b]) await withTemporaryChatAction('task-chat-send', input, async () => assertTemporaryChatActive());
  assert.equal((await reset(nextScope(b))).ok, true);
  assert.equal(readTemporaryChat(taskId).generation, 1);
  assert.equal(readTemporaryChat(taskId, 'main-a').generation, 2);
  assert.equal(readTemporaryChat(taskId, 'main-b').generation, 2);
  await assert.rejects(withTemporaryChatAction('task-chat-send', a, async () => {}), /REPLACED/);
  await assert.rejects(withTemporaryChatAction('task-chat-send', { ...b, temporaryChat: { ...b.temporaryChat, mainChatId: 'main-a' } }, async () => {}), /REPLACED/);
});

test('all five providers route options and native homes to the owning main scope', async (t) => {
  const { taskId, payload } = setup(t);
  const { traexHomeForSession, piHomeForSession } = await import('../dist/actions/provider-homes.js');
  const { dshHome, dshMetadata } = await import('../dist/dsh/config.js');
  const { readOrdinaryChatReference } = await import('../dist/actions/temporary-chat.js');
  const homes = { 'claude-code': () => claudeHomeForSession(taskId), codex: () => codexHomeForSession(taskId),
    traex: () => traexHomeForSession(taskId), pi: () => piHomeForSession(taskId), dsh: (input) => dshHome(taskId, input.chatId) };
  for (const [provider, home] of Object.entries(homes)) {
    const input = byMain(payload, `main-${provider}`, provider);
    assert.equal((await reset(input)).ok, true);
    const action = provider === 'claude-code' ? 'task-chat-send' : `task-chat-send-${provider}`;
    await withTemporaryChatAction(action, input, async () => {
      assert.equal(home(input), path.join(temporaryChatRoot(taskId, input.temporaryChat.mainChatId), 'current', provider === 'claude-code' ? 'claude' : provider));
      if (provider === 'dsh') assert.match(dshMetadata(taskId, input.chatId), /current\/dsh-metadata$/);
      assert.throws(() => readOrdinaryChatReference(taskId, input.chatId, () => ''), /cannot be referenced/);
    });
    if (provider !== 'claude-code') await assert.rejects(withTemporaryChatAction('task-chat-send', input, async () => {}), /provider mismatch/);
    assert.equal((await runAction({ type: action, payload: { taskId, chatId: input.chatId, operation: 'interaction-state' } })).ok, false);
    assert.equal((await runAction({ type: 'chat-session-transfer', payload: { ...input, operation: 'delete-native' } })).ok, false);
  }
});

test('parallel scoped writers survive another main reset and durable journal replay', { skip: process.platform === 'win32' }, async (t) => {
  const { spawn } = await import('node:child_process'); const { once } = await import('node:events');
  const { journalTemporaryProcess } = await import('../dist/actions/temporary-chat-processes.js');
  const { taskId, payload } = setup(t);
  const inputs = [byMain(payload, 'writer-a'), byMain(payload, 'writer-b')];
  const children = [];
  for (const input of inputs) {
    assert.equal((await reset(input)).ok, true);
    await withTemporaryChatAction('task-chat-send', input, async () => {
      const child = spawn(process.execPath, ['-e', 'console.log("ready");setInterval(()=>{},1000)'], { detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
      children.push(child); t.after(() => { try { process.kill(-child.pid, 'SIGKILL'); } catch {} });
      journalTemporaryProcess(child, taskId); await once(child.stdout, 'data');
    });
  }
  const aExit = once(children[0], 'close');
  assert.equal((await reset(nextScope(inputs[0]))).ok, true); await aExit;
  assert.doesNotThrow(() => process.kill(children[1].pid, 0));
  const bExit = once(children[1], 'close');
  assert.equal((await reset(nextScope(inputs[1]))).ok, true); await bExit;
});

test('deleting a main Chat cleans only its temporary history and permanently rejects late resets', async (t) => {
  const { taskId, payload } = setup(t);
  const a = byMain(payload, 'delete-main-a'); const b = byMain(payload, 'delete-main-b');
  for (const input of [payload, a, b]) assert.equal((await reset(input)).ok, true);
  const result = await runAction({ type: 'chat-session-transfer', payload: { taskId, chatId: 'delete-main-a', provider: 'claude-code', operation: 'delete-native' } });
  assert.equal(result.ok, true, result.error);
  assert.equal(readTemporaryChat(taskId, 'delete-main-a'), null);
  assert.equal(readTemporaryChat(taskId, 'delete-main-b').chatId, b.chatId);
  assert.equal(readTemporaryChat(taskId).chatId, payload.chatId);
  assert.equal((await reset(a)).ok, false);
  assert.equal((await reset(nextScope(a))).ok, false);
  assert.equal((await runAction({ type: 'task-chat-send', payload: { taskId, chatId: a.chatId, operation: 'interaction-state' } })).ok, false);
});

test('main scopes reset independently of accepted work in another scope and survive Agent restart', async (t) => {
  const { spawnSync } = await import('node:child_process');
  const { home, taskId, payload } = setup(t); const a = byMain(payload, 'independent-a'); const b = byMain(payload, 'independent-b');
  for (const input of [a, b]) assert.equal((await reset(input)).ok, true);
  let release;
  const action = withTemporaryChatAction('task-chat-send', b, async () => {
    await new Promise((resolve) => { release = resolve; }); assertTemporaryChatActive();
  });
  const outcome = await Promise.race([reset(nextScope(a)), new Promise((resolve) => setTimeout(() => resolve(null), 500))]);
  release(); await action; assert.ok(outcome); assert.equal(outcome.ok, true, outcome.error);
  const url = new URL('../dist/actions/index.js', import.meta.url).href;
  const source = `import {runAction} from ${JSON.stringify(url)};const result=await runAction({type:'task-chat-send',payload:${JSON.stringify({ taskId, chatId: a.chatId, operation: 'interaction-state' })}});console.log(JSON.stringify(result));`;
  const restart = spawnSync(process.execPath, ['--input-type=module', '-e', source], { encoding: 'utf8', env: { ...process.env, HOME: home } });
  assert.equal(restart.status, 0, restart.stderr);
  assert.equal(JSON.parse(restart.stdout.trim()).ok, false);
});

test('main deletion racing a reset cannot publish a new ready scope', async (t) => {
  const { taskId, payload } = setup(t); const a = byMain(payload, 'race-main'); await reset(a);
  let release;
  const pending = withTemporaryChatAction('task-chat-send', a, () => new Promise((resolve) => { release = resolve; }));
  const resetting = reset(nextScope(a)); await new Promise((resolve) => setImmediate(resolve));
  const deleting = runAction({ type: 'chat-session-transfer', payload: { taskId, chatId: 'race-main', provider: 'claude-code', operation: 'delete-native' } });
  await new Promise((resolve) => setImmediate(resolve)); release(); await pending;
  assert.equal((await resetting).ok, false); const removed = await deleting; assert.equal(removed.ok, true, removed.error);
  assert.equal(readTemporaryChat(taskId, 'race-main'), null); assert.equal((await reset(a)).ok, false);
});

test('TraeX managers reset only one temporary Chat while another main keeps its process', { skip: process.platform === 'win32' }, async (t) => {
  const { taskId, home, payload } = setup(t);
  const { traexHomeForSession } = await import('../dist/actions/provider-homes.js');
  const { traexAppServerForHome, shutdownAllTraexAppServers } = await import('../dist/traex-app-server.js');
  const previousPath = process.env.PATH; t.after(async () => { process.env.PATH = previousPath; await shutdownAllTraexAppServers(); });
  const bin = path.join(home, 'bin'); fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'traex'), `#!${process.execPath}\nconst readline=require('node:readline');readline.createInterface({input:process.stdin}).on('line',line=>{const m=JSON.parse(line);if(m.id)console.log(JSON.stringify({id:m.id,result:{pid:process.pid}}));});\n`, { mode: 0o700 });
  process.env.PATH = `${bin}:${previousPath}`;
  const a = byMain(payload, 'traex-a', 'traex'); const b = byMain(payload, 'traex-b', 'traex');
  const pids = [];
  for (const input of [a, b]) {
    await reset(input);
    await withTemporaryChatAction('task-chat-send-traex', input, async () => {
      const manager = traexAppServerForHome(traexHomeForSession(taskId), taskId, input.chatId);
      pids.push((await manager.request('test/pid')).pid);
    });
  }
  assert.notEqual(pids[0], pids[1]);
  const result = await reset(nextScope(a)); assert.equal(result.ok, true, result.error);
  await withTemporaryChatAction('task-chat-send-traex', b, async () => {
    const manager = traexAppServerForHome(traexHomeForSession(taskId), taskId, b.chatId);
    assert.equal((await manager.request('test/pid')).pid, pids[1]);
  });
  assert.throws(() => process.kill(pids[0], 0)); assert.doesNotThrow(() => process.kill(pids[1], 0));
});

test('late main delete never recreates an already deleted Task directory', async (t) => {
  const { home, taskId } = setup(t);
  const root = path.join(home, '.weacon', 'tasks', taskId); fs.rmSync(root, { recursive: true, force: true });
  const response = await runAction({ type: 'chat-session-transfer', payload: { taskId, chatId: 'late-main-delete', provider: 'claude-code', operation: 'delete-native' } });
  assert.equal(response.ok, true, response.error);
  assert.equal(fs.existsSync(root), false);
});

test('Task deletion reaps journaled writers from legacy and every main scope', { skip: process.platform === 'win32' }, async (t) => {
  const { spawn } = await import('node:child_process'); const { once } = await import('node:events');
  const { journalTemporaryProcess } = await import('../dist/actions/temporary-chat-processes.js');
  const { home, taskId, payload } = setup(t); const children = [];
  for (const input of [payload, byMain(payload, 'delete-writer-a'), byMain(payload, 'delete-writer-b')]) {
    assert.equal((await reset(input)).ok, true);
    await withTemporaryChatAction('task-chat-send', input, async () => {
      const child = spawn(process.execPath, ['-e', 'console.log("ready");setInterval(()=>{},1000)'], { detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
      children.push(child); t.after(() => { try { process.kill(-child.pid, 'SIGKILL'); } catch {} });
      journalTemporaryProcess(child, taskId); await once(child.stdout, 'data');
    });
  }
  const exited = children.map((child) => once(child, 'close'));
  const deleted = await runAction({ type: 'task-delete', payload: { taskId } }); assert.equal(deleted.ok, true, deleted.error);
  await Promise.all(exited);
  const root = path.join(home, '.weacon', 'tasks', taskId); const deadline = Date.now() + 5000;
  while (fs.existsSync(root)) { if (Date.now() > deadline) throw new Error('Task cleanup did not complete'); await new Promise((resolve) => setTimeout(resolve, 10)); }
  assert.equal(fs.existsSync(root), false);
});
