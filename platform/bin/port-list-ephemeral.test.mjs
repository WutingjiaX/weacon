import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const source = fs.readFileSync(
  path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../module/agents/registry.ts'),
  'utf8',
);

test('port-list polling skips durable action dispatch history', () => {
  const actions = source.match(/const EPHEMERAL_ACTIONS = new Set\(\[([\s\S]*?)\]\)/)?.[1] ?? '';
  assert.match(actions, /'port-list'/);
});

test('repo-scan discovery skips durable action dispatch history', () => {
  const actions = source.match(/const EPHEMERAL_ACTIONS = new Set\(\[([\s\S]*?)\]\)/)?.[1] ?? '';
  assert.match(actions, /'repo-scan'/);
});

test('task-git polling skips durable action dispatch history', () => {
  const actions = source.match(/const EPHEMERAL_ACTIONS = new Set\(\[([\s\S]*?)\]\)/)?.[1] ?? '';
  assert.match(actions, /'task-git'/);
});

test('all provider chat actions skip durable action dispatch history', () => {
  const actions = source.match(/const EPHEMERAL_ACTIONS = new Set\(\[([\s\S]*?)\]\)/)?.[1] ?? '';
  for (const action of ['task-chat-send', 'task-chat-send-codex', 'task-chat-send-traex', 'task-chat-send-pi']) {
    assert.match(actions, new RegExp(`'${action}'`));
  }
});
