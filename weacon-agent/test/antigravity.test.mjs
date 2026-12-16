import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { AntigravityEvents, configModels } from '../dist/antigravity/events.js';
const run = promisify(execFile);

for (const scenario of ['skills', 'turns', 'auth', 'auth-failure', 'history-order', 'attribution', 'resources', 'question', 'stop', 'crash', 'crash-orphan', 'limit', 'agent-mention']) test(`Antigravity ACP ${scenario} through real subprocess stdio`, async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'weacon-agy-test-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const peer = fileURLToPath(new URL('./fixtures/antigravity-cli.mjs', import.meta.url)); fs.chmodSync(peer, 0o755);
  const result = await run(process.execPath, [fileURLToPath(new URL('./fixtures/antigravity-runner.mjs', import.meta.url)), scenario], {
    env: { PATH: process.env.PATH, HOME: home, WEACON_ANTIGRAVITY_CLI: peer, WEACON_AUTH: 'resident-secret', OPENAI_API_KEY: 'unrelated-key',
      ...(scenario === 'auth' ? { AGY_TEST_AUTH: '1', GEMINI_API_KEY: 'fixture-key' } : scenario === 'auth-failure' ? { AGY_TEST_AUTH: '1' } : {}) }, timeout: 20000,
  });
  assert.match(result.stdout, /ok/);
});

test('native config groups and native thinking values retain their identity', () => {
  const result = configModels({ configOptions: [{ id: 'models', category: 'model', currentValue: 'm1', options: [{ group: 'group', options: [{ value: 'm1', name: 'Model' }] }] },
    { id: 'thinkingLevel', category: 'thought_level', currentValue: 'extra', options: [{ value: 'extra', name: 'Extra' }] }] });
  assert.equal(result.currentModel, 'm1'); assert.equal(result.models[0].supportedReasoningEfforts[0].reasoningEffort, 'extra');
});
test('streamed text and sparse tool updates preserve the final response and tool content', () => {
  const events = new AntigravityEvents();
  events.update({ update: { sessionUpdate: 'agent_message_chunk', messageId: 'm', content: { type: 'text', text: '你' } } });
  events.update({ update: { sessionUpdate: 'agent_message_chunk', messageId: 'm', content: { type: 'text', text: '好' } } });
  events.update({ update: { sessionUpdate: 'tool_call', toolCallId: 't', title: 'Read', status: 'in_progress', content: [{ type: 'content', content: { type: 'text', text: 'result' } }] } });
  events.update({ update: { sessionUpdate: 'tool_call_update', toolCallId: 't', status: 'failed' } });
  assert.equal(events.answer, '你好'); assert.equal(events.events.at(-1).params.item.status, 'failed'); assert.equal(events.events.at(-1).params.item.result, 'result');
});
test('interruption settles unfinished tools without rewriting completed results', () => {
  const events = new AntigravityEvents();
  events.update({ update: { sessionUpdate: 'tool_call', toolCallId: 'running', title: 'Long command', status: 'in_progress' } });
  events.update({ update: { sessionUpdate: 'tool_call', toolCallId: 'finished', title: 'Read', status: 'completed' } });
  events.failOpenTools();
  const last = events.events.at(-1).params.item;
  assert.equal(last.id, 'running'); assert.equal(last.status, 'failed');
  assert.equal(events.events.filter(event => event.params?.item?.id === 'finished').length, 1);
});

test('native user replay preserves image-only messages and resource links', () => {
  const events = new AntigravityEvents();
  events.update({ update: { sessionUpdate: 'user_message_chunk', messageId: 'image-only', content: { type: 'image', mimeType: 'image/png', data: 'aGVsbG8=' } } }, true);
  events.update({ update: { sessionUpdate: 'user_message_chunk', messageId: 'file', content: { type: 'resource_link', name: 'note.txt', uri: 'file:///controlled/note.txt' } } }, true);
  events.flush();
  assert.deepEqual(events.events[0].params.item.content, [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'aGVsbG8=' } }]);
  assert.match(events.events[1].params.item.text, /note\.txt/);
  assert.equal(events.events[1].params.item.content[0].uri, 'file:///controlled/note.txt');
});
