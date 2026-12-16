import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import test from 'node:test';
import ts from 'typescript';

function load(file, modules) {
  const source = fs.readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
  const code = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const exports = {};
  new Function('exports', 'require', code)(exports, (name) => modules[name] ?? {});
  return exports;
}

const offline = { ok: false, status: 503, notDispatched: true, body: { error: 'agent offline' } };
const active = { ok: true, body: { ok: false, type: 'chat-session-transfer', error: 'chat-session-transfer: active chat cannot be deleted' } };

function fixture({ settings = { model: 'original' }, schema = true, dispatch = async () => offline, chatFields = {} } = {}) {
  let deleted = false;
  let cleanups = 0;
  let queries = 0;
  let tail = Promise.resolve();
  const tx = {
    queryOne: async () => { queries++; return deleted ? null : { settings_json: JSON.stringify(settings) }; },
    execute: async (sql, args) => {
      if (sql.includes('JSON_REMOVE')) {
        delete settings.userReferencesDeleting;
        delete settings.userReferenceDeletionAttempts;
      } else {
        assert.match(sql, /JSON_SET/);
        settings.userReferenceDeletionAttempts = JSON.parse(args[0]);
        if (sql.includes("'$.userReferencesDeleting', true")) settings.userReferencesDeleting = true;
      }
      return { affectedRows: 1 };
    },
  };
  const lifecycle = load('module/tasks/user-session-reference-lifecycle.ts', {
    'node:crypto': crypto,
    '../rds': { withWeaconTransaction: (fn) => {
      const result = tail.then(() => fn(tx));
      tail = result.catch(() => {});
      return result;
    } },
    '../rds/schema': { userSessionReferenceSchemaAvailable: async () => schema },
    './user-session-reference-store': { scheduleUserSessionReferenceCleanup: async () => { cleanups++; } },
  });
  const chat = { chat_id: 'chat', task_id: 'task', owner_sso_id: 'alice', provider: 'codex', session_id: 'session', running: false, ...chatFields,
    get settings_json() { return JSON.stringify(settings); } };
  const task = { task_id: 'task', agent_id: 'agent', requirement_id: 1, status: 'ready' };
  const registry = {
    getChatForOperator: async () => deleted ? null : chat,
    getTaskForChatOwner: async () => task,
    deleteChatById: async () => { deleted = true; },
  };
  class ChatTreeDeletionError extends Error {
    constructor(message, status) { super(message); this.status = status; this.deletedChatIds = []; }
  }
  const route = load('app/api/tasks/chat/[chatId]/route.ts', {
    'node:crypto': crypto,
    'next/server': { NextResponse: { json: (body, init) => ({ ...body, statusCode: init?.status ?? 200 }) } },
    'next/headers': { cookies: () => ({ get: () => ({ value: 'cookie' }) }) },
    '@/module/auth': { parseSession: () => ({ ssoId: 'alice' }) },
    '@/module/tasks/registry': registry,
    '@/module/agents/registry': { dispatchAction: dispatch },
    '@/module/tasks/user-session-reference-lifecycle': lifecycle,
    '@/module/tasks/chat-tree-deletion': { ChatTreeDeletionError, deleteChatTree: async (_ssoId, target, _confirmation, removeChat) => {
      await removeChat(target);
      return [target.chat.chat_id];
    } },
    '@/module/local-chats': { hideLocalChat: async (owner, chatId) => owner === 'alice' && chatId === 'chat' },
  });
  const service = load('module/tasks/user-session-references.ts', {
    './registry': registry,
    '../agents/access': { requireDevboxUse: async () => {} },
    '../rds': { queryOneWeaconRow: async () => ({ email: 'alice@example.com' }) },
  });
  return {
    lifecycle, settings, chat, deleted: () => deleted, cleanups: () => cleanups, queries: () => queries,
    remove: () => route.DELETE(new Request('http://test/chat', { method: 'DELETE' }), { params: { chatId: 'chat' } }),
    context: () => service.userReferenceContext('alice', 'chat'),
  };
}

