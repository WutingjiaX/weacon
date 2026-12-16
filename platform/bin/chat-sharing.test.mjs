import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import test from 'node:test';
import ts from 'typescript';

function load(file, modules = {}) {
  const exports = {};
  const source = readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
  const code = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  new Function('exports', 'require', code)(exports, (name) => {
    if (name.endsWith('/local-chats/policy.mjs')) return load('module/local-chats/policy.mjs');
    if (name.endsWith('/local-chats/access')) return load('module/local-chats/access.ts', {
      'server-only': {}, 'next/server': { NextResponse: { json: (body, init) => Response.json(body, init) } },
      '../rds': modules['../rds'] ?? {}, './policy.mjs': load('module/local-chats/policy.mjs'),
    });
    assert.ok(Object.hasOwn(modules, name), `unexpected import ${name}`);
    return modules[name];
  });
  return exports;
}

function registryFixture() {
  let viewer = 'observer'; let enabled = 0; let capabilityChecks = 0;
  const api = load('module/tasks/registry.ts', {
    'server-only': {}, '../rds': { queryOneWeaconRow: async () => ({ chat_id: 'chat', viewer_access: viewer, allow_shared_continue: enabled }) },
    '../rds/schema': { ensureTaskRequirementSchema: async () => {} },
    './session-state-store.mjs': { createSessionStateStore: () => ({}) },
    './providers': {}, './chat-fork-store': {}, './chat-sharing': { requireSharedChatCapability: async () => { capabilityChecks++; } },
  });
  return { api, set: (role, sharing) => { viewer = role; enabled = sharing; }, checks: () => capabilityChecks };
}

test('sharing only authorizes explicitly opted-in conversation lookups; management stays protected', async () => {
  const f = registryFixture();
  f.set('observer', 1);
  assert.equal(await f.api.getChatForOperator('visitor', 'chat'), null);
  assert.equal((await f.api.getChatForOperator('visitor', 'chat', { allowSharedContinue: true })).viewer_access, 'shared');
  assert.equal(f.checks(), 1);
  f.set('observer', 0);
  assert.equal(await f.api.getChatForOperator('visitor', 'chat', { allowSharedContinue: true }), null);
  for (const role of ['owner', 'collaborator']) {
    f.set(role, 0);
    assert.equal((await f.api.getChatForOperator('existing', 'chat')).viewer_access, role);
  }
});

function sharingFixture(capability = 1, provider = 'codex') {
  const updates = []; const events = [];
  const api = load('module/tasks/chat-sharing.ts', {
    'server-only': {}, '../agents/registry': { dispatchAction: async () => ({ ok: true, body: { ok: true, result: { providers: { [provider]: { messageAttribution: capability } } } } }) },
    '../rds/schema': { ensureChatSharingSchema: async () => {} },
    './registry': { getTaskForChatOwner: async () => ({ task_id: 'task', agent_id: 'agent' }) },
    './bus': { publishChatEvent: (event) => events.push(event) },
    '../rds': { withWeaconTransaction: async (work) => work({
      queryOne: async () => ({ chat_id: 'chat' }),
      execute: async (sql, args) => { updates.push({ sql, args }); return { affectedRows: 1 }; },
    }) },
  });
  return { api, updates, events };
}
const chat = { chat_id: 'chat', task_id: 'task', owner_sso_id: 'owner', provider: 'codex' };
test('enabling requires proven message attribution; disabling cancels only unclaimed sharing submissions', async () => {
  const old = sharingFixture(0);
  await assert.rejects(old.api.updateChatSharing(chat, true), /不支持分享续聊/);
  assert.equal(old.updates.length, 0);
  await old.api.updateChatSharing(chat, false);
  assert.equal(old.updates.length, 2);
  assert.match(old.updates[1].sql, /status IN \('queued','failed'\)/);
  assert.match(old.updates[1].sql, /sharedContinue/);
  assert.doesNotMatch(old.updates[1].sql, /'running'|'steering'|'dispatch_unknown'/);
  assert.equal(old.events[0].payload.allowSharedContinue, false);
});

test('Antigravity Agent Chats can opt in once their DevBox advertises Antigravity attribution', async () => {
  const agentChat = { ...chat, provider: 'antigravity', chat_kind: 'agent-chat' };
  for (const unsupported of [sharingFixture(), sharingFixture(0, 'antigravity')]) {
    await assert.rejects(unsupported.api.updateChatSharing(agentChat, true), { status: 409 });
    assert.equal(unsupported.updates.length, 0);
  }
  const supported = sharingFixture(1, 'antigravity');
  await supported.api.updateChatSharing(agentChat, true);
  assert.deepEqual(supported.updates[0].args, [1, agentChat.chat_id]);
  assert.deepEqual(supported.events[0].payload, { allowSharedContinue: true });
});

