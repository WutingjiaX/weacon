import assert from 'node:assert/strict';
import test from 'node:test';
import { pendingDesktopSession } from '../app/lib/desktopTerminalSelection.mjs';

test('a pending PTY restored after reload follows the Chat registration in the same Task', () => {
  const selection = { taskId: 'selected', chatId: null };
  const live = { taskId: 'selected', requestId: 'request', running: true };
  const restored = pendingDesktopSession([live], selection, undefined, null);
  assert.equal(restored, live);
  const registered = { ...live, chatId: 'chat' };
  assert.equal(pendingDesktopSession([registered], selection, restored.requestId, null), registered);
  assert.equal(pendingDesktopSession([registered], selection, undefined, null), undefined);
  assert.equal(pendingDesktopSession([registered], { taskId: 'other', chatId: null }, restored.requestId, null), undefined);
  assert.equal(pendingDesktopSession([registered], { ...selection, chatId: 'different-chat' }, restored.requestId, null), undefined);
  assert.equal(pendingDesktopSession([registered], selection, restored.requestId, restored.requestId), undefined);
});
