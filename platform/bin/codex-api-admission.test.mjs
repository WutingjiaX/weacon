import { legacyDigitalEmployeeModules } from './digital-employee-test-modules.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import test from 'node:test';
import ts from 'typescript';

const require = createRequire(import.meta.url);
function load(file, mocks = {}) {
  const exports = {};
  const code = ts.transpileModule(fs.readFileSync(new URL(`../${file}`, import.meta.url), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
  }).outputText;
  new Function('exports', 'require', code)(exports, (name) => {
    if (name.endsWith('/tasks/temporary-chat-action')) return { prepareTemporaryChatAction: async (_agentId, action) => action };
    if (name.endsWith('/local-chats/policy.mjs')) return load('module/local-chats/policy.mjs');
    if (name.endsWith('/local-chats/access')) return load('module/local-chats/access.ts', {
      'server-only': {}, 'next/server': { NextResponse: { json: (body, init) => Response.json(body, init) } },
      '../rds': mocks['../rds'] ?? {}, './policy.mjs': load('module/local-chats/policy.mjs'),
      '../tasks/chat-creation-links': load('module/tasks/chat-creation-links.ts', { 'server-only': {}, '../rds/schema': {} }),
    });
    if (Object.hasOwn(legacyDigitalEmployeeModules, name)) return legacyDigitalEmployeeModules[name];
    if (Object.hasOwn(mocks, name)) return mocks[name];
    if (name.startsWith('node:')) return require(name);
    throw new Error(`Unexpected import ${name}`);
  });
  return exports;
}
const types = load('module/codex-api/types.ts');
const selection = load('module/codex-api/selection.ts', { './types': types });
const binding = { providerId: 'provider-one', version: 'v1', modelId: 'api-model' };
const apiPreferences = { model: types.apiModelAlias(binding), effort: 'high', codexApi: binding };
const nativePreferences = { model: 'native-model', effort: 'low', cwdPath: '.' };

