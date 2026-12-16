import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import ts from 'typescript';
import * as resolution from '../module/tasks/chat-mention-resolution.mjs';

function load(file, modules = {}) {
  const exports = {};
  const code = ts.transpileModule(fs.readFileSync(new URL('../' + file, import.meta.url), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  new Function('exports', 'require', code)(exports, (name) => {
    if (name.endsWith('/local-chats/policy.mjs')) return load('module/local-chats/policy.mjs', {});
    if (name.endsWith('/local-chats/access')) return load('module/local-chats/access.ts', {
      'server-only': {}, 'next/server': { NextResponse: { json: (body, init) => Response.json(body, init) } },
      '../rds': modules['../rds'] ?? {}, './policy.mjs': load('module/local-chats/policy.mjs', {}),
    });
    return modules[name] ?? {};
  });
  return exports;
}

function fixture({ local = false, noSession = false, childTarget = false, failedChat, targetOwner = 'owner', share = false } = {}) {
  const calls = [], identity = { ssoId: 'owner', email: 'owner@example.com' };
  const source = { chat_id: 'source-chat', task_id: 'source-task', provider: 'codex', owner_sso_id: identity.ssoId };
  const target = { chat_id: 'target-chat', task_id: 'target-task', provider: 'codex', owner_sso_id: targetOwner,
    session_id: noSession ? null : 'target-session', allow_shared_continue: share,
    viewer_access: targetOwner === identity.ssoId ? 'owner' : 'observer',
    ...(childTarget ? { parent_chat_id: 'private-parent' } : {}) };
  const children = [{ ...target, chat_id: 'child-chat', provider: 'pi', session_id: 'child-session', parent_chat_id: target.chat_id },
    { ...target, chat_id: 'empty-child', session_id: null, parent_chat_id: target.chat_id }];
  const registry = {
    getChatById: async (id) => id === source.chat_id ? source : null,
    getChat: async (ssoId, id) => {
      calls.push(['owner', id]);
      return [source, target].find((chat) => chat.chat_id === id && chat.owner_sso_id === ssoId) ?? null;
    },
    getChatForViewer: async (_viewer, id) => {
      calls.push(['viewer', id]);
      return [source, target].find((chat) => chat.chat_id === id) ?? null;
    },
    getTaskForChatOwner: async (_owner, id) => ({ task_id: id,
      agent_id: id === source.task_id || local ? 'source-agent' : 'remote-agent', archived_at: id === source.task_id ? null : '2026-10-30' }),
  };
  const linked = load('module/tasks/linked-chat-sessions.ts', {
    './registry': registry, './chat-mention-resolution.mjs': resolution,
    '../rds': { queryWeaconRows: async (_sql, args) => args[0] === target.chat_id ? children : [] },
    '../agents/registry': { dispatchAction: async (_id, action) => {
      assert.equal(action.type, 'aiagent-capabilities'); calls.push(['capability']);
      return { ok: true, body: { ok: true, result: { chatSessionGroups: 1 } } };
    } },
    './chat-session-transfer': { downloadChatSession: async (input) => {
      if (input.chatId === failedChat) throw new Error('source native session missing');
      calls.push(['download', input]); return { snapshotAt: '2026-10-30T10:00:00Z' };
    } },
  });
  const service = load('module/tasks/chat-cli-operations.ts', {
    './registry': registry, './linked-chat-sessions': linked,
    './chat-session-target': { resolveChatSessionTarget: async () => target.chat_id },
    './providers': { isChatProvider: (provider) => ['codex', 'claude-code', 'traex', 'pi'].includes(provider) },
    '../rds/schema': { ensureChatMessageOriginsSchema: () => assert.fail('read must not write provenance') },
    './chat-operation-requests': { reserveChatOperationRequest: () => assert.fail('read must not reserve a mutation receipt') },
  });
  const input = { operation: 'read', agentId: 'source-agent', chatId: target.chat_id,
    sourceContext: { taskId: source.task_id, chatId: source.chat_id, provider: source.provider } };
  return { service, input, identity, calls, source, target,
    execute: (value = input) => service.executeChatCliOperation(service.validateChatCliInput(value), identity) };
}

test('read authorizes the bound account before preparing cross-machine snapshots without starting a turn', async () => {
  const f = fixture();
  const result = await f.execute();
  assert.equal(result.statusCode, 200);
  assert.equal(result.body.ok, true);
  assert.deepEqual(result.body.sessions.map((item) => [item.chatId, item.parentChatId, item.sessionId, item.provider]), [
    ['target-chat', null, 'target-session', 'codex'], ['child-chat', 'target-chat', 'child-session', 'pi'],
    ['empty-child', 'target-chat', null, 'codex'],
  ]);
  assert.deepEqual(f.calls.filter(([kind]) => kind === 'download').map(([, input]) => input.chatId), ['target-chat', 'child-chat']);
  assert.deepEqual(f.calls.slice(0, 2), [['owner', 'target-chat'], ['viewer', 'target-chat']]);
  assert.equal(result.body.sessions[0].source, 'downloaded');
});

test('native session IDs and Chat IDs require the same owner before reading or sending', async () => {
  const f = fixture();
  const { chatId, ...input } = f.input;
  const result = await f.execute({ ...input, sessionId: 'native-on-another-devbox' });
  assert.equal(result.body.chatId, chatId);
  assert.equal(result.body.sessions[0].sessionId, f.target.session_id);
  assert.throws(() => f.service.validateChatCliInput({ ...f.input, sessionId: 'both-addressing-modes' }), /target/);

  for (const share of [false, true]) {
    const unrelated = fixture({ targetOwner: 'another-user', share });
    const native = { ...input, sessionId: 'native-on-another-devbox' };
    await assert.rejects(unrelated.execute(), { status: 404 });
    await assert.rejects(unrelated.execute(native), { status: 404 });
    await assert.rejects(unrelated.execute({ ...native, operation: 'send', text: 'hello',
      requestId: '11111111-1111-4111-8111-111111111111' }), { status: 404 });
    assert.deepEqual(unrelated.calls, Array.from({ length: 3 }, () => ['owner', chatId]));
  }
});

test('unavailable subchat download is an explicit read gap while available main content remains usable', async () => {
  const f = fixture({ failedChat: 'child-chat' });
  const result = await f.execute();
  assert.equal(result.body.sessions[0].error, undefined);
  assert.equal(result.body.sessions[0].snapshotAt, '2026-10-30T10:00:00Z');
  assert.match(result.body.sessions[1].error, /source native session missing/);
  assert.equal(result.body.sessions[1].sessionId, 'child-session');
});

test('same-machine read does not transfer; selecting a subchat does not enumerate its parent or siblings', async () => {
  for (const childTarget of [false, true]) {
    const f = fixture({ local: true, childTarget });
    const result = await f.execute();
    assert.equal(result.body.sessions[0].source, 'local');
    assert.equal(result.body.sessions.length, childTarget ? 1 : 3);
    assert.equal(f.calls.some(([kind]) => kind === 'download'), false);
  }
});

test('read authenticates the source before looking up a target and rejects a missing session before download', async () => {
  const f = fixture();
  await assert.rejects(f.execute({ ...f.input, sourceContext: { ...f.input.sourceContext, chatId: 'forged-chat' } }), /Task context/);
  assert.equal(f.calls.length, 0);
  const uninitialized = fixture({ noSession: true });
  await assert.rejects(uninitialized.execute(), /session/);
  assert.deepEqual(uninitialized.calls, [['owner', 'target-chat']]);
});

test('read permits inspecting the current Chat, but never accepts caller paths, content or mutation IDs', async () => {
  const f = fixture({ local: true });
  Object.assign(f.source, { session_id: 'current-session', viewer_access: 'owner' });
  // A read has no recursive prompt; it may refer to its own authenticated Chat.
  const result = await f.execute({ ...f.input, chatId: f.source.chat_id });
  assert.equal(result.statusCode, 200);
  assert.equal(result.body.sessions[0].chatId, f.source.chat_id);
  assert.equal(result.body.sessions.length, 1);
  for (const extra of [{ output: '/tmp/override' }, { path: '/etc/passwd' }, { text: 'probe' },
    { requestId: '11111111-1111-4111-8111-111111111111' }]) {
    assert.throws(() => f.service.validateChatCliInput({ ...f.input, ...extra }));
  }
});