function attributionFixture(available = true, originReady = available) {
  const sources = new Map();
  const records = new Map(); let queries = 0;
  const execute = async (sql, args) => {
    if (sql.startsWith('INSERT')) {
      const [chat_id, message_id, actor_sso_id, source, action_id, payload_hash, source_chat_id, source_task_id] = args;
      const key = `${chat_id}:${message_id}`;
      if (!records.has(key)) records.set(key, { chat_id, message_id, actor_sso_id, source, action_id, payload_hash, source_chat_id, source_task_id });
    }
    if (sql.startsWith('UPDATE')) {
      const [action, chatId, id] = args; records.get(`${chatId}:${id}`).action_id = action;
    }
  };
  const query = async (sql, args) => {
    queries++;
    if (sql.startsWith('SELECT actor_sso_id')) return [records.get(`${args[0]}:${args[1]}`)].filter(Boolean);
    return [...records.values()].filter((row) => row.chat_id === args[0] && (args.includes(row.message_id) || args.includes(row.action_id)))
      .map((row) => ({ ...row, name: row.actor_sso_id.toUpperCase(), avatar: `${row.actor_sso_id}.png` }));
  };
  const api = load('module/tasks/chat-message-attributions.ts', {
    'server-only': {}, 'node:crypto': { createHash },
    '../rds': { executeWeacon: execute, queryWeaconRows: query },
    './chat-message-origin': load('module/tasks/chat-message-origin.ts', { 'server-only': {}, './registry': { getChatForViewer: async (viewer, id) => sources.get(`${viewer}:${id}`) ?? null } }),
    '../rds/schema': { chatMessageOriginsSchemaAvailable: async () => originReady, ensureChatMessageOriginsSchema: async () => { if (!originReady) throw new Error('migration 064 required'); }, chatSharingSchemaAvailable: async () => available, ensureChatSharingSchema: async () => { if (!available) throw new Error('migration 063 required'); } },
  });
  return { api, records, sources, queries: () => queries };
}
const actorInput = (id, actor = 'alice') => ({ chatId: 'chat', messageId: id, actorSsoId: actor, source: 'web', actionId: `action-${id}`, content: { text: 'same text' } });
test('attribution refuses identity/content reuse and never stores prompt text or avatar snapshots', async () => {
  const f = attributionFixture();
  await f.api.recordMessageAttribution(actorInput('one'));
  await f.api.recordMessageAttribution(actorInput('one'));
  await assert.rejects(f.api.recordMessageAttribution(actorInput('one', 'bob')), /其他发送者/);
  await assert.rejects(f.api.recordMessageAttribution({ ...actorInput('one'), content: 'different' }), /不同内容/);
  assert.doesNotMatch(JSON.stringify([...f.records.values()]), /same text|alice.png/);
});
test('same-text users are batch joined by explicit IDs for native, live and batched history', async () => {
  const f = attributionFixture();
  await f.api.recordMessageAttribution(actorInput('one', 'alice'));
  await f.api.recordMessageAttribution(actorInput('two', 'bob'));
  const before = f.queries();
  const events = await f.api.attributeChatEvents('chat', [
    { stage: 'started', actionId: 'action-one', payload: { text: 'same text' } },
    { stage: 'progress', payload: { event: { weaconMessageId: 'two', text: 'same text' } } },
    { stage: 'progress', payload: { events: [{ weaconMessageId: 'one' }, { weaconMessageId: 'two' }] } },
    { stage: 'progress', payload: { text: 'same text', actor: { id: 'forged' }, event: { weaconActor: { id: 'forged' } } } },
  ]);
  assert.equal(f.queries() - before, 1);
  assert.equal(events[0].payload.actor.id, 'alice');
  assert.equal(events[1].payload.event.weaconActor.id, 'bob');
  assert.deepEqual(events[2].payload.events.map((event) => event.weaconActor.id), ['alice', 'bob']);
  assert.equal(events[3].payload.actor, undefined);
  assert.equal(events[3].payload.event.weaconActor, undefined);
  assert.equal((await f.api.attributeChatEvents('different-chat', [events[0]]))[0].payload.actor, undefined);
});
test('Antigravity projection history hydrates identical prompts by message ID across transport retries', async () => {
  const f = attributionFixture();
  await f.api.recordMessageAttribution({ ...actorInput('one', 'owner'), required: true });
  const sharedInput = { ...actorInput('two', 'visitor'), required: true };
  await f.api.recordMessageAttribution(sharedInput);
  await f.api.recordMessageAttribution({ ...sharedInput, actionId: 'queue-retry-two' });
  const rows = [
    { type: 'started', action_id: 'action-one', payload: { text: 'same text', messageId: 'one' } },
    { type: 'started', action_id: 'queue-retry-two', payload: { text: 'same text', messageId: 'two' } },
    { type: 'progress', payload: { event: { item: { type: 'userMessage', text: 'same text' } } } },
  ];
  const refreshed = await f.api.attributeChatEvents('chat', rows, 'visitor');
  assert.deepEqual(refreshed.map((event) => event.payload.actor?.id), ['owner', 'visitor', undefined]);
  const [live] = await f.api.attributeChatEvents('chat', [
    { stage: 'started', actionId: 'queue-retry-two', payload: rows[1].payload },
  ]);
  assert.deepEqual(live.payload.actor, refreshed[1].payload.actor);
});

