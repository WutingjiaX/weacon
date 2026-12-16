import assert from 'node:assert/strict';
import test from 'node:test';
import { chatCapabilities, allowsLocalOperation, guardLocalAction, isLocalChat, isLocalTask } from '../module/local-chats/policy.mjs';

test('local runtime capabilities stay read-only independently of provider and owner', () => {
  for (const provider of ['codex', 'claude-code']) {
    const chat = { provider, chat_kind: 'local-chat', allow_shared_continue: true, viewer_access: 'owner' };
    assert.equal(isLocalChat(chat), true);
    assert.deepEqual(chatCapabilities(chat), { read: true, reference: true, metadata: true, continue: false, control: false, nativeDelete: false, fork: false });
  }
  assert.equal(isLocalTask({ workspace_kind: 'local' }), true);
  assert.equal(chatCapabilities({ chat_kind: 'task-chat' }).continue, true);
  assert.equal(chatCapabilities({ chat_kind: 'feature-chat' }).continue, true);
});

test('all provider mutation modes are guarded while native history remains readable', () => {
  for (const provider of ['', '-codex', '-traex', '-pi', '-dsh']) {
    const type = `task-chat-send${provider}`;
    assert.equal(guardLocalAction(type, {}), true);
    for (const operation of ['stop', 'steer', 'options', 'command', 'interaction', 'resume', 'compact', 'unknown']) {
      assert.equal(guardLocalAction(type, { operation }), true);
    }
    assert.equal(guardLocalAction(type, { operation: 'history' }), false);
  }
});

test('cleanup cannot delete external sessions or run task automation', () => {
  for (const type of ['task-create', 'task-delete', 'task-archive', 'task-add-repo', 'task-automation-retry', 'task-script-start', 'terminal-ticket', 'file-write']) {
    assert.equal(guardLocalAction(type, { taskId: 'local' }), true);
  }
  for (const operation of ['delete-native', 'fork-native']) assert.equal(guardLocalAction('chat-session-transfer', { operation }), true);
  for (const operation of ['export-init', 'export-read', 'upload-init', 'upload-chunk', 'upload-complete', 'inspect-native', 'download-init']) {
    assert.equal(guardLocalAction('chat-session-transfer', { operation }), false);
  }
  assert.equal(guardLocalAction('task-chat-title-generate', {}), false);
  assert.equal(guardLocalAction('chat-search', {}), false);
});

test('CLI can read a local target but cannot queue or control it', () => {
  for (const op of ['read', 'inspect', 'receipt', 'queue-list', 'metadata', 'reference']) assert.equal(allowsLocalOperation(true, op), true);
  for (const op of ['send', 'queue-add', 'queue-cancel', 'steer', 'stop', 'unknown']) {
    assert.equal(allowsLocalOperation(true, op), false);
    assert.equal(allowsLocalOperation(false, op), true);
  }
});
