import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { chatTurnSystemPrompt, chatSystemPromptSnapshotFile } from '../dist/actions/chat-turn-context.js';
import { chatSessionTransfer } from '../dist/actions/chat-session-transfer.js';
import { captureForkSource, rewriteForkSnapshot, FORK_TOOL_INTERRUPTED } from '../dist/actions/session-fork-snapshot.js';
import { readCodexChildThreadIds, readCodexSessionHistory } from '../dist/actions/session-history.js';
import { taskChatSendPi, listActivePiChatIds, interruptPiTurnsForTask } from '../dist/actions/pi-chat.js';

function fixture(t, provider) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'weacon-live-fork-'));
  const previous = process.env.HOME;
  process.env.HOME = home;
  t.after(() => { if (previous === undefined) delete process.env.HOME; else process.env.HOME = previous; fs.rmSync(home, { recursive: true, force: true }); });
  const taskId = 'task-source-fork';
  const sessionId = crypto.randomUUID();
  const newSessionId = crypto.randomUUID();
  const chatId = crypto.randomUUID();
  const newChatId = crypto.randomUUID();
  const providerHome = path.join(home, '.weacon', 'tasks', taskId, 'sessions', provider === 'claude-code' ? 'claude' : provider);
  const dir = provider === 'claude-code' ? path.join(providerHome, 'projects', 'project') : provider === 'traex' ? path.join(providerHome, 'cli', 'sessions') : path.join(providerHome, 'sessions');
  fs.mkdirSync(dir, { recursive: true });
  const name = provider === 'claude-code' || provider === 'pi' ? `${sessionId}.jsonl` : `rollout-now-${sessionId}.jsonl`;
  const source = path.join(dir, name);
  const target = source.replace(sessionId, newSessionId);
  const payload = { operation: 'fork-native', taskId, chatId, newChatId, sessionId, newSessionId, provider };
  return { home, providerHome, source, target, payload, write: (rows, tail = '') => fs.writeFileSync(source, rows.map(JSON.stringify).join('\n') + '\n' + tail) };
}
const rowsFrom = (file) => fs.readFileSync(file, 'utf8').trim().split('\n').map(JSON.parse);

for (const provider of ['claude-code', 'codex', 'traex', 'pi']) {
  test(`${provider}: preserves the current unfinished turn and closes only missing tool results`, async (t) => {
    const f = fixture(t, provider);
    const id = f.payload.sessionId;
    const pendingId = 'tool-pending';
    let rows;
    if (provider === 'claude-code') {
      rows = [
        { type: 'user', sessionId: id, uuid: 'u1', message: { role: 'user', content: 'current request' } },
        { type: 'assistant', sessionId: id, uuid: 'a1', parentUuid: 'u1', message: { role: 'assistant', content: [{ type: 'text', text: 'current partial answer' }, { type: 'tool_use', id: pendingId, name: 'Bash', input: { command: 'echo must-not-run' } }] } },
      ];
    } else if (provider === 'pi') {
      rows = [
        { type: 'session', version: 3, id },
        { type: 'message', id: 'u1', parentId: null, message: { role: 'user', content: 'current request' } },
        { type: 'message', id: 'a1', parentId: 'u1', message: { role: 'assistant', content: [{ type: 'text', text: 'current partial answer' }, { type: 'toolCall', id: pendingId, name: 'bash', arguments: { command: 'echo must-not-run' } }] } },
      ];
    } else {
      rows = [
        { type: 'session_meta', payload: { id } },
        { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'current request' }] } },
        { type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'current partial answer' }] } },
        { type: 'response_item', payload: { type: 'function_call', call_id: 'tool-finished', name: 'exec_command', arguments: '{}' } },
        { type: 'response_item', payload: { type: 'function_call_output', call_id: 'tool-finished', output: 'real result' } },
        { type: 'response_item', payload: { type: 'function_call', call_id: pendingId, name: 'exec_command', arguments: '{}' } },
      ];
    }
    f.write(rows, '{"type":"unfinished');
    const original = fs.readFileSync(f.source);
    const operation = chatSessionTransfer(f.payload);
    fs.appendFileSync(f.source, '-later"}\n');
    const result = await operation;
    assert.equal(result.ok, true, result.error);
    const cloned = fs.readFileSync(f.target, 'utf8');
    assert(cloned.includes('current request'));
    assert(cloned.includes('current partial answer'));
    assert(!cloned.includes('unfinished'));
    assert.equal(cloned.split(FORK_TOOL_INTERRUPTED).length - 1, 1);
    assert(!cloned.includes(id));
    assert(fs.readFileSync(f.source).subarray(0, original.length).equals(original));
    const repaired = rowsFrom(f.target).at(-1);
    if (provider === 'claude-code') {
      assert.equal(repaired.parentUuid, 'a1');
      assert.equal(repaired.message.content[0].is_error, true);
    } else if (provider === 'pi') {
      assert.equal(repaired.parentId, 'a1');
      assert.equal(repaired.message.isError, true);
    } else {
      assert.equal(repaired.payload.call_id, pendingId);
      assert(cloned.includes('real result'));
    }
    fs.appendFileSync(f.source, '{"future":"source-only"}\n');
    const retry = await chatSessionTransfer(f.payload);
    assert.deepEqual(retry, result);
    assert.equal(fs.readFileSync(f.target, 'utf8'), cloned, 'retry must reuse the original snapshot');
  });
}