function fixture({ personal = false, transport = 'direct-http', sessionId = null, supportsPersonalApi = true, replies = [],
  origin = 'user', attributed = false, sharingSchema = true } = {}) {
  let chat = { provider: 'codex', chat_id: 'chat', task_id: 'task', owner_sso_id: 'alice', session_id: sessionId,
    settings_json: structuredClone(personal ? apiPreferences : nativePreferences) };
  const pending = { id: 1, action_id: 'admission-test', message_id: 'stable-message', chat_id: 'chat', task_id: 'task', status: 'queued',
    payload_json: { text: 'queued prompt', mentions: [], resourceIds: [], origin,
      ...(attributed ? { messageSource: 'web', submittedBySsoId: 'alice' } : {}) } };
  const attribution = attributed && sharingSchema ? { chat_id: pending.chat_id, message_id: pending.message_id,
    actor_sso_id: pending.payload_json.submittedBySsoId, action_id: pending.action_id, source: 'web' } : null;
  const bot = { id: 12, action_id: pending.action_id, status: 'queued_chat' };
  const card = { id: 13, source_message_id: bot.id, idempotency_key: `turn:${pending.action_id}`, sent_message_id: 'existing-card' };
  const sends = [];
  let failCardWrite = false;
  const actions = new Map();
  const queues = new Map();
  const writes = [];
  const configs = [];
  let probes = 0;
  let beforeConfig;
  let tail = Promise.resolve();
  const transaction = async (fn) => {
    const previous = tail;
    let release;
    tail = new Promise((done) => { release = done; });
    await previous;
    const before = structuredClone({ chat, pending, bot, card, attribution });
    try {
      return await fn({ queryOne: async (sql, args) => {
        if (sql.includes('FROM weacon_reverse_actions') || sql.includes('FROM weacon_ws_actions')) {
          const row = queues.get(args[0]);
          return row?.status === 'failed' && row.response_status === 400 ? structuredClone(row) : null;
        }
        assert.match(sql, /FOR UPDATE/);
        if (sql.includes('FROM weacon_action_dispatches')) return structuredClone(actions.get(args[0]) ?? null);
        if (sql.includes('FROM weacon_user_bot_messages')) return bot.action_id === args[0] && bot.status === 'queued_chat' ? structuredClone(bot) : null;
        if (sql.includes('FROM weacon_chat_message_queue')) {
          if (sql.includes('id = ? AND action_id = ?')) return pending.id === args[0] && pending.action_id === args[1] && pending.status === 'dispatching' ? structuredClone(pending) : null;
          if (sql.includes("status = 'queued'")) return pending.status === 'queued' ? structuredClone(pending) : null;
          return ['dispatching','steering','dispatch_unknown','running','failed'].includes(pending.status) ? structuredClone(pending) : null;
        }
        return structuredClone(chat);
      }, query: async (sql, [chatId, messageId, actionId]) => {
        assert.match(sql, /FROM weacon_chat_message_attributions WHERE chat_id = \? AND message_id = \? AND action_id = \?/);
        return attribution && attribution.chat_id === chatId && attribution.message_id === messageId && attribution.action_id === actionId
          ? [{ message_id: attribution.message_id }] : [];
      }, execute: async (sql, args) => {
        if (sql.includes('UPDATE weacon_chat_message_queue')) {
          if (sql.includes('SET action_id = ?')) { pending.action_id = args[0]; pending.status = 'queued'; pending.last_error = args[1]; }
          else if (sql.includes("SET status = 'dispatching'")) pending.status = 'dispatching';
          return { affectedRows: 1 };
        }
        if (sql.includes('UPDATE weacon_chat_message_attributions')) {
          assert.ok(sharingSchema, 'older schemas lack the attribution table');
          assert.match(sql, /WHERE chat_id = \? AND message_id = \? AND actor_sso_id = \? AND /);
          const [nextActionId, chatId, messageId, actorSsoId, priorActionId] = args;
          if (!attribution || attribution.chat_id !== chatId || attribution.message_id !== messageId
            || attribution.actor_sso_id !== actorSsoId) return { affectedRows: 0 };
          const matches = sql.includes("AND source = 'web' AND action_id <> ?")
            ? attribution.source === 'web' && attribution.action_id !== priorActionId : attribution.action_id === priorActionId;
          if (!matches) return { affectedRows: 0 };
          attribution.action_id = nextActionId;
          return { affectedRows: 1 };
        }
        if (sql.includes('UPDATE weacon_user_bot_messages')) { bot.action_id = args[0]; return { affectedRows: 1 }; }
        if (sql.includes('UPDATE weacon_user_bot_outbox')) {
          if (failCardWrite) throw new Error('card write failed');
          card.idempotency_key = args[0]; return { affectedRows: 1 };
        }
        if (sql.includes('JSON_SET')) chat.settings_json.codexSourceLocked = true;
        else chat.settings_json = JSON.parse(args[0]);
        return { affectedRows: 1 };
      } });
    } catch (error) {
      chat = before.chat;
      Object.assign(pending, before.pending);
      Object.assign(bot, before.bot);
      Object.assign(card, before.card);
      if (attribution) Object.assign(attribution, before.attribution);
      throw error;
    }
    finally { release(); }
  };
  const agent = { agent_id: 'agent', ip: 'fixture', port: 1, report_age_seconds: 0, channel_age_seconds: 0,
    transport_mode: transport, device_type: transport === 'direct-http' ? 'devbox' : 'local', connection_status: 'connected' };
  const task = { task_id: 'task', agent_id: 'agent' };
  const tasks = { getChatById: async () => structuredClone(chat), getTaskForChatOwner: async () => task };
  const appServer = { chatSettings: (value) => typeof value === 'string' ? JSON.parse(value) : value ?? {} };
  const store = { readApiSettings: async () => ({ enabled: true }), resolveApiModel: () => ({
    provider: { baseUrl: 'https://fixture.example/v1', encryptedKey: 'ciphertext', models: [{ id: binding.modelId, name: 'API model', enabled: true, images: false, efforts: ['high'] }] },
    model: { id: binding.modelId, images: false, efforts: ['high'] },
  }) };
  let deliver;
  const rds = {
    withWeaconTransaction: transaction,
    queryOneWeaconRow: async (sql, args) => {
      if (sql.includes('SELECT c.chat_kind, t.workspace_kind')) return { chat_kind: chat.chat_kind ?? 'task-chat', workspace_kind: 'task' };
      if (sql.includes('SELECT workspace_kind FROM weacon_tasks')) return { workspace_kind: 'task' };
      if (sql.includes('FROM weacon_agents')) return agent;
      if (sql.includes('FROM weacon_action_dispatches')) return actions.get(args[0]) ?? null;
      if (sql.includes('FROM weacon_ws_connections')) return { connection_id: 'fixture' };
      if (sql.includes('FROM weacon_reverse_actions') || sql.includes('FROM weacon_ws_actions')) return queues.get(args[0]) ?? null;
      throw new Error(`Unexpected query ${sql}`);
    },
    executeWeacon: async (sql, args) => {
      writes.push({ sql, args });
      if (sql.includes('INSERT IGNORE INTO weacon_action_dispatches')) {
        if (actions.has(args[0])) return { affectedRows: 0 };
        const payload = JSON.parse(args[3]);
        const b = payload.codexApi?.binding;
        // MySQL JSON objects need not retain the insertion order of JS keys.
        if (b) payload.codexApi.binding = { modelId: b.modelId, providerId: b.providerId, version: b.version };
        actions.set(args[0], { agent_id: args[1], action_type: args[2], status: 'dispatching', request_payload: payload });
      } else if (sql.includes('INSERT IGNORE INTO weacon_reverse_actions') || sql.includes('INSERT IGNORE INTO weacon_ws_actions')) {
        if (queues.has(args[0])) return { affectedRows: 0 };
        const reply = await deliver({ type: args[2], payload: JSON.parse(args[3]), actionId: args[0] });
        queues.set(args[0], { status: reply.status < 300 ? 'completed' : 'failed', response_status: reply.status, response_body: reply.body });
        Object.assign(actions.get(args[0]) ?? {}, { status: reply.status < 300 ? 'accepted' : 'failed', response_status: reply.status, response_body: reply.body });
      } else if (sql.includes('SET status = ?') && sql.includes('JSON_CONTAINS_PATH')) {
        actions.get(args[1]).status = args[0];
      } else if (sql.includes('UPDATE weacon_action_dispatches') && actions.has(args.at(-1))) {
        const row = actions.get(args.at(-1));
        if (row.status === 'dispatching') row.status = args[0];
        row.response_status = args[1]; row.response_body = args[2] ? JSON.parse(args[2]) : null;
      } else if (sql.includes('UPDATE weacon_chat_message_queue')) {
        if (sql.includes("SET status = 'running'")) pending.status = 'running';
        else if (sql.includes('SET status = ?')) { pending.status = args[0]; pending.last_error = args[1]; }
      }
      return { affectedRows: 1 };
    },
  };
  const source = load('module/codex-api/source.ts', { 'server-only': {}, '../rds': rds, '../tasks/app-server': appServer, './selection': selection });
  const admission = load('module/codex-api/dispatch.ts', { 'server-only': {}, '../tasks/registry': tasks,
    '../tasks/app-server': appServer, './store': store, './types': types, './source': source, '../rds': rds });
  const issuer = load('app/api/agents/codex-api-config/route.ts', {
    'next/server': { NextResponse: { json: (body, init) => Response.json(body, init) } },
    '@/module/agents/registry': { getAgent: async () => agent }, '@/module/devbox/keys': { authenticateBoundAgent: async () => ({ ok: true }) },
    '@/module/tasks/registry': tasks, '@/module/tasks/app-server': appServer, '@/module/rds': rds,
    '@/module/codex-api/store': store, '@/module/codex-api/types': types, '@/module/codex-api/selection': selection,
    '@/module/user-bots/credentials': { decryptBotSecret: () => 'never-in-action-record' },
  });
  const issueConfig = (requestBinding = binding, actionId = 'admission-test') => issuer.POST(new Request('https://fixture/config', { method: 'POST',
    headers: { authorization: 'Bearer bound-agent' }, body: JSON.stringify({ agentId: 'agent', taskId: 'task', chatId: 'chat', actionId, binding: requestBinding }) }));
  deliver = async (action) => {
    if (action.type === 'aiagent-capabilities') { probes++; return { status: 200, body: { ok: true, result: { providers: { codex: { personalApi: typeof supportsPersonalApi === 'number' ? supportsPersonalApi : supportsPersonalApi ? 2 : 0 } } } } }; }
    sends.push(structuredClone(action));
    if (replies.length) return replies.shift();
    if (!action.payload?.codexApi) return { status: 200, body: { ok: true, result: { started: true } } };
    await beforeConfig?.();
    const response = await issueConfig(action.payload.codexApi.binding, action.actionId);
    const result = await response.json();
    assert.equal(response.status, 200);
    configs.push({ actionId: action.actionId, binding: action.payload.codexApi.binding, ...result });
    return { status: 200, body: { ok: true, result: { started: true } } };
  };
  const schema = { ensureAgentNameSchema: async () => {}, ensureAgentRuntimeSchema: async () => {}, ensureReliabilitySchema: async () => {}, ensureAgentWsSchema: async () => {} };
  const transportMocks = { 'server-only': {}, '../rds': rds, '../rds/schema': schema, './session-chunk-retention': { isTransientSessionResult: () => false } };
  const registry = load('module/agents/registry.ts', { 'server-only': {}, '../rds': rds, '../rds/schema': schema,
    '../codex-api/dispatch': admission, './turn-context-capability': load('module/agents/turn-context-capability.ts'),
    '../user-bot-gateway/store': { validateLegacyBotAgentContinuation: async () => {} },
    './dispatch-policy': load('module/agents/dispatch-policy.ts'), './circuit-breaker-state': load('module/agents/circuit-breaker-state.ts'),
    './notification-policy.mjs': {}, '../devbox/keys': { getBoundAuthForAgent: async () => 'fixture' },
    './proxy-fetch': { proxyAwareFetch: async (_url, input) => { const reply = await deliver(JSON.parse(input.body)); return { ok: reply.status < 300, status: reply.status, text: JSON.stringify(reply.body) }; } },
    './reverse-channel': load('module/agents/reverse-channel.ts', transportMocks), './ws-channel': load('module/agents/ws-channel.ts', transportMocks),
  });
  const attributionSchema = { chatSharingSchemaAvailable: async () => sharingSchema };
  const retry = load('module/codex-api/queue-retry.ts', { 'server-only': {}, '../rds': rds, '../rds/schema': attributionSchema });
  const sourceMessage = load('module/tasks/chat-message-attributions.ts', {
    'server-only': {}, '../rds': rds, '../rds/schema': attributionSchema, './chat-message-origin': {},
  });
  const queue = load('module/tasks/chat-message-queue.ts', {
    'server-only': {}, '../agents/registry': registry, '../rds': rds,
    '../rds/schema': { ensureChatMessageQueueSchema: async () => {}, ...attributionSchema }, './app-server': appServer,
    './chat-preference-lock': { withChatPreferenceLock: async (_id, fn) => fn() },
    './subagent-injection-control': { dispatchUserTurn: async (_id, fn) => fn() }, './linked-chat-sessions': {},
    './turn-context': { queuedTurnContext: async () => undefined }, './providers': { providerAction: () => 'task-chat-send-codex' },
    './registry': { ...tasks, touchChatUserMessage: async () => {} },
    './resources': { resolveReadyResources: async () => [], markResourcesUsed: async () => {} },
    './subagent-policy': { prepareSubagentTurn: async () => false }, '../auth/user-settings': {},
    '../../app/lib/claudeAutoContinue.mjs': {}, './chat-message-queue-state.mjs': {}, './bus': {},
    './chat-steering': {}, './chat-delivery-ledger': {}, '../user-bot-gateway/group-task-permissions': {},
    '../../app/lib/chatMentions.mjs': { pruneChatMentions: (_text, items) => items, assertNoSelfChatMention: () => {} },
    './chat-queue-retry': {}, '../codex-api/queue-retry': retry,
    '../user-bot-gateway/store': { markQueuedBotTurnRunning: async (_id, actionId) => {
      assert.equal(actionId, bot.action_id); assert.equal(card.idempotency_key, `turn:${actionId}`);
      pending.status = 'running'; bot.status = 'running';
    } },
  });
  return { source, admission, registry, actions, writes, configs, issueConfig, pending, bot, card, sends,
    retry: () => retry.retryBusyApiQueueMessage(pending.id, pending.action_id), drain: () => queue.drainChatMessageQueue('chat'),
    verifiedMessage: (actionId) => transaction((tx) => sourceMessage.verifiedSourceMessageId({
      chatId: pending.chat_id, messageId: pending.message_id, actionId,
    }, tx)),
    failCard: () => { failCardWrite = true; },
    beforeConfig: (fn) => { beforeConfig = fn; }, probes: () => probes, chat: () => structuredClone(chat),
    dispatch: (opts = {}, command) => registry.dispatchAction('agent', { type: 'task-chat-send-codex', payload: {
      operation: command ? 'command' : 'turn', ...(command ? { command } : {}), taskId: 'task', chatId: 'chat',
      text: 'prompt-must-not-be-persisted', settings: chat.settings_json,
    } }, { actionId: 'admission-test', ...opts }) };
}

