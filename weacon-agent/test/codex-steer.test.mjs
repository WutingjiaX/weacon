import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { createStartedGatedReporter, steerCodexTurn } from '../dist/actions/tasks.js';

test('Codex steer targets the expected active turn and does not start another stream', () => {
  const requests = [];
  const appServer = {
    activeTurnId: (threadId) => threadId === 'thread-1' ? 'turn-7' : undefined,
    request: async (...args) => { requests.push(args); return {}; },
  };
  const input = [{ type: 'text', text: '追加要求', text_elements: [] }];
  return steerCodexTurn(appServer, 'thread-1', input, 'queue-message-3').then((turnId) => {
    assert.equal(turnId, 'turn-7');
    assert.deepEqual(requests, [[
      'turn/steer',
      { threadId: 'thread-1', expectedTurnId: 'turn-7', input, clientUserMessageId: 'queue-message-3' },
      30_000,
    ]]);
  });
});

test('Codex steer fails closed when the active turn has already ended', async () => {
  let requested = false;
  const appServer = {
    activeTurnId: () => undefined,
    request: async () => { requested = true; return {}; },
  };
  await assert.rejects(
    steerCodexTurn(appServer, 'thread-1', [{ type: 'text', text: 'late' }]),
    /no active turn/,
  );
  assert.equal(requested, false);
});

test('ordinary Codex turns reserve synchronously and report started only after provider acceptance', () => {
  const source = fs.readFileSync(new URL('../src/actions/tasks.ts', import.meta.url), 'utf8');
  const streamSource = source.slice(
    source.indexOf('export async function streamCodexAppServerRun'),
    source.indexOf('/** App-server interaction path'),
  );
  assert.match(source, /activeCodexAppServerChats\.has\(chatId\)[\s\S]*Codex thread already has an active turn/);
  assert.match(source, /activeCodexAppServerChats\.add\(chatId\);[\s\S]*void \(async \(\) =>/);
  assert.match(streamSource, /await args\.start\(\);[\s\S]*await startedGate\.accept/);
});

test('Codex provider notifications stay behind started even when completion beats the start response', async () => {
  const delivered = [];
  const gate = createStartedGatedReporter(async (stage) => {
    delivered.push(stage);
    await Promise.resolve();
    return true;
  });
  await gate.report('progress', { event: { method: 'turn/completed' } });
  await gate.report('chat-done', { ok: true });
  assert.deepEqual(delivered, []);
  await gate.accept({ text: 'prompt2' });
  assert.deepEqual(delivered, ['started', 'progress', 'chat-done']);
});