test('fixed inode/range excludes appends and path replacement; complete EOF records survive', async (t) => {
  const f = fixture(t, 'claude-code');
  fs.writeFileSync(f.source, '{"text":"完整中文🚀"}');
  const source = captureForkSource(f.source);
  t.after(() => source.close());
  fs.appendFileSync(f.source, '\n{"future":true}\n');
  fs.renameSync(f.source, f.source + '.old');
  fs.writeFileSync(f.source, '{"replacement":true}\n');
  await rewriteForkSnapshot(source, f.target, []);
  assert.deepEqual(rowsFrom(f.target), [{ text: '完整中文🚀' }]);
});

test('corrupt interior records and source truncation fail instead of publishing history', async (t) => {
  const f = fixture(t, 'claude-code');
  fs.writeFileSync(f.source, '{"type":"user"}\ninvalid\n{"type":"assistant"}\n');
  const result = await chatSessionTransfer(f.payload);
  assert.equal(result.ok, false);
  assert.equal(fs.existsSync(f.target), false);
  f.write([{ type: 'user' }]);
  const source = captureForkSource(f.source);
  try {
    fs.truncateSync(f.source, 0);
    await assert.rejects(rewriteForkSnapshot(source, f.target + '.tmp', []), /truncated/);
  } finally { source.close(); }
});

test('Codex sidecar is frozen and inherited, with no subscription to source descendants', async (t) => {
  const f = fixture(t, 'codex');
  f.write([{ type: 'session_meta', payload: { id: f.payload.sessionId } }]);
  const sidecar = path.join(f.providerHome, 'weacon-subagents', `${f.payload.sessionId}.jsonl`);
  fs.mkdirSync(path.dirname(sidecar), { recursive: true });
  fs.writeFileSync(sidecar, JSON.stringify({ event: { method: 'item/completed', params: { threadId: f.payload.sessionId, item: { type: 'collabToolCall', tool: 'spawn_agent', newThreadId: 'source-child' } } } }) + '\n');
  const operation = chatSessionTransfer(f.payload);
  fs.appendFileSync(sidecar, JSON.stringify({ event: { method: 'item/completed', params: { item: { text: 'source future output' } } } }) + '\n');
  assert.equal((await operation).ok, true);
  assert.deepEqual([...readCodexChildThreadIds(f.payload.newSessionId, f.providerHome)], []);
  const history = readCodexSessionHistory(f.payload.newSessionId, f.providerHome);
  assert(!JSON.stringify(history).includes('source future output'));
});

test('concurrent retries reuse one snapshot and copied attachments have independent identities', async (t) => {
  const f = fixture(t, 'claude-code');
  const resourceId = crypto.randomUUID();
  const targetResourceId = crypto.randomUUID();
  const root = path.join(f.home, '.weacon', 'tmp', 'resource', f.payload.chatId);
  fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(path.join(root, resourceId + '.meta.json'), JSON.stringify({ chatId: f.payload.chatId, resourceId, status: 'ready' }));
  fs.writeFileSync(path.join(root, resourceId + '.png'), 'image');
  f.write([{ type: 'user', sessionId: f.payload.sessionId, content: `${f.payload.chatId}/${resourceId}` }]);
  const payload = { ...f.payload, resourceMappings: [{ sourceResourceId: resourceId, targetResourceId }] };
  const results = await Promise.all([chatSessionTransfer(payload), chatSessionTransfer(payload)]);
  assert.equal(results[0].ok, true, results[0].error);
  assert.deepEqual(results[0], results[1]);
  const targetRoot = path.join(path.dirname(root), f.payload.newChatId);
  const metadata = JSON.parse(fs.readFileSync(path.join(targetRoot, targetResourceId + '.meta.json'), 'utf8'));
  assert.equal(metadata.chatId, f.payload.newChatId);
  assert.equal(metadata.resourceId, targetResourceId);
  fs.rmSync(root, { recursive: true });
  assert.equal(fs.readFileSync(path.join(targetRoot, targetResourceId + '.png'), 'utf8'), 'image');
});