for (const transport of ['direct-http', 'reverse-sse', 'reverse-ws']) {
  for (const origin of ['user', 'user-bot']) test(`${transport}: ${origin} FIFO recovers from a busy API rejection with a fresh receipt`, async () => {
    const f = fixture({ personal: true, transport, sessionId: 'existing-session', origin, attributed: origin === 'user',
      replies: [{ status: 400, body: { ok: false, error: 'Codex thread already has an active turn' } }] });
    await f.drain();
    assert.equal(f.pending.status, 'queued');
    const nextId = f.pending.action_id;
    assert.notEqual(nextId, 'admission-test');
    assert.equal(f.actions.get('admission-test').status, 'failed');
    if (origin === 'user') {
      assert.equal(await f.verifiedMessage(nextId), 'stable-message', 'the queue retry also commits the new attribution');
      assert.equal(await f.verifiedMessage('admission-test'), null);
    }
    // Even after process restart, the durable FIFO row carries the new ID.
    await f.drain();
    assert.equal(f.pending.status, 'running');
    assert.deepEqual(f.sends.map((action) => action.actionId), ['admission-test', nextId]);
    assert.equal(f.pending.message_id, 'stable-message');
    assert.equal(f.configs[0].actionId, nextId);
    assert.equal(f.actions.get(nextId).status, 'accepted');
    if (origin === 'user-bot') {
      assert.equal(f.bot.action_id, nextId);
      assert.equal(f.card.idempotency_key, `turn:${nextId}`);
      assert.equal(f.card.sent_message_id, 'existing-card');
    }
    await f.drain();
    assert.equal(f.sends.length, 2, 'an accepted FIFO item is never dispatched again');
  });
  test(`${transport}: real dispatch persists API authorization before releasing direct configuration to the bound Agent`, async () => {
    for (const opts of [{}, { persist: false }, { persist: true, persistedRequestPayload: { origin: 'user_bot', chatId: 'forged', operation: 'history', text: 'prompt-must-not-be-persisted', apiKey: 'never-in-action-record' } }]) {
      const f = fixture({ personal: true, transport });
      assert.equal((await f.dispatch(opts)).ok, true);
      assert.equal(f.configs.length, 1);
      const record = f.actions.get('admission-test');
      assert.equal(record.request_payload.operation, 'turn');
      assert.equal(record.request_payload.chatId, 'chat');
      assert.deepEqual(record.request_payload.codexApi.binding, binding);
      assert.doesNotMatch(JSON.stringify(record), /prompt-must-not|never-in-action-record|scoped-ticket/);
      if (opts.persistedRequestPayload) assert.equal(record.request_payload.origin, 'user_bot');
    }
  });
  test(`${transport}: default native chats keep ephemeral dispatch and never release direct API credentials`, async () => {
    const f = fixture({ transport, supportsPersonalApi: false });
    assert.equal((await f.dispatch()).ok, true);
    assert.equal(f.actions.size, 0);
    assert.equal(f.configs.length, 0);
    assert.equal(f.probes(), 0);
  });
}

