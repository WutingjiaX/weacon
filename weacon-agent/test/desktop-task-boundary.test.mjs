import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fingerprint, findTaskLocator, findLocator, findSessionLocator, saveLocator } from '../dist/local-chats/store.js';
import { localChatAction } from '../dist/local-chats/actions.js';

test('desktop-mounted native chat does not take over its managed Task or another Chat', async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'weacon-mixed-task-'));
  t.mock.method(os, 'homedir', () => home);
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const taskId = randomUUID();
  const row = {
    taskId, chatId: randomUUID(), desktopRequestId: randomUUID(), provider: 'codex',
    locatorId: 'a'.repeat(64), sessionId: randomUUID(), bindingFingerprint: fingerprint(), sequence: 1,
    cwd: path.join(home, '.weacon', 'tasks', taskId, 'worktree'), providerHome: path.join(home, '.codex'),
  };
  saveLocator(row);
  const other = { taskId, sessionId: randomUUID(), chatId: randomUUID(), provider: 'codex' };
  assert.equal(await localChatAction('task-chat-send-codex', { ...other, operation: 'interaction-state' }), undefined);
  assert.equal(await localChatAction('chat-session-transfer', { ...other, operation: 'download-init' }), undefined);
  assert.equal(await localChatAction('task-chat-send', { taskId, chatId: randomUUID(), operation: 'turn' }), undefined);
  assert.equal(await localChatAction('terminal-ticket', { taskId }), undefined);
  assert.equal(findTaskLocator(taskId), null);
  assert.equal(findLocator(row.chatId).locatorId, row.locatorId);
  assert.equal(findSessionLocator(taskId, row.sessionId, 'codex').chatId, row.chatId);
  for (const target of [{ chatId: row.chatId }, { sessionId: row.sessionId }, { localSession: row }]) {
    const blocked = await localChatAction('task-chat-send-codex', { ...other, ...target, operation: 'turn' });
    assert.match(blocked.error, /LOCAL_CHAT_READ_ONLY/);
    const mutation = await localChatAction('chat-session-transfer', { ...other, ...target, operation: 'delete-native' });
    assert.equal(mutation.ok, false);
    assert.match(mutation.error, /local session locator identity mismatch/);
  }
  // A desktop launch in a local branch still produces a folder receipt.
  saveLocator({ ...row, folderId: randomUUID() });
  assert.equal(findTaskLocator(taskId).chatId, row.chatId);
  assert.match((await localChatAction('terminal-ticket', { taskId })).error, /LOCAL_CHAT_READ_ONLY/);
  const legacy = { ...row, taskId: randomUUID(), desktopRequestId: undefined, locatorId: 'b'.repeat(64) };
  saveLocator(legacy);
  assert.equal(findTaskLocator(legacy.taskId).locatorId, legacy.locatorId);
});