for (const [name, result] of [['not dispatched', offline], ['active chat rejected before cleanup', active]]) {
  test(`${name}: failed deletion preserves the Chat and restores User operations`, async () => {
    const f = fixture({ dispatch: async () => result });
    assert.equal((await f.remove()).statusCode, 502);
    assert.equal(f.deleted(), false);
    assert.equal(f.cleanups(), 1); // Old snapshots stay invalidated; a new selection prepares new ones.
    assert.deepEqual(f.settings, { model: 'original' });
    assert.equal((await f.context()).chat, f.chat);
  });
}

for (const [name, result] of [
  ['timeout', { ok: false, status: 504, body: { error: 'timed out' } }],
  ['provider HTTP error', { ok: false, status: 503, body: { error: 'agent offline' } }],
  ['possible partial native cleanup', { ok: true, body: { ok: false, type: 'chat-session-transfer', error: 'EACCES' } }],
]) {
  test(`${name}: an uncertain or partially executed deletion keeps its fence`, async () => {
    const f = fixture({ dispatch: async () => result });
    assert.equal((await f.remove()).statusCode, 502);
    assert.equal(f.deleted(), false);
    assert.equal(f.settings.userReferencesDeleting, true);
    assert.equal(f.settings.userReferenceDeletionAttempts.length, 1);
    await assert.rejects(f.context, /当前对话正在删除/);
  });
}

test('a failed retry cannot clear an earlier unknown deletion', async () => {
  let calls = 0;
  const f = fixture({ dispatch: async () => ++calls === 1 ? { ok: false, status: 504 } : offline });
  await f.remove();
  const original = structuredClone(f.settings.userReferenceDeletionAttempts);
  await f.remove();
  assert.deepEqual(f.settings.userReferenceDeletionAttempts, original);
  await assert.rejects(f.context, /当前对话正在删除/);
});

test('concurrent rejected deletions restore only their own attempt', async () => {
  let resolveFirst;
  let started;
  const entered = new Promise((resolve) => { started = resolve; });
  let calls = 0;
  const f = fixture({ dispatch: async () => {
    if (++calls !== 1) return offline;
    started();
    return new Promise((resolve) => { resolveFirst = resolve; });
  } });
  const first = f.remove();
  await entered;
  const original = structuredClone(f.settings.userReferenceDeletionAttempts);
  assert.equal((await f.remove()).statusCode, 502);
  assert.deepEqual(f.settings.userReferenceDeletionAttempts, original);
  await assert.rejects(f.context, /当前对话正在删除/);
  resolveFirst(active);
  assert.equal((await first).statusCode, 502);
  assert.equal((await f.context()).chat, f.chat);
  assert.deepEqual(f.settings, { model: 'original' });
});

test('pre-upgrade or lost attempt metadata preserves the existing unknown fence', async () => {
  const f = fixture({ settings: { model: 'original', userReferencesDeleting: true } });
  await f.remove();
  assert.deepEqual(f.settings.userReferenceDeletionAttempts, ['legacy']);
  await assert.rejects(f.context, /当前对话正在删除/);
  const attempt = await f.lifecycle.beginUserReferenceChatDeletion('chat');
  delete f.settings.userReferenceDeletionAttempts;
  await f.lifecycle.restoreUserReferenceChatAfterRejectedDeletion('chat', attempt);
  assert.equal(f.settings.userReferencesDeleting, true);
});

test('restoring an already settled attempt cannot affect a later deletion', async () => {
  const f = fixture();
  const old = await f.lifecycle.beginUserReferenceChatDeletion('chat');
  await f.lifecycle.restoreUserReferenceChatAfterRejectedDeletion('chat', old);
  const next = await f.lifecycle.beginUserReferenceChatDeletion('chat');
  await f.lifecycle.restoreUserReferenceChatAfterRejectedDeletion('chat', old);
  assert.deepEqual(f.settings.userReferenceDeletionAttempts, [next]);
  await assert.rejects(f.context, /当前对话正在删除/);
});