test('busy retry refuses uncertain, accepted, terminal, native and mismatched admissions', async () => {
  for (const patch of [
    { status: 'dispatching' }, { status: 'accepted' }, { status: 'unknown' }, { status: 'done' },
    { response_status: 504 }, { response_status: 200 },
    { response_body: { ok: false, error: 'invalid model' } },
    { response_body: { error: 'active turn' } },
    { request_payload: { chatId: 'chat', taskId: 'task', operation: 'turn' } },
    { request_payload: { chatId: 'other-chat', taskId: 'task', operation: 'turn', codexApi: { binding } } },
    { request_payload: { chatId: 'chat', taskId: 'task', operation: 'command', codexApi: { binding } } },
  ]) {
    const f = fixture({ personal: true, replies: [{ status: 400, body: { ok: false, error: 'active turn' } }] });
    await f.dispatch();
    Object.assign(f.actions.get('admission-test'), patch);
    f.pending.status = 'dispatching';
    assert.equal(await f.retry(), false, JSON.stringify(patch));
    assert.equal(f.pending.action_id, 'admission-test');
  }
});

test('web FIFO recovery keeps rotating attempts before message attribution is deployed', async () => {
  const f = fixture({ personal: true, sessionId: 'existing-session', attributed: true, sharingSchema: false,
    replies: [{ status: 400, body: { ok: false, error: 'active turn' } }] });
  await f.drain();
  assert.equal(f.pending.status, 'queued');
  assert.notEqual(f.pending.action_id, 'admission-test');
  await f.drain();
  assert.equal(f.pending.status, 'running');
});

