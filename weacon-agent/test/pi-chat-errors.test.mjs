import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { configureWsCallbackTransport } from '../dist/callback.js';
import { taskChatSendPi, interruptAllPiTurns } from '../dist/actions/pi-chat.js';
import { piErrorText, readPiFileHistory, PI_EMPTY_REPLY } from '../dist/actions/pi-session-history.js';

const denied = '403 Access denied for model';
const failed = (errorMessage, content = []) => ({ role: 'assistant', stopReason: 'error', errorMessage, content });
const answer = (text) => ({ role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text }] });

test('Pi reports only the settled result, including failures with a clean process exit', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'weacon-pi-errors-'));
  const previous = { ...process.env };
  t.after(() => {
    interruptAllPiTurns();
    process.env = previous;
    fs.rmSync(home, { recursive: true, force: true });
  });
  const taskId = 'task-pi-errors';
  fs.mkdirSync(path.join(home, '.weacon', 'tasks', taskId, 'worktree'), { recursive: true });
  process.env.HOME = home;
  process.env.PATH = home + path.delimiter + previous.PATH;
  delete process.env.PI_CODING_AGENT_DIR;
  process.env.WEACON_URL = 'http://127.0.0.1:1';
  const callbacks = [];
  configureWsCallbackTransport(async (body) => { callbacks.push(body); return true; });
  fs.writeFileSync(path.join(home, 'pi'), `#!/usr/bin/env node
import readline from 'node:readline';
if (process.argv.includes('--version')) { console.log('1.0.0'); process.exit(0); }
const emit = value => console.log(JSON.stringify(value));
readline.createInterface({ input: process.stdin }).on('line', line => {
  const { type, id, message } = JSON.parse(line);
  const rejected = type === 'prompt' && message === 'reject';
  emit({ type: 'response', id, success: !rejected, error: rejected ? '401 Unauthorized' : undefined });
  if (type !== 'prompt' || rejected) return;
  for (const attempt of JSON.parse(message)) emit({ type: 'message_end', message: attempt });
  emit({ type: 'agent_settled' });
});
process.on('SIGTERM', () => process.exit(0));
`, { mode: 0o755 });
  const cases = [
    [[failed(denied)], denied],
    [[failed('429 Too Many Requests')], '429 Too Many Requests'],
    [[failed('429 Too Many Requests'), failed('500 Internal Server Error')], '500 Internal Server Error'],
    [[failed('')], 'Pi 模型请求失败，未返回错误详情。'],
    [[answer('  ')], PI_EMPTY_REPLY],
    [[], PI_EMPTY_REPLY],
    [[answer('partial'), failed(denied)], denied],
    [[failed('429 Too Many Requests'), answer('recovered')], undefined, 'recovered'],
    [[{ role: 'assistant', stopReason: 'toolUse', content: [] }, answer('done')], undefined, 'done'],
    [[answer('OK')], undefined, 'OK'],
    ['reject', '401 Unauthorized'],
    [[{ role: 'assistant', stopReason: 'aborted', errorMessage: 'aborted' }], '当前对话已终止'],
  ];
  for (const [index, [attempts, error, answerText]] of cases.entries()) {
    const id = 'pi-' + index;
    const text = typeof attempts === 'string' ? attempts : JSON.stringify(attempts);
    const result = await taskChatSendPi({ taskId, chatId: id, sessionId: id, text }, id);
    assert.equal(result.ok, true, result.error);
    const terminals = () => callbacks.filter(row => row.actionId === id && ['chat-failed', 'chat-done'].includes(row.type));
    const deadline = Date.now() + 5000;
    while (!terminals().length && Date.now() < deadline) await delay(10);
    assert.deepEqual(terminals().map(row => row.type), [error ? 'chat-failed' : 'chat-done'], id);
    const { payload } = terminals()[0];
    assert.equal(payload.ok, !error);
    assert.equal(payload.error, error);
    assert.equal(payload.answer, answerText);
    assert.equal(payload.interrupted, error === '当前对话已终止' ? true : undefined);
  }
});

test('Pi replays one failure per user turn, retaining legacy errors, partial output and explicit action IDs', (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'weacon-pi-errors-history-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const file = path.join(home, 'session.jsonl');
  const user = { role: 'user', content: 'hello' };
  const messages = [
    user, failed(denied), user, failed(denied), user, failed(denied),
    user, failed('429 Too Many Requests'), answer('OK'),
    user, answer(''), user, { role: 'assistant', stopReason: 'toolUse', content: [] },
  ];
  const rows = messages.map((message, id) => ({ type: 'message', id: String(id), message }));
  const timestamp = '2026-12-16T07:22:00.000Z';
  rows.push(
    { type: 'custom', id: 'entry', customType: 'weacon-message-attribution', data: { actionId: 'turn-5', messageId: 'message-5' } },
    { type: 'message', id: 'u', parentId: 'entry', message: user },
    { type: 'message', id: 'a', parentId: 'u', timestamp, message: failed('500 Internal Server Error', answer('partial').content) },
  );
  fs.writeFileSync(file, rows.map(row => JSON.stringify(row)).join('\n') + '\n{"type":');
  const { events } = readPiFileHistory(file, 'chat', 'session');
  const failures = events.filter(row => row.type === 'chat-failed');
  assert.deepEqual(failures.map(row => row.payload.error), [denied, denied, denied, PI_EMPTY_REPLY, '500 Internal Server Error']);
  assert.equal(new Set(failures.map(row => row.action_id)).size, 5);
  assert.equal(events.at(-1).action_id, 'turn-5');
  assert.equal(events.at(-1).created_at, timestamp);
  assert.equal(events.at(-2).payload.event.params.item.text, 'partial');
  assert.equal(events.at(-3).payload.messageId, 'message-5');
  assert.deepEqual(events.map(row => row.payload.seq), events.map((_, i) => i));
  const active = readPiFileHistory(file, 'chat', 'session', 'task', 'turn-5');
  assert.deepEqual(active.events.filter(row => row.type === 'chat-failed').length, 4);
});

test('Pi bounds and redacts provider messages before callback and native history', () => {
  const error = piErrorText('403 denied\nAuthorization: Bearer demo-auth\n{"api_key":"demo-key"}\nCookie: demo-cookie\n' + 'x'.repeat(5000));
  assert.match(error, /^403 denied/);
  assert.doesNotMatch(error, /demo-/);
  assert.equal(error.length, 4001);
  assert.equal(piErrorText({ headers: 'secret' }), undefined);
});
