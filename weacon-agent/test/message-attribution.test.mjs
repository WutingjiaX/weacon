import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { execFileSync } from 'node:child_process';
import { readClaudeSessionHistory, readCodexSessionHistory } from '../dist/actions/session-history.js';
import { readPiHistory } from '../dist/actions/pi-chat.js';
import registerPiAttribution from '../dist/pi-message-attribution-extension.js';
import { chatMessageId } from '../dist/actions/message-attribution.js';
import { nativeSteeringIdentity } from '../dist/actions/steering-recovery.js';

function temporary(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'weacon-attribution-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}
function writeRows(file, rows) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, rows.map((row) => JSON.stringify(row)).join('\n') + '\n');
}

test('Codex repeated prompts and steering retain their explicit native client IDs', (t) => {
  const root = temporary(t);
  const sessionId = '11111111-1111-4111-8111-111111111111';
  const rows = [{ type: 'session_meta', payload: { id: sessionId } },
    { type: 'event_msg', payload: { type: 'task_started', turn_id: 'turn-one' } }];
  for (const [id, client] of [['native-owner', 'owner-message'], ['native-third', 'third-message']]) {
    rows.push(
      { type: 'event_msg', payload: { type: 'user_message', message: 'same prompt' } },
      { type: 'response_item', payload: { type: 'message', id, role: 'user', content: [{ type: 'input_text', text: 'same prompt' }] } },
      { type: 'event_msg', payload: { type: 'item_completed', turn_id: 'turn-one', item: { type: 'UserMessage', id, client_id: client, content: [{ type: 'text', text: 'same prompt' }] } } },
    );
  }
  // A native message without a client ID remains visible, without guessing an actor.
  rows.push({ type: 'event_msg', payload: { type: 'item_completed', turn_id: 'turn-one', item: { type: 'UserMessage', id: 'native-external', content: [{ type: 'text', text: 'same prompt' }] } } });
  const file = path.join(root, 'sessions', 'rollout-' + sessionId + '.jsonl');
  writeRows(file, rows);
  const history = readCodexSessionHistory(sessionId, root);
  const users = history.events.filter((event) => event.type === 'started');
  assert.deepEqual(users.map((event) => [event.payload.messageId, event.payload.nativeMessageId, event.payload.text]), [
    ['owner-message', 'native-owner', 'same prompt'],
    ['third-message', 'native-third', 'same prompt'],
    [undefined, 'native-external', 'same prompt'],
  ]);
  assert.equal(nativeSteeringIdentity(history, 'codex', 'third-message'), 'native-third');
  assert.equal(nativeSteeringIdentity(history, 'codex', 'unrelated'), undefined);
});

test('Claude UUID and queued attachment source_uuid preserve different senders with identical text', (t) => {
  const root = temporary(t);
  const sessionId = '22222222-2222-4222-8222-222222222222';
  writeRows(path.join(root, 'projects', 'test', sessionId + '.jsonl'), [
    { type: 'user', uuid: 'owner-message', message: { role: 'user', content: [{ type: 'text', text: 'same prompt' }] } },
    { type: 'attachment', uuid: 'attachment-uuid', attachment: { type: 'queued_command', commandMode: 'prompt', source_uuid: 'third-message', prompt: [{ type: 'text', text: 'same prompt' }] } },
  ]);
  const history = readClaudeSessionHistory(sessionId, root);
  assert.deepEqual(history.events.filter((event) => event.type === 'started' || event.payload.event?.type === 'user').map((event) => event.payload.messageId), ['owner-message', 'third-message']);
});