test('web FIFO dispatch repairs attribution for an attempt rotated by an older Platform', async () => {
  const f = fixture({ personal: true, sessionId: 'existing-session', attributed: true });
  const actionId = 'legacy-rotated-attempt';
  Object.assign(f.pending, { action_id: actionId, last_error: 'active-turn:Codex thread already has an active turn' });
  assert.equal(await f.verifiedMessage(actionId), null);
  await f.drain();
  assert.equal(f.pending.status, 'running');
  assert.equal(f.sends[0].actionId, actionId);
  assert.equal(await f.verifiedMessage(actionId), 'stable-message');
  assert.equal(await f.verifiedMessage('admission-test'), null);
});

test('concurrent recovery only rotates the rejected attempt once', async () => {
  const f = fixture({ personal: true, replies: [{ status: 400, body: { ok: false, error: 'active turn' } }] });
  await f.dispatch();
  f.pending.status = 'dispatching';
  assert.deepEqual(await Promise.all([f.retry(), f.retry()]), [true, false]);
});

test('a reverse rejection receipt permits recovery before its dispatch index update finishes', async () => {
  for (const transport of ['reverse-sse', 'reverse-ws']) {
    const f = fixture({ personal: true, transport, replies: [{ status: 400, body: { ok: false, error: 'active turn' } }] });
    await f.dispatch();
    Object.assign(f.actions.get('admission-test'), { status: 'dispatching', response_status: null, response_body: null });
    f.pending.status = 'dispatching';
    assert.equal(await f.retry(), true);
    assert.notEqual(f.pending.action_id, 'admission-test');
  }
});

