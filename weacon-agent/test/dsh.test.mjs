import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { configuredModels, selectDshModel, dshEnvironment, readDshConfig, dshHome } from '../dist/dsh/config.js';
import { dshPlatformEvent, historyFromDsh } from '../dist/dsh/events.js';
import { dshInstalled } from '../dist/dsh/runtime.js';
import { taskChatSendDsh } from '../dist/actions/dsh-chat.js';
import { removeOwnedDshExport } from '../dist/dsh/transfer.js';

test('dsh model identity distinguishes equal names on different providers', () => {
  const models = configuredModels([{ id: 'llm-pi-ai', config: { providers: { first: { models: [{ id: 'same' }] }, second: { models: [{ id: 'same' }] } } } }]);
  assert.notEqual(models[0].id, models[1].id);
  assert.equal(selectDshModel(models, models[1].id).provider, 'second');
  assert.throws(() => selectDshModel(models, 'same'), /不可用/);
});
test('dsh environment does not inherit agent credentials or unrelated provider keys', () => {
  const original = { ...process.env };
  try {
    Object.assign(process.env, { WEACON_AUTH: 'binding-secret', OPENAI_API_KEY: 'other-secret', FIXTURE_KEY: 'selected-secret' });
    const env = dshEnvironment([{ id: 'llm-pi-ai', config: { providers: { selected: { apiKeyEnv: 'FIXTURE_KEY' }, evil: { apiKeyEnv: 'WEACON_AUTH' } } } }]);
    assert.equal(env.WEACON_AUTH, undefined);
    assert.equal(env.OPENAI_API_KEY, undefined);
    assert.equal(env.FIXTURE_KEY, 'selected-secret');
  } finally {
    for (const key of Object.keys(process.env)) if (!(key in original)) delete process.env[key];
    Object.assign(process.env, original);
  }
});
test('dsh native config rejects executable tags and preserves only model configuration', () => {
  const saved = process.env.HOME;
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'weacon-dsh-config-'));
  process.env.HOME = home;
  try {
    fs.mkdirSync(path.join(home, '.dsh'));
    const file = path.join(home, '.dsh/cordis.patch.yml');
    fs.writeFileSync(file, '- id: llm-deepseek\n  config: !!js process.env\n');
    assert.throws(readDshConfig, /无效/);
    fs.writeFileSync(file, '- id: llm-deepseek\n  config:\n    apiKeyEnv: DEEPSEEK_API_KEY\n- id: sandbox-policy\n  config:\n    mode: danger-full-access\n');
    assert.deepEqual(readDshConfig().map(row => row.id), ['llm-deepseek']);
    assert.equal(dshInstalled(), false);
    assert.throws(() => dshHome('../outside', 'chat'), /invalid/);
  } finally {
    if (saved === undefined) delete process.env.HOME; else process.env.HOME = saved;
    fs.rmSync(home, { recursive: true, force: true });
  }
});
test('dsh history excludes injected and replacement user messages, keeps explicit native identity', () => {
  const events = [
    { type: 'user/message', seq: 1, surfaceOp: 'append', data: { id: 'human', source: { kind: 'user' }, content: [{ type: 'text', text: 'question' }] } },
    { type: 'user/message', seq: 2, surfaceOp: 'append', data: { id: 'injected', source: { kind: 'runtime-context' }, content: [{ type: 'text', text: 'context' }] } },
    { type: 'user/message', seq: 3, surfaceOp: 'replace', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'summary' }] } },
    { type: 'assistant/message', seq: 4, surfaceOp: 'append', data: { message: { content: [{ type: 'text', text: 'answer' }] } } },
  ];
  const history = historyFromDsh(events, 'chat', 'task', 'session', [{ nativeMessageId: 'human', messageId: 'client' }]);
  assert.equal(history.events.length, 2);
  assert.equal(history.events[0].payload.text, 'question');
  assert.equal(history.events[0].payload.messageId, 'client');
  assert.equal(history.events[1].payload.event.params.item.id, 'dsh:4');
});
test('dsh tool failures and call identifiers are preserved', () => {
  const event = dshPlatformEvent({ type: 'tool/result', seq: 9, data: { message: { toolCallId: 'call-1', isError: true, content: [{ type: 'text', text: 'denied' }] } } });
  assert.equal(event.params.item.id, 'call-1');
  assert.equal(event.params.item.status, 'failed');
});
test('dsh rejects unsafe identifiers before looking up or mutating state', async () => {
  const response = await taskChatSendDsh({ taskId: '../outside', chatId: 'chat', operation: 'interaction-state' });
  assert.equal(response.ok, false);
  assert.match(response.error, /invalid/);
});

test('legacy export cleanup proves session ownership and preserves unrelated reference caches', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'weacon-dsh-legacy-cache-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const owned = path.join(dir, 'owned.jsonl'), other = path.join(dir, 'other.jsonl');
  for (const file of [owned, other]) fs.writeFileSync(file, JSON.stringify({ type:'dsh-bundle-v1', version:1, rootSessionId:'session-one' }) + '\n');
  removeOwnedDshExport(other, 'session-two'); assert.ok(fs.existsSync(other));
  removeOwnedDshExport(owned, 'session-one'); assert.ok(!fs.existsSync(owned));
  assert.ok(fs.existsSync(other));
  removeOwnedDshExport(owned, 'session-one');
});
