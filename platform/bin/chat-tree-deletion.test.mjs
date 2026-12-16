import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import test from 'node:test';
import { load } from './polling-fixture.mjs';

function fixture() {
  const task = { task_id: 'task', agent_id: 'devbox', status: 'ready' };
  const chats = new Map();
  const calls = [];
  const denied = new Set();
  const running = new Set();
  const options = { beforeReserve: null, onNativeDelete: null };
  const add = (chatId, parentId, owner = 'alice', taskId = task.task_id) => chats.set(chatId, {
    chat_id: chatId, task_id: taskId, owner_sso_id: owner, chat_kind: 'task-chat',
    provider: 'codex', session_id: `session-${chatId}`, settings_json: {}, parentId,
  });
  add('root', null);
  add('child', 'root', 'bob');
  add('leaf', 'child');
  add('other', null);
  add('external', 'root', 'alice', 'other-task');

  const readLinks = (_, taskId) => [...chats.values()].filter((chat) => chat.task_id === taskId).map((chat) => ({
    chat_id: chat.chat_id, tree_parent_chat_id: chats.get(chat.parentId)?.task_id === taskId ? chat.parentId : null,
  }));
  const tx = {
    queryOne: async (_sql, [taskId]) => taskId === task.task_id ? task : null,
    query: async (sql, args) => sql.includes('FOR UPDATE') ? args.slice(1).map((id) => chats.get(id)).filter(Boolean)
      : readLinks(null, args[0]),
    execute: async (sql, [id, expiresAt, taskId, ...chatIds]) => {
      assert.match(sql, /JSON_OBJECT\('id', \?, 'expiresAt', \?\)/);
      assert.equal(taskId, task.task_id);
      for (const chatId of chatIds) chats.get(chatId).settings_json.chatTreeDeleting = { id, expiresAt };
      return { affectedRows: chatIds.length };
    },
  };
  const rds = {
    queryWeaconRows: async (_sql, args) => readLinks(null, args[0]),
    withWeaconTransaction: async (run) => {
      if (options.beforeReserve) options.beforeReserve();
      return run(tx);
    },
    executeWeacon: async (sql, args) => {
      const release = sql.includes('JSON_REMOVE');
      const [taskId, id] = release ? args : args.slice(1);
      const matches = [...chats.values()].filter((chat) => chat.task_id === taskId && chat.settings_json.chatTreeDeleting?.id === id);
      for (const chat of matches) {
        if (release) delete chat.settings_json.chatTreeDeleting;
        else chat.settings_json.chatTreeDeleting.expiresAt = args[0];
      }
      return { affectedRows: matches.length };
    },
  };
  const schema = { chatCreationLinksSchemaAvailable: async () => true };
  const tree = load('module/tasks/task-chat-tree.ts', { 'server-only': {}, '../rds': rds, '../rds/schema': schema });
  class ChatChangedDuringDeletionError extends Error {}
  const registry = {
    ChatChangedDuringDeletionError,
    getChatForOperator: async (ssoId, chatId) => ssoId === 'alice' && !denied.has(chatId) && chats.has(chatId)
      ? { ...chats.get(chatId) } : null,
    getTaskForChatOwner: async (_owner, taskId) => taskId === task.task_id ? task : null,
    getChatRuntimeSnapshot: async (chatId) => ({ running: running.has(chatId) }),
    deleteChatById: async (chatId, { expectedSessionId } = {}) => {
      if (expectedSessionId !== undefined && expectedSessionId !== chats.get(chatId).session_id) {
        throw new ChatChangedDuringDeletionError('native session changed');
      }
      calls.push(['db', chatId]);
      chats.delete(chatId);
    },
  };
  const service = load('module/tasks/chat-tree-deletion.ts', {
    'server-only': {}, 'node:crypto': crypto, '../auth/config': { sessionSecret: () => 'test-secret' },
    '../rds': rds, './registry': registry, './task-chat-tree': tree, './chat-creation-links': {
      isChatTreeDeletionActive: (settings, now = Date.now(), id) => settings?.chatTreeDeleting?.expiresAt > now
        && (id === undefined || settings.chatTreeDeleting.id === id),
    },
  });
  const shared = {
    'next/server': { NextResponse: Response },
    'next/headers': { cookies: () => ({ get: () => ({ value: 'cookie' }) }) },
    '@/module/auth': { parseSession: () => ({ ssoId: 'alice' }) },
    '@/module/tasks/chat-tree-deletion': service,
  };
  const routes = load('app/api/tasks/chat/[chatId]/deletion/route.ts', shared);
  const route = load('app/api/tasks/chat/[chatId]/route.ts', {
    ...shared,
    'node:crypto': crypto,
    '@/module/tasks/registry': registry,
    '@/module/tasks/chat-fork': {},
    '@/module/tasks/chat-fork-store': {},
    '@/module/rds/schema': {},
    '@/module/tasks/chat-status-service': {},
    '@/module/local-chats/tree-path': {},
    '@/module/agents/registry': { dispatchAction: async (agentId, action) => {
      assert.equal(agentId, task.agent_id);
      assert.equal(action.type, 'chat-session-transfer');
      assert.equal(action.payload.operation, 'delete-native');
      const { chatId, sessionId } = action.payload;
      calls.push(['native', chatId, sessionId]);
      return options.onNativeDelete?.(chatId) ?? { ok: true, body: { ok: true, result: { deleted: true, chatId } } };
    } },
    '@/module/tasks/user-session-reference-lifecycle': { beginUserReferenceChatDeletion: async () => null },
  });
  const preview = async (id = 'root') => (await routes.GET(new Request('https://test/deletion'), { params: { chatId: id } })).json();
  const remove = (id, confirmation) => route.DELETE(new Request('https://test/chat', {
    method: 'DELETE', body: confirmation === undefined ? undefined : JSON.stringify({ confirmation }),
  }), { params: { chatId: id } });
  return { chats, calls, denied, running, options, preview, remove, add };
}