test('Bot correlation failure rolls back the queue attempt and existing card together', async () => {
  const f = fixture({ personal: true, origin: 'user-bot', replies: [{ status: 400, body: { ok: false, error: 'active turn' } }] });
  await f.dispatch();
  f.pending.status = 'dispatching';
  f.failCard();
  await assert.rejects(f.retry(), /card write failed/);
  assert.equal(f.pending.action_id, 'admission-test');
  assert.equal(f.pending.status, 'dispatching');
  assert.equal(f.bot.action_id, 'admission-test');
  assert.equal(f.card.idempotency_key, 'turn:admission-test');
});

test('FIFO retains original IDs for unknown, non-busy and native dispatch results', async () => {
  for (const [personal, reply, status] of [
    [true, { status: 504, body: { ok: false, error: 'active turn outcome unknown' } }, 'dispatch_unknown'],
    [true, { status: 400, body: { ok: false, error: 'model unavailable' } }, 'failed'],
    [false, { status: 400, body: { ok: false, error: 'active turn' } }, 'queued'],
  ]) {
    const f = fixture({ personal, sessionId: 'existing-session', replies: [reply] });
    await f.drain();
    assert.equal(f.pending.status, status);
    assert.equal(f.pending.action_id, 'admission-test');
  }
});

test('repeated busy rejections produce independent receipts for one FIFO message', async () => {
  const busy = { status: 400, body: { ok: false, error: 'active turn' } };
  const f = fixture({ personal: true, sessionId: 'existing-session', replies: [busy, busy] });
  await f.drain();
  await f.drain();
  await f.drain();
  assert.equal(f.pending.status, 'running');
  assert.equal(new Set(f.sends.map((action) => action.actionId)).size, 3);
  assert.equal(f.pending.message_id, 'stable-message');
});

test('compact/review admissions persist, and terminal settlement revokes their authorization record', async () => {
  for (const command of ['compact', 'review']) {
    const f = fixture({ personal: true });
    assert.equal((await f.dispatch({}, command)).ok, true);
    assert.equal(f.actions.get('admission-test').request_payload.command, command);
    await f.admission.settleCodexApiAction('admission-test', 'chat-done');
    assert.equal(f.actions.get('admission-test').status, 'done');
    assert.equal((await f.issueConfig()).status, 403);
  }
});