test('source identity cannot be reused as the fork identity', async (t) => {
  const f = fixture(t, 'codex');
  f.write([{ type: 'session_meta', payload: { id: f.payload.sessionId } }]);
  for (const input of [{ newChatId: f.payload.chatId }, { newSessionId: f.payload.sessionId }]) {
    assert.equal((await chatSessionTransfer({ ...f.payload, ...input })).ok, false);
  }
  assert(fs.existsSync(f.source));
});

test('a genuinely active Agent turn remains active after fork', async (t) => {
  const f = fixture(t, 'pi');
  const oldPath = process.env.PATH;
  const oldUrl = process.env.WEACON_URL;
  const bin = path.join(f.home, 'bin');
  fs.mkdirSync(bin);
  fs.mkdirSync(path.join(f.home, '.weacon', 'tasks', f.payload.taskId, 'worktree'), { recursive: true });
  fs.writeFileSync(path.join(bin, 'pi'), `#!/usr/bin/env node
const readline = require('node:readline');
if (process.argv.includes('--version')) { console.log('1.0.0'); process.exit(0); }
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const command = JSON.parse(line);
  console.log(JSON.stringify({ type: 'response', id: command.id, command: command.type, success: true,
    data: command.type === 'get_state' ? { model: { provider: 'test', id: 'test', contextWindow: 10000 } } : {} }));
});
`, { mode: 0o755 });
  process.env.PATH = bin + path.delimiter + oldPath;
  delete process.env.WEACON_URL;
  f.write([{ type: 'session', version: 3, id: f.payload.sessionId }, { type: 'message', id: 'u1', message: { role: 'user', content: 'active request' } }]);
  try {
    const started = await taskChatSendPi({ taskId: f.payload.taskId, chatId: f.payload.chatId, sessionId: f.payload.sessionId, text: 'keep running' });
    assert.equal(started.ok, true, started.error);
    assert(listActivePiChatIds().includes(f.payload.chatId));
    const copied = await chatSessionTransfer(f.payload);
    assert.equal(copied.ok, true, copied.error);
    assert(listActivePiChatIds().includes(f.payload.chatId));
    assert(!listActivePiChatIds().includes(f.payload.newChatId));
  } finally {
    interruptPiTurnsForTask(f.payload.taskId);
    const deadline = Date.now() + 3000;
    while (listActivePiChatIds().includes(f.payload.chatId) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10));
    if (oldPath === undefined) delete process.env.PATH; else process.env.PATH = oldPath;
    if (oldUrl === undefined) delete process.env.WEACON_URL; else process.env.WEACON_URL = oldUrl;
  }
});

test('TraeX mutation snapshots preserve native version, turn and ordinal sequencing', async (t) => {
  const f = fixture(t, 'traex');
  f.write([
    { ordinal: 0, type: 'session_meta', payload: { id: f.payload.sessionId } },
    { ordinal: 1, type: 'history_mutation', payload: { version: 1, commit_id: crypto.randomUUID(), turn_id: 'active-turn', operation: 'append', items: [{ type: 'function_call', call_id: 'pending', name: 'Bash', arguments: '{}' }] } },
  ]);
  assert.equal((await chatSessionTransfer(f.payload)).ok, true);
  const tail = rowsFrom(f.target).at(-1);
  assert.equal(tail.ordinal, 2);
  assert.equal(tail.payload.version, 1);
  assert.equal(tail.payload.turn_id, 'active-turn');
  assert.equal(tail.payload.items[0].output, FORK_TOOL_INTERRUPTED);
});

test('Pi repairs the active branch and leaves abandoned branch tools out of context', async (t) => {
  const f = fixture(t, 'pi');
  f.write([
    { type: 'session', version: 3, id: f.payload.sessionId },
    { type: 'message', id: 'u1', parentId: null, message: { role: 'user', content: 'root' } },
    { type: 'message', id: 'old-branch', parentId: 'u1', message: { role: 'assistant', content: [{ type: 'toolCall', id: 'abandoned-tool', name: 'bash' }] } },
    { type: 'message', id: 'active-branch', parentId: 'u1', message: { role: 'assistant', content: [{ type: 'text', text: 'active answer' }] } },
  ]);
  assert.equal((await chatSessionTransfer(f.payload)).ok, true);
  const rows = rowsFrom(f.target);
  assert.equal(rows.length, 4);
  assert.equal(rows.at(-1).id, 'active-branch');
  assert(!JSON.stringify(rows).includes(FORK_TOOL_INTERRUPTED));
});

