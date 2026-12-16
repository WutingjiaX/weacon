import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { chatSessionTransfer } from '../dist/actions/chat-session-transfer.js';
import { runAction } from '../dist/actions/index.js';
import { assertAntigravityChatNotDeleting } from '../dist/antigravity/chat-deletion.js';

const taskId = 'task-antigravity-delete';
const chatId = 'chat-antigravity-delete';
const sessionId = '11111111-1111-4111-8111-111111111111';
const otherId = '22222222-2222-4222-8222-222222222222';

function fixture(t, registeredId = sessionId) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'weacon-agy-deletion-test-'));
  const cli = path.join(home, 'agy');
  const stateFile = path.join(home, 'native-state.json');
  const callsFile = path.join(home, 'agy-calls.jsonl');
  t.mock.method(os, 'homedir', () => home);
  const previousCli = process.env.WEACON_ANTIGRAVITY_CLI;
  process.env.WEACON_ANTIGRAVITY_CLI = cli;
  t.after(() => {
    if (previousCli === undefined) delete process.env.WEACON_ANTIGRAVITY_CLI;
    else process.env.WEACON_ANTIGRAVITY_CLI = previousCli;
    fs.rmSync(home, { recursive: true, force: true });
  });
  fs.writeFileSync(cli, `#!/usr/bin/env node
const fs = require('node:fs');
const stateFile = ${JSON.stringify(stateFile)};
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(callsFile)}, JSON.stringify(args) + '\\n');
const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
if (args[0] !== 'conversations') process.exit(4);
if (state.mode === 'unsupported') { console.error('unknown command "conversations"'); process.exit(5); }
if (args[1] === 'list' && args[2] === '--limit' && args[3] === '0') {
  if (state.mode === 'truncated') { console.log('Saved conversations: 2 (total 16.0 KB)'); process.exit(0); }
  const sessions = Object.entries(state.sessions);
  if (!sessions.length) console.log('No saved conversations found.');
  else {
    console.log('Saved conversations: ' + sessions.length + ' (total 8.0 KB)\\n');
    console.log('ID                                    SIZE    MODIFIED          STATUS  TITLE');
    for (const [id, status] of sessions) console.log(id + '  8.0 KB  2026-12-07 20:02  ' + status + '    native title');
  }
} else if (args[1] === 'clean' && args[2] === '--yes' && state.sessions[args[3]] === 'idle') {
  if (state.mode !== 'skipped') delete state.sessions[args[3]];
  fs.writeFileSync(stateFile, JSON.stringify(state));
  if (state.mode === 'interrupted') { console.error('native output must stay private'); process.exit(6); }
} else process.exit(7);
`, { mode: 0o700 });
  const taskRoot = path.join(home, '.weacon', 'tasks', taskId);
  const projection = path.join(taskRoot, 'sessions', 'antigravity', chatId);
  const otherProjection = path.join(path.dirname(projection), 'chat-other-antigravity');
  const resources = path.join(home, '.weacon', 'tmp', 'resource', chatId);
  const runtime = path.join(taskRoot, 'agent-runtime', 'chats', chatId);
  for (const dir of [projection, otherProjection, resources, runtime]) fs.mkdirSync(dir, { recursive: true });
  if (registeredId) fs.writeFileSync(path.join(projection, 'session.json'), JSON.stringify({ sessionId: registeredId }));
  for (const dir of [projection, otherProjection, resources, runtime]) fs.writeFileSync(path.join(dir, 'content'), 'test');
  const request = { operation: 'delete-native', provider: 'antigravity', taskId, chatId };
  return {
    delete: (id) => chatSessionTransfer({ ...request, sessionId: id }), projection, otherProjection, resources, runtime,
    setNative: (sessions, mode) => fs.writeFileSync(stateFile, JSON.stringify({ sessions, mode })),
    native: () => JSON.parse(fs.readFileSync(stateFile, 'utf8')).sessions,
    calls: () => fs.existsSync(callsFile) ? fs.readFileSync(callsFile, 'utf8').trim().split('\n').map(JSON.parse) : [],
  };
}