test('legacy schema preserves conversations without believing untrusted native actor fields', async () => {
  const f = attributionFixture(false);
  await f.api.recordMessageAttribution(actorInput('one'));
  assert.equal(f.records.size, 0);
  await assert.rejects(f.api.recordMessageAttribution({ ...actorInput('one'), required: true }), /migration/);
  const [event] = await f.api.attributeChatEvents('chat', [{ stage: 'progress', payload: { event: { weaconActor: { id: 'forged' } } } }]);
  assert.equal(event.payload.event.weaconActor, undefined);
});

test('source Chat identity is immutable and restores per message in live and native history', async () => {
  const f = attributionFixture();
  const origin = { chatId: 'source-a', taskId: 'task-a' };
  f.sources.set('viewer:source-a', { chat_id: 'source-a', task_id: 'task-a', title: '来源 A', viewer_access: 'owner' });
  await f.api.recordMessageAttribution({ ...actorInput('one'), origin });
  await f.api.recordMessageAttribution({ ...actorInput('one'), origin, actionId: 'retry-one' });
  await assert.rejects(f.api.recordMessageAttribution({ ...actorInput('one'), origin: { ...origin, chatId: 'source-c' } }));
  await assert.rejects(f.api.recordMessageAttribution(actorInput('one')));
  await f.api.recordMessageAttribution({ ...actorInput('two'), origin: { chatId: 'source-c', taskId: 'task-c' } });
  const input = [
    { stage: 'started', actionId: 'retry-one', payload: { text: 'same text' } },
    { stage: 'progress', payload: { events: [{ weaconMessageId: 'two' }, { weaconMessageId: 'one' }] } },
    { stage: 'progress', payload: { origin: { chatId: 'forged' }, event: { weaconOrigin: { chatId: 'forged' } } } },
  ];
  const [live, native, forged] = await f.api.attributeChatEvents('chat', input, 'viewer');
  assert.deepEqual(live.payload.origin, { ...origin, title: '来源 A' });
  assert.deepEqual(native.payload.events.map((event) => event.weaconOrigin), [{ title: null }, live.payload.origin]);
  assert.equal(forged.payload.origin, undefined);
  assert.equal(forged.payload.event.weaconOrigin, undefined);
  assert.equal(f.records.get('chat:one').action_id, 'retry-one');
});

test('source links are resolved for each viewer and do not disclose another link capability', async () => {
  const f = attributionFixture();
  await f.api.recordMessageAttribution({ ...actorInput('one'), origin: { chatId: 'source', taskId: 'task' } });
  const input = [{ stage: 'started', actionId: 'action-one', payload: {} }];
  f.sources.set('owner:source', { chat_id: 'source', task_id: 'task', title: 'private title', viewer_access: 'owner' });
  f.sources.set('observer:source', { chat_id: 'source', task_id: 'task', title: 'private title', viewer_access: 'observer' });
  const owner = await f.api.attributeChatEvents('chat', input, 'owner');
  assert.equal(owner[0].payload.origin.title, 'private title');
  for (const viewer of ['observer', 'deleted', undefined]) {
    const events = await f.api.attributeChatEvents('chat', owner, viewer);
    assert.deepEqual(events[0].payload.origin, { title: null });
    assert.doesNotMatch(JSON.stringify(events), /private title|source|task/);
  }
});

test('migration 063-only deployments keep ordinary messages but reject new source writes before delivery', async () => {
  const f = attributionFixture(true, false);
  await f.api.recordMessageAttribution(actorInput('ordinary'));
  assert.equal(f.records.size, 1);
  await assert.rejects(f.api.recordMessageAttribution({ ...actorInput('source'), origin: { chatId: 'a', taskId: 't' } }), /064/);
  assert.equal(f.records.size, 1);
});


test('sharing cannot turn a local session into a remotely controllable target', async () => {
  const f = sharingFixture(1);
  await assert.rejects(f.api.updateChatSharing({ ...chat, chat_kind: 'local-chat' }, true), { status: 409 });
  assert.deepEqual(f.updates, []); assert.deepEqual(f.events, []);
});