test('successful native deletion removes the Chat after fencing its references', async () => {
  const f = fixture({ dispatch: async () => ({ ok: true, body: { ok: true, result: { deleted: true } } }) });
  assert.equal((await f.remove()).ok, true);
  assert.equal(f.deleted(), true);
  assert.equal(f.cleanups(), 1);
});

test('databases without User references keep the legacy deletion path', async () => {
  const f = fixture({ schema: false });
  assert.equal((await f.remove()).statusCode, 502);
  assert.equal(f.queries(), 0);
  assert.equal(f.cleanups(), 0);
  assert.equal((await f.context()).chat, f.chat);
});

test('Antigravity Agent Chat deletion waits for an exact DevBox confirmation', async () => {
  const pending = { ok: true, status: 202, body: { ok: true, type: 'chat-session-transfer' } };
  const wrongChat = { ok: true, body: { ok: true, result: { chatId: 'different', deleted: true } } };
  const deleted = { ok: true, body: { ok: true, result: { chatId: 'chat', deleted: true } } };
  const results = [pending, wrongChat, deleted];
  const f = fixture({
    chatFields: { provider: 'antigravity', chat_kind: 'agent-chat' },
    dispatch: async (agentId, action, options) => {
      assert.equal(agentId, 'agent');
      assert.deepEqual(action, { type: 'chat-session-transfer', payload: {
        operation: 'delete-native', taskId: 'task', chatId: 'chat', sessionId: 'session', provider: 'antigravity',
      } });
      assert.ok(options.timeoutMs > 20_000);
      return results.shift();
    },
  });
  while (results.length > 1) {
    assert.equal((await f.remove()).statusCode, 502);
    assert.equal(f.deleted(), false);
    assert.equal(f.settings.userReferencesDeleting, true);
    assert.equal(f.cleanups(), 0);
  }
  assert.equal((await f.remove()).ok, true);
  assert.equal(f.deleted(), true);
});

for (const body of [
  { error: 'chat-session-transfer: invalid provider' },
  { code: 'ANTIGRAVITY_DELETE_UNSUPPORTED', error: 'Antigravity CLI must be upgraded' },
  { code: 'ANTIGRAVITY_DELETE_SCOPE_MISMATCH', error: 'session ownership could not be verified' },
]) {
  test(`Antigravity deletion restores its attempt when rejected before cleanup (${body.code ?? 'old Agent'})`, async () => {
    const f = fixture({ chatFields: { provider: 'antigravity' },
      dispatch: async () => ({ ok: false, body: { ok: false, type: 'chat-session-transfer', ...body } }) });
    const result = await f.remove();
    assert.equal(result.statusCode, 409);
    assert.equal(result.error, body.code ? body.error : '请升级开发机的 weacon-agent 后再删除 Antigravity 对话');
    assert.deepEqual(f.settings, { model: 'original' });
    assert.equal(f.deleted(), false);
    assert.equal(f.cleanups(), 0);
  });
}

test('Antigravity running Chat cannot be deleted and a registered local Chat can only be hidden', async () => {
  const dispatch = async () => assert.fail('must not dispatch native cleanup');
  const running = fixture({ dispatch, chatFields: { provider: 'antigravity', running: true } });
  assert.equal((await running.remove()).statusCode, 409);
  assert.equal(running.cleanups(), 0);
  const local = fixture({ dispatch, chatFields: { provider: 'antigravity', chat_kind: 'local-chat' } });
  assert.deepEqual(await local.remove(), { ok: true, hidden: true, statusCode: 200 });
  assert.equal(local.deleted(), false);
  assert.equal(local.cleanups(), 0);
});
