import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import ts from 'typescript';

function load(file, modules = {}) {
  const source = fs.readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
  const compiled = ts.transpileModule(source, { compilerOptions: {
    module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022,
  } }).outputText;
  const exports = {};
  new Function('exports', 'require', compiled)(exports, (name) => {
    assert.ok(Object.hasOwn(modules, name), `unexpected dependency ${name}`);
    return modules[name];
  });
  return exports;
}

const { resolveChatInitiators, hasOtherChatInitiator } = load('app/lib/chatInitiators.ts');
const alice = { id: 'alice', name: 'Alice', email: 'alice@example.com', avatar: 'alice.png' };
const bob = { id: 'bob', name: 'Bob', email: 'bob@example.com', avatar: 'bob.png' };
const ownChat = { chat_id: 'own', owner_sso_id: bob.id, owner_name: bob.name,
  owner_email: bob.email, owner_avatar: bob.avatar };
const inquiry = { ...ownChat, chat_id: 'inquiry', inquiry_source_sso_id: alice.id,
  inquiry_source_name: alice.name, inquiry_source_email: alice.email, inquiry_source_avatar: alice.avatar };

test('A mentioning B’s bot shows A as initiator while ordinary B chats keep B’s avatar', () => {
  const initiators = resolveChatInitiators([ownChat, inquiry], bob);
  assert.equal(hasOtherChatInitiator(initiators, bob), true);
  assert.deepEqual(initiators.get('inquiry'), alice);
  assert.deepEqual(initiators.get('own'), bob);
  assert.equal(inquiry.owner_sso_id, 'bob');
});

test('an inquiry initiated by the viewer alone does not show avatars despite a different bot owner', () => {
  const initiators = resolveChatInitiators([inquiry], alice);
  assert.equal(hasOtherChatInitiator(initiators, alice), false);
  assert.equal(hasOtherChatInitiator(resolveChatInitiators([ownChat, inquiry], alice), alice), true);
});

test('a third viewer still resolves the actual sender without a viewer-relative collaboration role', () => {
  const viewer = { id: 'charlie' };
  const initiators = resolveChatInitiators([{ ...inquiry, collaboration_role: null }], viewer);
  assert.deepEqual(initiators.get('inquiry'), alice);
  assert.equal(hasOtherChatInitiator(initiators, viewer), true);
});

test('the decision uses the entire task list including rows beyond the initial eight', () => {
  const ownChats = Array.from({ length: 8 }, (_, i) => ({ ...ownChat, chat_id: `own-${i}` }));
  assert.equal(hasOtherChatInitiator(resolveChatInitiators([...ownChats, inquiry], bob), bob), true);
  assert.equal(hasOtherChatInitiator(resolveChatInitiators(ownChats, bob), bob), false);
  assert.equal(hasOtherChatInitiator(resolveChatInitiators([], bob), bob), false);
});

test('subagents inherit the root initiator even when their owner differs or rows arrive out of order', () => {
  const child = { ...ownChat, chat_id: 'child', parent_chat_id: 'inquiry' };
  const nested = { ...ownChat, chat_id: 'nested', parent_chat_id: 'child' };
  const initiators = resolveChatInitiators([nested, child, inquiry], bob);
  assert.deepEqual(initiators.get('child'), alice);
  assert.deepEqual(initiators.get('nested'), alice);
  assert.equal(hasOtherChatInitiator(initiators, alice), false);
});

test('legacy own email identities do not trigger other-user avatars', () => {
  const initiators = resolveChatInitiators([{ ...ownChat, owner_sso_id: 'BOB@EXAMPLE.COM' }], bob);
  assert.equal(hasOtherChatInitiator(initiators, bob), false);
  assert.equal(hasOtherChatInitiator(initiators, null), false);
});

test('legacy collaboration fields resolve the sender for recipients and initiators', () => {
  const legacy = { ...ownChat, collaboration_role: 'recipient', collaborator_sso_id: alice.id,
    collaborator_email: alice.email, collaborator_avatar: alice.avatar };
  assert.equal(resolveChatInitiators([legacy], bob).get('own').avatar, alice.avatar);
  assert.deepEqual(resolveChatInitiators([{ ...legacy, collaboration_role: 'initiator' }], alice).get('own'), alice);
});

test('missing sender photos never fall back to the bot owner’s photo', () => {
  const initiators = resolveChatInitiators([{ ...inquiry, inquiry_source_avatar: null }], bob);
  assert.equal(initiators.get('inquiry').avatar, null);
  assert.equal(hasOtherChatInitiator(initiators, bob), true);
});

test('missing parents and cyclic parent links terminate without hiding the row identity', () => {
  const chats = [
    { ...ownChat, parent_chat_id: 'missing' },
    { ...ownChat, chat_id: 'cycle-a', parent_chat_id: 'cycle-b' },
    { ...ownChat, chat_id: 'cycle-b', parent_chat_id: 'cycle-a' },
  ];
  const initiators = resolveChatInitiators(chats, bob);
  assert.equal(initiators.size, 3);
  assert.equal(hasOtherChatInitiator(initiators, bob), false);
});

test('native task queries include the sender profile independently of the viewer', async () => {
  const registry = load('module/tasks/registry.ts', {
    'server-only': {},
    '../rds': { queryWeaconRows: async (sql, args) => {
      assert.match(sql, /collaboration.source_owner_sso_id AS inquiry_source_sso_id/);
      for (const field of ['name', 'email', 'avatar']) {
        assert.ok(sql.includes(`inquiry_source.${field} AS inquiry_source_${field}`));
      }
      assert.match(sql, /LEFT JOIN weacon_users inquiry_source ON inquiry_source.sso_id = collaboration.source_owner_sso_id/);
      assert.equal(args[0], 'charlie');
      return [inquiry];
    } },
    '../rds/schema': { ensureAgentRuntimeSchema: async () => {}, ensureAgentRuntimeSnapshotSchema: async () => {} },
    './providers': {},
    './session-state-store.mjs': { createSessionStateStore: () => ({}) },
    './chat-fork-store': {},
  });
  const chats = await registry.listChats('charlie', 'task', true);
  assert.deepEqual(resolveChatInitiators(chats, { id: 'charlie' }).get('inquiry'), alice);
});