test('Pi persists attribution as a non-model custom entry referenced by the exact user parentId', (t) => {
  const previousHome = process.env.HOME;
  const previousId = process.env.WEACON_CLIENT_MESSAGE_ID;
  const root = temporary(t);
  process.env.HOME = root;
  process.env.WEACON_CLIENT_MESSAGE_ID = 'pi-third-message';
  t.after(() => {
    if (previousHome === undefined) delete process.env.HOME; else process.env.HOME = previousHome;
    if (previousId === undefined) delete process.env.WEACON_CLIENT_MESSAGE_ID; else process.env.WEACON_CLIENT_MESSAGE_ID = previousId;
  });
  let handler;
  const entries = [];
  registerPiAttribution({
    on(event, listener) { assert.equal(event, 'message_end'); handler = listener; },
    appendEntry(customType, data) { entries.push({ type: 'custom', id: 'attribution-parent', customType, data }); },
  });
  const message = { role: 'user', content: [{ type: 'text', text: 'same prompt' }] };
  handler({ message: { role: 'assistant' } });
  handler({ message });
  handler({ message });
  assert.equal(entries.length, 1);
  assert.deepEqual(message, { role: 'user', content: [{ type: 'text', text: 'same prompt' }] });
  const sessionId = '33333333-3333-4333-8333-333333333333';
  const file = path.join(root, '.weacon', 'tasks', 'task-one', 'sessions', 'pi', 'sessions', sessionId + '.jsonl');
  writeRows(file, [
    { type: 'session', id: sessionId, version: 3, cwd: root },
    ...entries,
    { type: 'message', id: 'native-one', parentId: 'attribution-parent', message },
    { type: 'message', id: 'native-two', parentId: 'unrelated-parent', message },
  ]);
  const history = readPiHistory('task-one', 'chat-one', sessionId);
  assert.deepEqual(history.events.map((event) => [event.type, event.payload.messageId, event.payload.text]), [
    ['started', 'pi-third-message', 'same prompt'],
    ['started', undefined, 'same prompt'],
  ]);
  // Custom entry is metadata only: it never becomes a timeline/model message.
  assert.equal(history.events.some((event) => event.payload.text?.includes('pi-third-message')), false);
});

test('optional message IDs preserve old payloads and reject malformed identifiers', () => {
  assert.equal(chatMessageId({ text: 'old client' }), undefined);
  assert.equal(chatMessageId({ clientUserMessageId: 'queue-message' }), 'queue-message');
  assert.throws(() => chatMessageId({ messageId: '../other-chat' }), /INVALID_MESSAGE_ID/);
});

test('legacy automatic continuation IDs never reject old turns, while explicit IDs stay strict', () => {
  const legacyId = 'auto-continue:12345678-1234-1234-1234-123456789abc';
  assert.equal(chatMessageId({ clientUserMessageId: legacyId }), undefined);
  assert.equal(chatMessageId({ clientUserMessageId: '../old-value' }), undefined);
  assert.equal(chatMessageId({ clientUserMessageId: 123 }), undefined);
  assert.equal(chatMessageId({ messageId: 'human-message', clientUserMessageId: legacyId }), 'human-message');
  assert.throws(() => chatMessageId({ messageId: legacyId }), /INVALID_MESSAGE_ID/);
  assert.throws(() => chatMessageId({ messageId: legacyId, clientUserMessageId: 'safe-alias' }), /INVALID_MESSAGE_ID/);
});

test('installed protocol must prove client identity on both start and steer before advertising attribution', (t) => {
  const root = temporary(t);
  const binary = path.join(root, 'codex');
  fs.writeFileSync(binary, `#!${process.execPath}\n${[
    "const fs = require('node:fs'), path = require('node:path');",
    "const out = process.argv[process.argv.indexOf('--out') + 1];",
    "fs.mkdirSync(path.join(out, 'v2'), { recursive: true });",
    "for (const [name, content] of Object.entries(JSON.parse(process.env.ATTRIBUTION_SCHEMAS))) fs.writeFileSync(path.join(out, 'v2', name + '.ts'), content);",
  ].join('\n')}`, { mode: 0o755 });
  const probe = (schemas) => JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', `
    import { supportsNativeSteering, supportsNativeMessageAttribution } from ${JSON.stringify(new URL('../dist/actions/steering-capabilities.js', import.meta.url).href)};
    console.log(JSON.stringify({ steering: await supportsNativeSteering('codex'), attribution: await supportsNativeMessageAttribution('codex') }));
  `], { env: { ...process.env, PATH: root + path.delimiter + process.env.PATH, ATTRIBUTION_SCHEMAS: JSON.stringify(schemas) }, encoding: 'utf8' }));
  const legacy = { TurnSteerParams: 'threadId expectedTurnId input' };
  assert.deepEqual(probe(legacy), { steering: true, attribution: false });
  assert.deepEqual(probe({ ...legacy, TurnStartParams: 'clientUserMessageId', ThreadItem: 'clientId' }), { steering: true, attribution: false });
  assert.deepEqual(probe({ TurnSteerParams: legacy.TurnSteerParams + ' clientUserMessageId', TurnStartParams: 'clientUserMessageId', ThreadItem: 'clientId' }), { steering: true, attribution: true });
});