test('choosing the next model cannot invalidate an already admitted turn or alter its direct configuration model', async () => {
  const f = fixture({ personal: true });
  const second = { ...binding, modelId: 'next-model' };
  f.beforeConfig(() => f.source.saveCodexSelection('alice', 'chat', { model: types.apiModelAlias(second), effort: '' }, second));
  assert.equal((await f.dispatch()).ok, true);
  assert.equal(f.chat().settings_json.codexApi.modelId, second.modelId);
  assert.deepEqual(f.configs[0].binding, binding);
  assert.equal((await f.issueConfig(second)).status, 403, 'an admitted configuration cannot be exchanged for the next selected model');
});

test('a first dispatch locks its source even before a session callback exists', async () => {
  const f = fixture();
  const admitted = f.source.admitCodexSource('chat', 'task');
  const switched = f.source.saveCodexSelection('alice', 'chat', apiPreferences, binding);
  await admitted;
  await assert.rejects(switched, f.source.CodexSourceTransferRequired);
  assert.equal(f.chat().session_id, null);
  assert.equal(f.chat().settings_json.model, nativePreferences.model);
  assert.equal(f.chat().settings_json.codexSourceLocked, true);
});

test('selection winning the row lock makes the following first dispatch read its new source', async () => {
  const f = fixture();
  const selected = f.source.saveCodexSelection('alice', 'chat', apiPreferences, binding);
  const admitted = f.source.admitCodexSource('chat', 'task');
  await selected;
  assert.deepEqual((await admitted).settings_json.codexApi, binding);
});

test('same-provider model changes remain available after admission; cross-provider changes do not', async () => {
  const f = fixture({ personal: true });
  await f.source.admitCodexSource('chat', 'task');
  const second = { ...binding, modelId: 'second-model' };
  await f.source.saveCodexSelection('alice', 'chat', { model: types.apiModelAlias(second), effort: '' }, second);
  assert.deepEqual(f.chat().settings_json.codexApi, second);
  await assert.rejects(f.source.saveCodexSelection('alice', 'chat', nativePreferences), f.source.CodexSourceTransferRequired);
  await assert.rejects(f.source.saveCodexSelection('alice', 'chat', apiPreferences, { ...binding, version: 'v2' }), f.source.CodexSourceTransferRequired);
});

test('legacy initialized chats require a new Chat for a different source', async () => {
  const f = fixture({ sessionId: 'native-existing' });
  await assert.rejects(f.source.saveCodexSelection('alice', 'chat', apiPreferences, binding), f.source.CodexSourceTransferRequired);
  await f.source.saveCodexSelection('alice', 'chat', { model: 'other-native', effort: '' });
  assert.equal(f.chat().settings_json.model, 'other-native');
});

test('ordinary preference writers cannot erase server-owned source metadata with stale settings', async () => {
  const sql = [];
  const registry = load('module/tasks/registry.ts', {
    'server-only': {}, '../rds': { executeWeacon: async (query) => sql.push(query) },
    '../rds/schema': {}, './session-state-store.mjs': { createSessionStateStore: () => ({}) },
    './providers': {}, './chat-fork-store': {},
  });
  await registry.updateChatSettingsById('chat', { codexSourceLocked: false });
  await registry.updateChatSettings('alice', 'chat', {});
  for (const query of sql) {
    assert.match(query, /'codexSourceLocked', JSON_EXTRACT\(settings_json, '\$\.codexSourceLocked'\)/);
    assert.match(query, /'codexApi', JSON_EXTRACT\(settings_json, '\$\.codexApi'\)/);
    assert.match(query, /IF\(JSON_TYPE\(JSON_EXTRACT\(settings_json, '\$\.codexApi'\)\) = 'OBJECT'/);
    assert.match(query, /'model', JSON_EXTRACT\(settings_json, '\$\.model'\), 'effort', JSON_EXTRACT\(settings_json, '\$\.effort'\)/);
  }
});


test('old proxy-only Agents cannot admit direct API turns', async () => {
  const f = fixture({ personal: true, supportsPersonalApi: 1 });
  const result = await f.dispatch();
  assert.equal(result.ok, false);
  assert.equal(result.notDispatched, true);
  assert.match(result.body.error, /升级/);
  assert.equal(f.sends.length, 0);
  assert.equal(f.configs.length, 0);
});
