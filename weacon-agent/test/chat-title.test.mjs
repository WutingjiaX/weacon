import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

const source = fs.readFileSync(new URL('../src/actions/chat-title.ts', import.meta.url), 'utf8');

test('chat title generation is ephemeral and tool-free for every provider', () => {
  assert.match(source, /--no-session-persistence/);
  assert.match(source, /--tools', ''/);
  assert.match(source, /claudeProcessEnv\(providerHome, taskId\)/);
  assert.match(source, /--model', model/);
  assert.match(source, /ephemeral: true/);
  assert.match(source, /sandbox: 'read-only'/);
  assert.match(source, /sandboxPolicy: \{ type: 'readOnly' \}/);
  assert.match(source, /--no-session/);
  assert.match(source, /--no-tools/);
  assert.match(source, /--provider', 'weacon/);
});

test('chat title generation bounds prompt input and provider runtime', () => {
  assert.match(source, /MAX_INPUT_CHARS = 4_000/);
  assert.match(source, /TIMEOUT_MS = 30_000/);
  assert.match(source, /void completed\.catch\(\(\) => undefined\)/);
  assert.match(source, /child\.kill\('SIGKILL'\)/);
  assert.match(source, /只返回名称本身/);
});

test('chat title generation rejects task path traversal before resolving provider homes', () => {
  assert.match(source, /taskId === '\.\.'/);
  assert.match(source, /taskId\.includes\('\\\\'\)/);
  assert.match(source, /taskId\.includes\('\\0'\)/);
});