test('JSON file attachments preserve bytes while ready images added after the platform lookup are remapped', async (t) => {
  const f = fixture(t, 'claude-code');
  const id = crypto.randomUUID();
  const root = path.join(f.home, '.weacon', 'tmp', 'resource', f.payload.chatId);
  fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(path.join(root, id + '.meta.json'), JSON.stringify({ chatId: f.payload.chatId, resourceId: id, status: 'ready' }));
  const contents = '{ invalid JSON attachment ' + f.payload.chatId;
  fs.writeFileSync(path.join(root, id + '.json'), contents);
  f.write([{ type: 'user', message: { content: `${f.payload.chatId}/${id}` } }]);
  const result = await chatSessionTransfer(f.payload);
  assert.equal(result.ok, true, result.error);
  const mapping = result.result.resourceMappings[0];
  assert.equal(mapping.sourceResourceId, id);
  assert.notEqual(mapping.targetResourceId, id);
  assert.equal(fs.readFileSync(path.join(path.dirname(root), f.payload.newChatId, mapping.targetResourceId + '.json'), 'utf8'), contents);
  assert(fs.readFileSync(f.target, 'utf8').includes(mapping.targetResourceId));
});


for (const provider of ['claude-code', 'pi']) {
  test(`${provider}: fork preserves static Bot rules and resumes with the current sender`, async (t) => {
    const f = fixture(t, provider);
    const { taskId, chatId, newChatId, newSessionId } = f.payload;
    f.write(provider === 'pi' ? [{ type: 'session', version: 3, id: f.payload.sessionId }]
      : [{ type: 'user', uuid: 'u1', message: { role: 'user', content: '修复颜色' } }]);
    const actor = (name) => ({ version: 1, actor: { kind: 'user', ssoId: name + '@example.test', name, email: null } });
    const rule = '必须在示例用户明确授权后才执行 commit';
    await chatTurnSystemPrompt({ taskId, chatId, provider, resume: false,
      requirementSystemPrompt: `<weacon-chat-context>${chatId}</weacon-chat-context>\n${rule}`, turnContext: actor('bob') });
    const result = await chatSessionTransfer(f.payload);
    assert.equal(result.ok, true, result.error);
    const snapshot = chatSystemPromptSnapshotFile(taskId, newChatId, provider);
    const beforeRetry = fs.readFileSync(snapshot, 'utf8');
    const resumed = await chatTurnSystemPrompt({ taskId, chatId: newChatId, sessionId: newSessionId,
      provider, resume: true, turnContext: actor('示例用户') });
    assert.ok(resumed.includes(rule));
    assert.ok(resumed.includes(newChatId));
    assert.ok(!resumed.includes(chatId));
    assert.match(resumed, /本轮发起人姓名：示例用户/);
    assert.doesNotMatch(resumed, /bob/);
    assert.equal(fs.statSync(snapshot).mode & 0o777, 0o600);
    assert.deepEqual(await chatSessionTransfer(f.payload), result);
    assert.deepEqual(JSON.parse(fs.readFileSync(snapshot, 'utf8')), JSON.parse(beforeRetry));
    assert.equal((await chatSessionTransfer({ operation: 'delete-native', taskId, chatId: newChatId, sessionId: newSessionId, provider })).ok, true);
    assert.equal(fs.existsSync(snapshot), false);
    assert.equal(fs.existsSync(chatSystemPromptSnapshotFile(taskId, chatId, provider)), true);
  });
}

test('a failed native publish removes the copied Bot snapshot and retry restores it', async (t) => {
  const f = fixture(t, 'claude-code');
  f.write([{ type: 'user', uuid: 'u1', message: { role: 'user', content: 'request' } }]);
  const { taskId, chatId, newChatId } = f.payload;
  await chatTurnSystemPrompt({ taskId, chatId, provider: 'claude-code', resume: false,
    requirementSystemPrompt: '保留提交授权约束', turnContext: { version: 1, actor: { kind: 'unknown' } } });
  const target = chatSystemPromptSnapshotFile(taskId, newChatId, 'claude-code');
  t.mock.method(fs.promises, 'link', async () => { throw new Error('injected native publish failure'); });
  const failure = await chatSessionTransfer(f.payload);
  assert.equal(failure.ok, false);
  assert.equal(fs.existsSync(target), false);
  assert.equal(fs.existsSync(f.target), false);
  t.mock.restoreAll();
  const retry = await chatSessionTransfer(f.payload);
  assert.equal(retry.ok, true, retry.error);
  assert.match(fs.readFileSync(target, 'utf8'), /保留提交授权约束/);
});

test('fork refuses to overwrite an existing static prompt snapshot', async (t) => {
  const f = fixture(t, 'claude-code');
  f.write([{ type: 'user', uuid: 'u1', message: { role: 'user', content: 'request' } }]);
  const target = chatSystemPromptSnapshotFile(f.payload.taskId, f.payload.newChatId, 'claude-code');
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, JSON.stringify({ prompt: 'existing rules' }));
  const result = await chatSessionTransfer(f.payload);
  assert.equal(result.ok, false);
  assert.match(result.error, /target already exists/);
  assert.deepEqual(JSON.parse(fs.readFileSync(target, 'utf8')), { prompt: 'existing rules' });
  assert.equal(fs.existsSync(f.target), false);
});
