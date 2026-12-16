import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import test from 'node:test';
import ts from 'typescript';

function load(file, modules = {}) {
  const code = ts.transpileModule(fs.readFileSync(new URL(`../module/${file}.ts`, import.meta.url), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
  }).outputText;
  const exports = {};
  new Function('exports', 'require', code)(exports, (key) => {
    if (key === 'server-only') return {};
    assert.ok(key in modules, `unexpected import ${key}`);
    return modules[key];
  });
  return exports;
}
const protocol = load('local-chats/protocol', { 'node:crypto': { createHash }, 'node:path': path });
const event = (extra = {}) => ({ protocolVersion: 1, eventId: 'event', agentId: 'agent', provider: 'codex',
  sessionId: 'session', providerHomeKey: 'home', locatorId: 'locator', cwd: '/project', branchKind: 'non_git', branchName: 'default',
  eventType: 'stop', runtimeState: 'idle', observedAt: new Date().toISOString(), sequence: 1,
  completion: { id: 'a'.repeat(64), answer: 'review ready' }, ...extra });

test('completion extension is bounded and only accepted with a stopped native observation', () => {
  assert.deepEqual(protocol.parseLocalChatEvent(event()).completion, event().completion);
  for (const extra of [{ eventType: 'session-start' }, { eventType: 'session-end' }, { runtimeState: 'running' },
    { runtimeState: 'unknown' }, { completion: { id: 'raw-native-id', answer: 'text' } },
    { completion: { id: 'a'.repeat(64), answer: ' ' } }, { completion: { id: 'a'.repeat(64), answer: 'a'.repeat(4001) } },
    { completion: { id: 'a'.repeat(64), answer: 'text', ownerSsoId: 'forged' } }]) {
    assert.throws(() => protocol.parseLocalChatEvent(event(extra)), /completion/);
  }
  assert.equal(protocol.parseLocalChatEvent(event({ completion: undefined })).completion, undefined);
});

test('local completions call the existing provider notifier with stable per-Chat/per-turn identity', async () => {
  const calls = [];
  const notifier = load('local-chats/notifications', { './protocol': protocol, '../bot/chat-notifier': Object.fromEntries([
    ['notifyClaudeTurnComplete', 'claude-code'], ['notifyCodexTurnComplete', 'codex'], ['notifyTraexTurnComplete', 'traex'],
    ['notifyDshTurnComplete', 'dsh'], ['notifyAntigravityTurnComplete', 'antigravity'],
  ].map(([method, provider]) => [method, async (...args) => calls.push({ provider, args })])) });
  for (const provider of ['claude-code', 'codex', 'traex']) await notifier.notifyLocalCompletion('chat', event({ provider }));
  assert.deepEqual(calls.map((call) => call.provider), ['claude-code', 'codex', 'traex']);
  assert.equal(calls[0].args[2], 'review ready');
  assert.equal(calls[0].args[1].length, 40);
  const key = calls[0].args[1];
  await notifier.notifyLocalCompletion('chat', event({ eventId: 'retry' }));
  assert.equal(calls.at(-1).args[1], key);
  await notifier.notifyLocalCompletion('other-chat', event());
  assert.notEqual(calls.at(-1).args[1], key);
  await notifier.notifyLocalCompletion('chat', event({ completion: { id: 'b'.repeat(64), answer: 'next round' } }));
  assert.notEqual(calls.at(-1).args[1], key);
  const before = calls.length;
  await notifier.notifyLocalCompletion('chat', event({ completion: undefined }));
  assert.equal(calls.length, before);
  for (const provider of ['dsh', 'antigravity']) {
    await notifier.notifyLocalCompletion('chat', event({ provider }), true);
    assert.deepEqual(calls.at(-1), { provider, args: ['chat', key, 'review ready', true, true] });
    await notifier.notifyLocalCompletion('chat', event({ provider }));
    assert.deepEqual(calls.at(-1), { provider, args: ['chat', key, 'review ready'] });
  }
});

test('only authenticated native launcher completions carry the card reply hint', async () => {
  const calls = [];
  const { postLocalChatEvent } = load('local-chats/http', {
    'next/server': { NextResponse: Response }, '../agents/registry': { getAgent: async () => ({ owner_sso_id: 'owner' }) },
    '../devbox/keys': { authenticateBoundAgent: async key => ({ ok: key === 'key', ownerSsoId: 'owner' }) },
    '../rds': { queryOneWeaconRow: async () => ({ key_value: 'key' }) }, '../rds/schema': {}, './protocol': protocol,
    './index': { upsertLocalChat: async (...args) => { calls.push(args); return { chatId: 'chat' }; } },
  });
  const submit = (payload, auth = 'key') => postLocalChatEvent(new Request('http://platform/events', {
    method: 'POST', headers: { authorization: `Bearer ${auth}`, 'x-weacon-local-prompt-relay': '1' }, body: JSON.stringify(payload),
  }));
  assert.equal((await submit(event({ provider: 'dsh' }), 'wrong')).status, 401);
  assert.equal(calls.length, 0);
  for (const [payload, ready] of [[event({ provider: 'antigravity' }), true], [event({ provider: 'dsh' }), true],
    [event({ provider: 'dsh', completion: undefined }), false], [event(), false]]) {
    assert.equal((await submit(payload)).status, 200);
    assert.deepEqual(calls.at(-1)[0], protocol.parseLocalChatEvent(payload, protocol.LOCAL_CHAT_EVENT_PROVIDERS));
    assert.equal(calls.at(-1)[2], ready);
  }
});

test('upsert retries notification after committed duplicate receipt and never notifies hidden or rejected sessions', async () => {
  let attempts = 0; let duplicate = false; let hidden = false; let reject = false;
  const calls = [];
  const index = load('local-chats/index', {
    '../rds': { withWeaconTransaction: async (fn) => fn({}) },
    '../rds/schema': { ensureLocalChatsSchema: async () => {}, localFolderArchiveBridgeAvailable: async () => false },
    '../tasks/registry': {}, '../tasks/chat-title': {}, '../tasks/bus': { publishChatEvent: () => {} },
    './protocol': protocol,
    './store': { acceptLocalChatEvent: async () => {
      if (reject) throw new Error('binding changed');
      return { chatId: 'chat', taskId: 'task', folderId: 'folder', duplicate, changed: !duplicate, hidden };
    } },
    './notifications': { notifyLocalCompletion: async (chatId, value) => {
      if (!value.completion) return;
      calls.push({ chatId, value });
      if (++attempts === 1) throw new Error('temporary Bot failure');
    } },
  });
  await assert.rejects(index.upsertLocalChat(event(), {}), /temporary Bot failure/);
  duplicate = true;
  assert.equal((await index.upsertLocalChat(event(), {})).duplicate, true);
  assert.equal(calls.length, 2, 'the Agent must be able to replay the same committed event');
  hidden = true; await index.upsertLocalChat(event(), {});
  assert.equal(calls.length, 2);
  hidden = false; reject = true;
  await assert.rejects(index.upsertLocalChat(event(), {}), /binding changed/);
  assert.equal(calls.length, 2);
});