test('confirmed whole branch deletes each native session and platform row, leaf first', async () => {
  const f = fixture();
  const plan = await f.preview();
  assert.equal(plan.count, 3);
  const result = await f.remove('root', plan.confirmation);
  assert.equal(result.status, 200);
  assert.deepEqual(await result.json(), { ok: true, deletedChatIds: ['leaf', 'child', 'root'] });
  assert.deepEqual(f.calls, [
    ['native', 'leaf', 'session-leaf'], ['db', 'leaf'],
    ['native', 'child', 'session-child'], ['db', 'child'],
    ['native', 'root', 'session-root'], ['db', 'root'],
  ]);
  assert.deepEqual([...f.chats.keys()].sort(), ['external', 'other']);
});

test('old callers can delete a single Chat, while a branch requires a matching confirmation', async () => {
  const f = fixture();
  assert.equal((await f.remove('root')).status, 409);
  assert.deepEqual(f.calls, []);
  assert.equal((await f.remove('root', 'b'.repeat(64))).status, 409);
  assert.deepEqual(f.calls, []);
  assert.deepEqual(await (await f.remove('other')).json(), { ok: true });
  assert.equal(f.chats.has('other'), false);
});

test('deleting a nested subtree leaves its ancestor in place', async () => {
  const f = fixture();
  const plan = await f.preview('child');
  assert.equal(plan.count, 2);
  const response = await f.remove('child', plan.confirmation);
  assert.equal(response.status, 200);
  assert.deepEqual((await response.json()).deletedChatIds, ['leaf', 'child']);
  assert.ok(f.chats.has('root'));
});

test('any denied or running descendant rejects the entire confirmed branch before dispatch', async () => {
  const f = fixture();
  const { confirmation } = await f.preview();
  f.denied.add('child');
  assert.equal((await f.remove('root', confirmation)).status, 403);
  f.denied.clear();
  f.running.add('leaf');
  assert.equal((await f.remove('root', confirmation)).status, 409);
  assert.deepEqual(f.calls, []);
});

test('a child created before reservation invalidates the reviewed target set', async () => {
  const f = fixture();
  const { confirmation } = await f.preview();
  f.options.beforeReserve = () => f.add('new-child', 'root');
  assert.equal((await f.remove('root', confirmation)).status, 409);
  assert.deepEqual(f.calls, []);
  assert.equal(f.chats.size, 6);
});

test('partial native failures report completed rows and leave the rest available for a new confirmation', async () => {
  const f = fixture();
  const { confirmation } = await f.preview();
  f.options.onNativeDelete = (chatId) => chatId === 'child' ? { ok: true, body: { ok: true } } : undefined;
  const response = await f.remove('root', confirmation);
  assert.equal(response.status, 502);
  assert.deepEqual((await response.json()).deletedChatIds, ['leaf']);
  assert.ok(f.chats.has('child') && f.chats.has('root'));
  assert.equal(f.chats.get('child').settings_json.chatTreeDeleting, undefined);
  f.options.onNativeDelete = null;
  const retry = await f.preview();
  assert.equal(retry.count, 2);
  assert.deepEqual((await (await f.remove('root', retry.confirmation)).json()).deletedChatIds, ['child', 'root']);
});

test('a session ID appearing during native deletion leaves the platform row available to retry', async () => {
  const f = fixture();
  const { confirmation } = await f.preview();
  f.options.onNativeDelete = (chatId) => { f.chats.get(chatId).session_id = 'new-native-session'; };
  const response = await f.remove('root', confirmation);
  assert.equal(response.status, 409);
  assert.match((await response.json()).error, /native session changed/);
  assert.deepEqual(f.calls.map(([operation, chatId]) => [operation, chatId]), [['native', 'leaf']]);
  assert.ok(f.chats.has('leaf'));
});
