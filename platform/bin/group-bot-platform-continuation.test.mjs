import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

const platformRoot = path.resolve(import.meta.dirname, '..');
const tasksView = fs.readFileSync(path.join(platformRoot, 'app/tasks-view.tsx'), 'utf8');
const chatRegistry = fs.readFileSync(path.join(platformRoot, 'module/tasks/registry.ts'), 'utf8');
const chatRoute = fs.readFileSync(path.join(platformRoot, 'app/api/tasks/chat/[chatId]/route.ts'), 'utf8');
const botRuntime = fs.readFileSync(path.join(platformRoot, 'module/user-bot-gateway/runtime.ts'), 'utf8');

test('a group Bot inquiry initiator can continue the generated chat in Platform', () => {
  assert.match(
    tasksView,
    /activeChatRow\?\.inquiry_source_sso_id != null[\s\S]*activeChatRow\.inquiry_source_sso_id === teamSpace\.user\?\.id/,
  );
  assert.match(tasksView, /inquiry_source_email\?\.toLowerCase\(\) === teamSpace\.user\?\.email\?\.toLowerCase\(\)/);
  assert.match(tasksView, /const activeChatLinkAccess = deepLinkContext && deepLinkContext\.chat\.chat_id === activeChatRow\?\.chat_id[\s\S]*const activeChatOperableFromLink = activeChatLinkAccess\?\.readOnly === false/);
  assert.match(tasksView, /readOnly:[\s\S]*!activeChatInitiatedByViewer/);
  assert.match(tasksView, /<TaskChatList/);
  assert.match(chatRegistry, /LOWER\(source_owner\.email\) = LOWER\(viewer\.email\)[\s\S]*THEN 'collaborator'/);
  assert.match(chatRoute, /readOnly: Boolean\(task\.archived_at\) \|\| chat\.chat_kind === 'local-chat' \|\| chat\.viewer_access === 'observer' && !chat\.allow_shared_continue/);
  assert.match(botRuntime, /ORDER BY CASE WHEN LOWER\(sso_id\) = \? THEN 0 ELSE 1 END, id DESC/);
});