test('Antigravity deletes the registered native session and only its Weacon data', async (t) => {
  const f = fixture(t);
  f.setNative({ [sessionId]: 'idle', [otherId]: 'idle' });
  // Platform can still have a null session ID after CLI initialization and before the first callback.
  const [first, second] = await Promise.all([f.delete(null), f.delete(null)]);
  assert.deepEqual(first, { ok: true, type: 'chat-session-transfer', result: { chatId, deleted: true } });
  assert.deepEqual(second, first);
  assert.deepEqual(f.calls(), [
    ['conversations', 'list', '--limit', '0'], ['conversations', 'clean', '--yes', sessionId], ['conversations', 'list', '--limit', '0'],
  ]);
  assert.deepEqual(f.native(), { [otherId]: 'idle' });
  for (const dir of [f.projection, f.resources, f.runtime]) assert.equal(fs.existsSync(dir), false);
  assert.equal(fs.existsSync(f.otherProjection), true);
  assert.throws(() => assertAntigravityChatNotDeleting(taskId, chatId), /正在删除或已删除/);
  const delayed = await runAction({ type: 'task-chat-send-antigravity', payload: {
    taskId, chatId, text: 'too late', taskAgentRuntime: { chatScoped: true, revision: 'f'.repeat(64), skills: [] },
  } });
  assert.equal(delayed.ok, false);
  assert.match(delayed.error, /正在删除或已删除/);
  assert.equal(fs.existsSync(f.runtime), false);
  assert.equal(fs.existsSync(f.projection), false);
  assert.deepEqual(await f.delete(sessionId), first);
  assert.equal(f.calls().length, 3);
});

test('Antigravity refuses mismatched native IDs and only clears a proven empty chat', async (t) => {
  const f = fixture(t, null);
  assert.equal((await f.delete(otherId)).code, 'ANTIGRAVITY_DELETE_SCOPE_MISMATCH');
  assert.equal(fs.existsSync(f.projection), true);
  assert.doesNotThrow(() => assertAntigravityChatNotDeleting(taskId, chatId));
  assert.equal((await f.delete(null)).ok, true);
  assert.equal(fs.existsSync(f.projection), false);
  assert.deepEqual(f.calls(), []);
});

test('Antigravity does not mutate the chat when native deletion preflight rejects it', async (t) => {
  const f = fixture(t);
  assert.equal((await f.delete(otherId)).code, 'ANTIGRAVITY_DELETE_SCOPE_MISMATCH');
  f.setNative({ [sessionId]: 'active', [otherId]: 'idle' });
  assert.equal((await f.delete(sessionId)).error, 'chat-session-transfer: active chat cannot be deleted');
  f.setNative({ [sessionId]: 'idle', [otherId]: 'idle' }, 'unsupported');
  assert.equal((await f.delete(sessionId)).code, 'ANTIGRAVITY_DELETE_UNSUPPORTED');
  f.setNative({ [sessionId]: 'idle', [otherId]: 'idle' }, 'truncated');
  assert.equal((await f.delete(sessionId)).code, 'ANTIGRAVITY_DELETE_REJECTED');
  assert.ok(f.calls().every((args) => args[1] === 'list'));
  assert.equal(fs.existsSync(f.projection), true);
  assert.equal(fs.existsSync(f.resources), true);
  assert.doesNotThrow(() => assertAntigravityChatNotDeleting(taskId, chatId));
});

test('Antigravity retains its deletion fence until native absence is confirmed and retries idempotently', async (t) => {
  const f = fixture(t);
  f.setNative({ [sessionId]: 'idle', [otherId]: 'idle' }, 'skipped');
  const skipped = await f.delete(sessionId);
  assert.equal(skipped.ok, false);
  assert.equal(skipped.code, undefined);
  assert.match(skipped.error, /原生会话仍存在/);
  assert.equal(fs.existsSync(f.projection), true);
  assert.throws(() => assertAntigravityChatNotDeleting(taskId, chatId), /正在删除或已删除/);

  f.setNative({ [sessionId]: 'idle', [otherId]: 'idle' }, 'interrupted');
  const interrupted = await f.delete(sessionId);
  assert.equal(interrupted.ok, false);
  assert.equal(interrupted.code, undefined);
  assert.doesNotMatch(interrupted.error, /native output/);
  assert.equal(fs.existsSync(f.resources), true);
  assert.deepEqual(f.native(), { [otherId]: 'idle' });

  assert.equal((await f.delete(sessionId)).ok, true);
  assert.equal(fs.existsSync(f.projection), false);
  assert.deepEqual(f.calls().filter((args) => args[1] === 'clean'), [
    ['conversations', 'clean', '--yes', sessionId], ['conversations', 'clean', '--yes', sessionId],
  ]);
});
