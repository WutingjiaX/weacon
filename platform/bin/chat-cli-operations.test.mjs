import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import test from 'node:test';
import ts from 'typescript';

let DatabaseSync;
try { ({ DatabaseSync } = await import('node:sqlite')); } catch { /* Node 18 has no built-in SQL engine. */ }

function load(file, modules = {}) {
  const source = fs.readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
  const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  const exports = {};
  new Function('exports', 'require', compiled)(exports, (name) => {
    if (name.endsWith('/local-chats/policy.mjs')) return load('module/local-chats/policy.mjs');
    if (name.endsWith('/local-chats/access')) return load('module/local-chats/access.ts', {
      'server-only': {}, 'next/server': { NextResponse: { json: (body, init) => Response.json(body, init) } },
      '../rds': modules['../rds'] ?? {}, './policy.mjs': load('module/local-chats/policy.mjs'),
    });
    if (name === 'node:crypto') return crypto;
    return modules[name] ?? {};
  });
  return exports;
}

function requestStore(options = {}) {
  const rows = new Map();
  const attributions = new Map();
  const deliveries = new Map();
  let transactionTail = Promise.resolve();
  const transact = async (work) => {
    const previous = transactionTail;
    let release;
    transactionTail = new Promise((resolve) => { release = resolve; });
    await previous;
    const savedRows = options.rollbackRequestsOnError ? structuredClone(rows) : null;
    try { return await work(transaction); }
    catch (error) {
      if (savedRows) {
        rows.clear();
        for (const [key, value] of savedRows) rows.set(key, value);
      }
      throw error;
    }
    finally { release(); }
  };
  const transaction = {
    async execute(sql, args) {
      if (sql.includes('UPDATE weacon_chat_message_attributions')) {
        const [actionId, chatId, messageId, actorSsoId] = args;
        const item = attributions.get(messageId);
        if (!item || item.chatId !== chatId || item.actorSsoId !== actorSsoId) return { affectedRows: 0 };
        item.actionId = actionId;
        return { affectedRows: 1 };
      }
      if (sql.includes('INSERT IGNORE') || sql.includes('ON DUPLICATE KEY UPDATE request_key = request_key')) {
        const [request_key, actor_sso_id, request_id, agent_id, chat_id, operation, input_hash, action_id, message_id] =
          sql.includes("'create'") ? [...args.slice(0, 5), 'create', args[5], null, null] : args;
        if (rows.has(request_key)) return { affectedRows: 0 };
        const result_json = operation === 'create' ? null : args[9];
        const orchestrator_team_id = sql.includes('orchestrator_team_id') ? args[operation === 'create' ? 6 : 10] : null;
        rows.set(request_key, { request_key, actor_sso_id, request_id, agent_id, chat_id, operation, input_hash,
          action_id, message_id, status: 'pending', http_status: null, result_json, orchestrator_team_id });
        return { affectedRows: 1 };
      }
      if (sql.includes("JSON_UNQUOTE(JSON_EXTRACT(result_json, '$.approvedSend')) = 'reserved'")) {
        const [value, key] = args;
        const row = rows.get(key);
        if (!row || row.status !== 'pending' || row.http_status !== null || JSON.parse(row.result_json)?.approvedSend !== 'reserved') {
          return { affectedRows: 0 };
        }
        row.result_json = value;
        return { affectedRows: 1 };
      }
      const [status, http_status, result_json, action_id, message_id, key] = args;
      Object.assign(rows.get(key), { status, http_status, result_json, action_id, message_id });
      return { affectedRows: 1 };
    },
    async queryOne(sql, args) {
      if (sql.includes('FROM weacon_chat_message_attributions')) {
        const item = attributions.get(args[1]);
        return item && item.chatId === args[0] && item.actorSsoId === args[2] ? { actor_sso_id: item.actorSsoId } : null;
      }
      return rows.has(args[0]) ? { ...rows.get(args[0]) } : null;
    },
  };
  const module = load('module/tasks/chat-operation-requests.ts', {
    '../rds/schema': { ensureChatSharingSchema: async () => {}, chatSharingSchemaAvailable: async () => options.schemaReady !== false },
    '../rds': { withWeaconTransaction: transact, queryOneWeaconRow: transaction.queryOne,
      executeWeacon: (sql, args) => transact((tx) => tx.execute(sql, args)),
      queryWeaconRows: async (sql, args) => [...rows.values()].filter((row) => {
        if (row.chat_id !== args[0]) return false;
        const attribution = attributions.get(row.message_id);
        if (!attribution || attribution.chatId !== row.chat_id || attribution.actorSsoId !== row.actor_sso_id) return false;
        if (sql.includes("request.operation = 'steer'")) {
          const delivery = deliveries.get(row.message_id);
          return row.operation === 'steer' && row.message_id === args[1] && delivery?.runId === args[2] && delivery.actionId === attribution.actionId;
        }
        return ['send', 'queue-add'].includes(row.operation) && attribution.actionId === args[1];
      }) },
    './registry': options.registry ?? {},
    './providers': load('module/tasks/providers.ts'),
  });
  return { rows, module, attributions, deliveries, transact };
}

function fixture({ queryPendingQueue } = {}) {
  const store = requestStore({ registry: {
    getChatById: async (id) => chats.get(id) ?? null,
    getTaskForChatOwner: async (_owner, id) => tasks.get(id) ?? null,
  } });
  const identityModule = load('module/tasks/chat-request-identity.ts');
  const chats = new Map([
    ['source', { chat_id: 'source', task_id: 'task-source', provider: 'codex', owner_sso_id: 'owner', session_id: 'session-source' }],
    ['target', { chat_id: 'target', task_id: 'task-target', provider: 'codex', owner_sso_id: 'owner', session_id: 'session-target', allow_shared_continue: false }],
  ]);
  const tasks = new Map([
    ['task-source', { task_id: 'task-source', owner_sso_id: 'owner', agent_id: 'source-agent', status: 'ready' }],
    ['task-target', { task_id: 'task-target', owner_sso_id: 'owner', agent_id: 'target-agent', status: 'ready' }],
  ]);
  const calls = [];
  const queueRows = new Map();
  let canUseTargetDevbox = true;
  let active = false, backlog = false;
  let sendResponse = { status: 200, body: { ok: true, actionId: 'native-action', title: 'prompt that must not be saved', body: { secret: 'native prompt' } } };
  let onSend = async () => {};
  async function handler(operation, req) {
    const identity = identityModule.chatRequestIdentity(req, () => { throw new Error('must not read browser cookies'); });
    const body = req.method === 'GET' || req.method === 'DELETE' ? null : await req.json();
    calls.push({ operation, body, identity, source: identityModule.chatRequestSource(req), origin: identityModule.chatRequestOrigin(req),
      canAuthorizeOwnerTurn: identityModule.chatRequestCanAuthorizeOwnerTurn(req), url: req.url });
    if (operation === 'send') {
      store.attributions.set(body.requestId, { actorSsoId: identity.ssoId, chatId: 'target', actionId: body.requestId });
      await onSend(); return Response.json(sendResponse.body, { status: sendResponse.status });
    }
    if (operation === 'enqueue') {
      assert.equal(store.module.chatOperationResultBody([...store.rows.values()].find((row) => row.request_id === body.id)).queueDeliveryTracking, 1,
        'tracking must be durable before enqueue can wake the dispatcher');
      store.attributions.set(body.id, { actorSsoId: identity.ssoId, chatId: 'target', actionId: 'queue-action' });
      return Response.json({ ok: true, messageId: body.id }, { status: 202 });
    }
    if (operation === 'inspect') return Response.json({ ok: true, turnActive: active, phase: active ? 'responding' : 'idle', steering: { canSteer: active, runId: 'run-1' } });
    if (operation === 'command') return Response.json({ ok: true, actionId: 'stop-action', command: 'stop', result: { interrupted: true } });
    if (operation === 'cancel') return Response.json({ ok: true });
    return Response.json({ ok: true, items: [] });
  }
  const service = load('module/tasks/chat-cli-operations.ts', {
    './chat-session-target': { resolveChatSessionTarget: async () => 'target' },
    './providers': { isChatProvider: (value) => ['claude-code', 'codex', 'traex', 'pi'].includes(value) },
    './registry': {
      getChatById: async (id) => chats.get(id) ?? null,
      getChat: async (ssoId, id) => {
        const chat = chats.get(id);
        return chat?.owner_sso_id === ssoId ? chat : null;
      },
      getChatForOperator: async (ssoId, id) => {
        const chat = chats.get(id);
        if (!chat) return null;
        const viewerAccess = chat.viewer_access ?? (chat.owner_sso_id === ssoId ? 'owner' : chat.allow_shared_continue ? 'shared' : null);
        return viewerAccess ? { ...chat, viewer_access: viewerAccess } : null;
      },
      getTaskForChatOwner: async (owner, id) => tasks.has(id) && [...chats.values()].some((chat) => chat.task_id === id && chat.owner_sso_id === owner) ? tasks.get(id) : null,
    },
    '../agents/access': { requireDevboxUse: async (id) => {
      if (id === 'target-agent' && !canUseTargetDevbox) throw Object.assign(new Error('DevBox access denied'), { status: 403 });
    } },
    '../agents/registry': { getAgent: async () => ({ active_chats: active ? ['target'] : [] }) },
    '../rds/schema': { ensureChatMessageQueueSchema: async () => {}, ensureChatMessageOriginsSchema: async () => {}, ensureChatSharingSchema: async () => {} },
    '../rds': { queryOneWeaconRow: async (sql, args) => {
      assert.ok(!sql.includes("source IN ('web', 'cli')"), 'Chat authorization must not query the source turn actor');
      if (sql.includes('SELECT 1') && queryPendingQueue) return queryPendingQueue(sql, args);
      if (sql.includes('FROM weacon_chat_message_deliveries')) return [...store.deliveries.values()].find((delivery) => {
        const actor = store.attributions.get(delivery.message_id);
        return delivery.owner_sso_id === args[0] && delivery.chat_id === args[1] && delivery.source_queue_id === args[2]
          && delivery.status === 'accepted' && delivery.run_id && actor?.actorSsoId === args[3] && actor.actionId === delivery.attempt_id;
      }) ?? null;
      return sql.includes('SELECT 1') ? backlog ? { present: 1 } : null : queueRows.get(args[1]) ?? null;
    } },
    './chat-request-identity': identityModule,
    './app-server': { chatSettings: (value) => value ?? {} },
    './chat-steering': { queryChatSteering: async (_owner, _chat, messageId) => ({ ok: true, delivery: 'accepted', status: 200, messageId }) },
    './chat-operation-requests': store.module,
    '../team-digital-employees/orchestrator-access': {
      validateOrchestratorChatGrant: async (grant, id) => {
        const chat = chats.get(id);
        return { chat, task: tasks.get(chat.task_id), grant };
      },
    },
    '../../app/api/tasks/chat/send/route': { POST: (req) => handler('send', req) },
    '../../app/api/tasks/chat/[chatId]/queue/route': { GET: (req) => handler('list', req), POST: (req) => handler('enqueue', req), DELETE: (req) => handler('cancel', req) },
    '../../app/api/tasks/chat/[chatId]/command/route': { POST: (req) => handler('command', req) },
    '../../app/api/tasks/chat/[chatId]/interaction/route': { GET: (req) => handler('inspect', req) },
  });
  const identity = { ssoId: 'owner', username: 'owner', email: 'owner@example.com' };
  const input = (operation = 'send', overrides = {}) => service.validateChatCliInput({ agentId: 'source-agent', chatId: 'target', operation,
    ...(['send', 'queue-add', 'steer'].includes(operation) ? { text: 'private prompt' } : {}),
    ...(!['queue-list', 'inspect'].includes(operation) ? { requestId: crypto.randomUUID() } : {}), ...overrides });
  return { ...store, service, chats, tasks, identity, calls, input, queueRows, revokeTargetDevbox: () => { canUseTargetDevbox = false; },
    active(value) { active = value; }, backlog(value) { backlog = value; },
    sendReply(body, status = 200) { sendResponse = { body, status }; }, onSend(fn) { onSend = fn; } };
}

test('Platform validates the independent CLI contract and rejects caller identity/context injection', () => {
  const f = fixture();
  const agent = load('../weacon-agent/src/chat-operations.ts');
  for (const operation of ['send', 'queue-add', 'steer', 'queue-cancel', 'stop', 'queue-list', 'inspect', 'receipt']) {
    const input = f.input(operation, operation === 'queue-cancel' ? { messageId: 'message-1' } : {});
    const { agentId, chatId, ...rest } = input;
    assert.equal(agent.validateChatOperationInput({ ...rest, chat: chatId }).operation, operation);
  }
  for (const extra of [{ actor: 'someone' }, { actorSsoId: 'someone' }, { sourceContext: null }, { sourceContext: { taskId: 'task-source', provider: 'codex', chatId: 'source', actorSsoId: 'someone' } }]) {
    assert.throws(() => f.service.validateChatCliInput({ ...f.input(), ...extra }));
  }
});

test('native session targets retain canonical receipt idempotency and local read-only fences', async () => {
  const f = fixture();
  const canonical = f.input('send');
  const { chatId, ...fields } = canonical;
  const native = f.service.validateChatCliInput({ ...fields, sessionId: 'native-on-remote-devbox' });
  const first = await f.service.executeChatCliOperation(native, f.identity);
  const duplicate = await f.service.executeChatCliOperation(canonical, f.identity);
  assert.equal(first.body.chatId, chatId);
  for (const field of ['chatId', 'requestId', 'status', 'actionId']) assert.equal(duplicate.body[field], first.body[field]);
  assert.equal(f.calls.filter(call => call.operation === 'send').length, 1);
  f.chats.get('target').chat_kind = 'local-chat';
  const before = f.calls.length;
  await assert.rejects(f.service.executeChatCliOperation({ ...native, requestId: crypto.randomUUID() }, f.identity), /本地|终端|LOCAL_CHAT/);
  assert.equal(f.calls.length, before);
});

test('CLI send ignores completed model failures when recovering a missing Claude session',
  { skip: !DatabaseSync && 'built-in SQLite requires Node 22+' }, async (t) => {
    const db = new DatabaseSync(':memory:');
    t.after(() => db.close());
    db.exec(`CREATE TABLE weacon_chat_message_queue (chat_id TEXT, status TEXT, completed_at TEXT);
      INSERT INTO weacon_chat_message_queue VALUES ('target', 'failed', '2026-11-02');`);
    const f = fixture({ queryPendingQueue: (sql, args) => db.prepare(sql).get(...args) });
    f.chats.get('target').provider = 'claude-code';
    f.chats.get('target').session_id = null;
    const sent = await f.service.executeChatCliOperation(f.input('send'), f.identity);
    assert.equal(sent.statusCode, 200);
    assert.equal(sent.body.status, 'accepted');
    assert.deepEqual(f.calls.map((call) => call.operation), ['send']);
    db.exec("INSERT INTO weacon_chat_message_queue VALUES ('target', 'failed', NULL)");
    const blocked = await f.service.executeChatCliOperation(f.input('send'), f.identity);
    assert.equal(blocked.statusCode, 409, 'an unsent failure still blocks direct dispatch');
    assert.equal(f.calls.length, 1);
  });

test('Task scopes validate the source workspace, Agent and provider independently of the source owner', async () => {
  const f = fixture();
  const sourceContext = { taskId: 'task-source', chatId: 'source', provider: 'codex' };
  await f.service.authorizeChatCliTarget(f.input('inspect', { sourceContext }), f.identity);
  await f.service.authorizeChatCliTarget(f.input('inspect', { chatId: 'source', sourceContext }), f.identity);
  for (const source of [{ ...sourceContext, provider: 'pi' }, { ...sourceContext, taskId: 'task-target' }, { ...sourceContext, chatId: 'target' }]) {
    await assert.rejects(f.service.authorizeChatCliTarget(f.input('inspect', { sourceContext: source }), f.identity), { status: 403 });
  }
  const task = f.tasks.get('task-source');
  for (const invalid of [{ agent_id: 'wrong-agent' }, { archived_at: '2026-10-30' }, { status: 'deleting' }]) {
    f.tasks.set(task.task_id, { ...task, ...invalid });
    await assert.rejects(f.service.authorizeChatCliTarget(f.input('inspect', { sourceContext }), f.identity), { status: 403 });
  }
  f.tasks.set(task.task_id, task);
  await f.service.authorizeChatCliTarget(f.input('inspect'), f.identity);
  f.chats.get('source').owner_sso_id = 'another-user';
  f.tasks.get('task-source').owner_sso_id = 'shared-task-creator';
  const response = await f.service.executeChatCliOperation(f.input('send', { sourceContext }), f.identity);
  assert.equal(response.body.status, 'accepted');
  assert.deepEqual(f.calls.at(-1).identity, f.identity);
});

test('the bound machine owner can control its own private Chat on another DevBox without a source turn', async () => {
  const f = fixture();
  const sourceContext = { taskId: 'task-source', chatId: 'source', provider: 'codex' };
  f.chats.get('target').session_id = null;

  const send = f.input('send', { sourceContext });
  assert.equal((await f.service.executeChatCliOperation(send, f.identity)).body.status, 'accepted');
  assert.deepEqual(f.calls.at(-1).origin, { taskId: 'task-source', chatId: 'source' });
  assert.equal(f.calls.at(-1).canAuthorizeOwnerTurn, true);
  const receipt = f.input('receipt', { sourceContext, requestId: send.requestId });
  assert.equal((await f.service.executeChatCliOperation(receipt, f.identity)).body.status, 'accepted');

  f.chats.get('target').session_id = 'session-target';
  for (const operation of ['queue-add', 'steer', 'stop', 'queue-list', 'inspect', 'queue-cancel']) {
    const fields = operation === 'queue-cancel' ? { messageId: 'queued-message' } : {};
    const response = await f.service.executeChatCliOperation(f.input(operation, { sourceContext, ...fields }), f.identity);
    assert.equal(response.body.ok, true, operation);
    assert.equal(f.calls.at(-1).canAuthorizeOwnerTurn, operation === 'queue-add', operation);
  }
  f.active(true);
  assert.equal((await f.service.executeChatCliOperation(f.input('send', { sourceContext }), f.identity)).body.status, 'queued');
  assert.equal(f.calls.at(-1).canAuthorizeOwnerTurn, true);
});

test('a shared Chat or DevBox owner role does not grant CLI access to another account’s Chat', async () => {
  const f = fixture();
  const chat = f.chats.get('target');
  chat.owner_sso_id = 'other-user';
  chat.allow_shared_continue = true;
  const sourceContext = { taskId: 'task-source', chatId: 'source', provider: 'codex' };
  for (const viewerAccess of ['owner', 'collaborator', 'shared']) {
    chat.viewer_access = viewerAccess;
    await assert.rejects(f.service.executeChatCliOperation(f.input('send', { sourceContext }), f.identity), { status: 404 });
    await assert.rejects(f.service.executeChatCliOperation(f.input('inspect'), f.identity), { status: 404 });
  }
  assert.equal(f.calls.length, 0);
  assert.equal(f.rows.size, 0);
});

test('same-Task work order replies retain the validated source independently of the target sharing setting', async () => {
  const f = fixture();
  const target = f.chats.get('target');
  f.chats.get('source').provider = 'claude-code';
  target.task_id = 'task-source';
  target.provider = 'claude-code';
  const sourceContext = { taskId: 'task-source', chatId: 'source', provider: 'claude-code' };
  for (const allowSharedContinue of [false, true]) {
    target.allow_shared_continue = allowSharedContinue;
    const response = await f.service.executeChatCliOperation(f.input('send', { sourceContext }), f.identity);
    const call = f.calls.at(-1);
    assert.equal(response.body.status, 'accepted');
    assert.deepEqual(call.origin, { taskId: 'task-source', chatId: 'source' });
    assert.deepEqual(call.identity, f.identity);
    assert.equal(call.source, 'cli');
    assert.equal(call.body.sourceContext, undefined);
    assert.equal(call.body.origin, undefined);
  }
});

test('legacy source turn fields remain accepted and do not grant or restrict CLI authority', async () => {
  const f = fixture();
  const sourceContext = { taskId: 'task-source', chatId: 'source', provider: 'codex' };
  const sourceTurn = { ...sourceContext, messageId: 'source-message', actionId: 'source-action' };
  const response = await f.service.executeChatCliOperation(f.input('send', { sourceContext, sourceTurn }), f.identity);
  assert.equal(response.body.status, 'accepted');
  assert.equal(f.calls.at(-1).body.sourceTurn, undefined);
  assert.throws(() => f.input('send', { sourceContext, sourceTurn: { ...sourceTurn, chatId: 'target' } }), { status: 403 });
  assert.throws(() => f.input('send', { sourceTurn }), { status: 403 });
});

test('owning the target Chat does not grant access to its DevBox', async () => {
  const f = fixture();
  const sourceContext = { taskId: 'task-source', chatId: 'source', provider: 'codex' };
  f.revokeTargetDevbox();
  for (const operation of ['queue-add', 'inspect', 'stop']) {
    await assert.rejects(f.service.executeChatCliOperation(f.input(operation, { sourceContext }), f.identity), { status: 403 });
  }
  assert.equal(f.calls.length, 0);
});

test('send/steer/stop/queue routes run with in-process CLI identity and preserve the current execution permissions', async () => {
  const f = fixture();
  f.chats.get('target').settings_json = { subagentFullAccess: false };
  const normal = f.input();
  const result = await f.service.executeChatCliOperation(normal, f.identity);
  assert.equal(result.body.ok, true);
  assert.equal(f.calls.at(-1).operation, 'send');
  assert.equal(f.calls.at(-1).body.fullAccess, false);
  assert.equal(f.calls.at(-1).source, 'cli');
  assert.deepEqual(f.calls.at(-1).identity, f.identity);
  assert.equal(JSON.stringify(result).includes('private prompt'), false);
  assert.equal(JSON.stringify([...f.rows.values()]).includes('private prompt'), false);
  assert.equal(JSON.stringify([...f.rows.values()]).includes('prompt that must not be saved'), false);
  assert.equal(result.body.body, undefined);
  f.active(true);
  const queued = await f.service.executeChatCliOperation(f.input(), f.identity);
  assert.equal(queued.body.status, 'queued');
  assert.equal(f.calls.at(-1).operation, 'enqueue');
  assert.equal(f.calls.at(-1).body.fullAccess, false);
  f.active(false); f.backlog(true);
  await f.service.executeChatCliOperation(f.input(), f.identity);
  assert.equal(f.calls.at(-1).operation, 'enqueue', 'idle send cannot overtake a pending FIFO item');
  await f.service.executeChatCliOperation(f.input('queue-cancel', { messageId: 'queued-1' }), f.identity);
  assert.match(f.calls.at(-1).url, /id=queued-1/);
  await f.service.executeChatCliOperation(f.input('stop'), f.identity);
  assert.deepEqual(f.calls.at(-1).body, { command: 'stop' });
  f.sendReply({ ok: false, delivery: 'pending', messageId: 'logical-id', status: 202 }, 202);
  const steer = await f.service.executeChatCliOperation(f.input('steer'), f.identity);
  assert.equal(steer.statusCode, 202);
  assert.equal(steer.body.delivery, 'pending');
  assert.equal(f.calls.at(-1).body.steer, true);
});

test('uninitialized queue rejects before enqueue; immutable request IDs prevent duplicate and conflicting mutations', async () => {
  const f = fixture();
  f.chats.get('target').session_id = null;
  const first = await f.service.executeChatCliOperation(f.input('queue-add'), f.identity);
  assert.equal(first.statusCode, 409);
  assert.equal(f.calls.length, 0);
  f.chats.get('target').session_id = 'native';
  const input = f.input('stop');
  const result = await f.service.executeChatCliOperation(input, f.identity);
  const calls = f.calls.length;
  assert.equal((await f.service.executeChatCliOperation(input, f.identity)).body.status, 'accepted');
  assert.equal(f.calls.length, calls, 'retrying a previous Stop never stops a newer turn');
  await assert.rejects(f.service.executeChatCliOperation({ ...input, operation: 'send', text: 'different' }, f.identity), { status: 409 });
  assert.equal(f.calls.length, calls);
  assert.equal(result.body.ok, true);
});

test('dispatch HTTP failures remain unknown unless a local preflight proves they were not sent', async () => {
  const f = fixture();
  f.sendReply({ ok: false, actionId: 'uncertain-action', status: 403, body: { ok: false, type: 'task-chat-send-codex', error: 'remote denied' } });
  const uncertain = await f.service.executeChatCliOperation(f.input(), f.identity);
  assert.equal(uncertain.statusCode, 202);
  assert.equal(uncertain.body.status, 'unknown');
  f.sendReply({ ok: false, actionId: 'not-sent', status: 403, notDispatched: true, body: { error: 'preflight denied' } });
  const rejected = await f.service.executeChatCliOperation(f.input(), f.identity);
  assert.equal(rejected.statusCode, 403);
  assert.equal(rejected.body.status, 'rejected');
});

test('concurrent retries and crashed/pending reservations return unknown without dispatch; callbacks outrank late errors', async () => {
  const f = fixture();
  let entered, release;
  const entry = new Promise((resolve) => { entered = resolve; });
  const hold = new Promise((resolve) => { release = resolve; });
  f.onSend(async () => { entered(); await hold; });
  const input = f.input();
  const first = f.service.executeChatCliOperation(input, f.identity);
  await entry;
  const duplicate = await f.service.executeChatCliOperation(input, f.identity);
  assert.equal(duplicate.statusCode, 202);
  assert.equal(duplicate.body.status, 'unknown');
  assert.equal(f.calls.filter((row) => row.operation === 'send').length, 1);
  const stored = [...f.rows.values()][0];
  assert.equal(stored.action_id, input.requestId, 'callback can locate the request before HTTP finishes');
  stored.status = 'accepted'; // Simulate the reliable callback winning the race.
  f.sendReply({ ok: false, error: 'late timeout' }, 504);
  release();
  const settled = await first;
  assert.equal(settled.body.ok, true);
  assert.equal(stored.status, 'accepted');
});

test('receipt queries queue/native delivery without resending; a missing receipt never implies safe retry', async () => {
  const f = fixture();
  const input = f.input('queue-add');
  await f.service.executeChatCliOperation(input, f.identity);
  f.queueRows.set(input.requestId, { status: 'running', action_id: 'queue-action', last_error: null });
  const calls = f.calls.length;
  const receipt = await f.service.executeChatCliOperation(f.input('receipt', { requestId: input.requestId }), f.identity);
  assert.equal(receipt.body.status, 'accepted');
  assert.equal(receipt.body.actionId, 'queue-action');
  assert.equal(f.calls.length, calls);
  await assert.rejects(f.service.executeChatCliOperation(f.input('receipt'), f.identity), { status: 404 });
  f.sendReply({ ok: false, delivery: 'unknown', status: 202 }, 202);
  const steer = f.input('steer');
  await f.service.executeChatCliOperation(steer, f.identity);
  const accepted = await f.service.executeChatCliOperation(f.input('receipt', { requestId: steer.requestId }), f.identity);
  assert.equal(accepted.body.status, 'accepted');
});

test('approved sends resume an unstarted reservation and never repeat a claimed send', async () => {
  for (const active of [false, true]) {
    const f = fixture();
    f.active(active);
    const source = { kind: 'host', teamId: 1, agentId: 'source-agent', actorSsoId: f.identity.ssoId };
    const grant = { source };
    const input = f.input();
    const write = () => f.service.executeChatCliOperation(input, f.identity, source, grant);
    const { row } = await f.module.reserveChatOperationRequest({
      actorSsoId: f.identity.ssoId, requestId: input.requestId, agentId: input.agentId, chatId: input.chatId,
      operation: 'send', orchestratorTeamId: source.teamId, approvedOrchestratorSend: true,
      inputHash: f.module.chatOperationInputHash(input, source.teamId),
    });
    assert.equal(f.module.isUnstartedApprovedSend(row), true);
    await Promise.all([write(), write()]);
    assert.equal(f.calls.filter((call) => call.operation === (active ? 'enqueue' : 'send')).length, 1);
    assert.equal(f.calls[0].origin, undefined);
    assert.equal((await write()).body.status, active ? 'queued' : 'accepted');
  }

  const f = fixture();
  const source = { teamId: 1 };
  const input = f.input();
  const { row } = await f.module.reserveChatOperationRequest({
    actorSsoId: f.identity.ssoId, requestId: input.requestId, agentId: input.agentId, chatId: input.chatId,
    operation: 'send', orchestratorTeamId: source.teamId, approvedOrchestratorSend: true,
    inputHash: f.module.chatOperationInputHash(input, source.teamId),
  });
  assert.equal(await f.module.claimApprovedSend(row, false), true);
  const result = await f.service.executeChatCliOperation(input, f.identity, source, { source });
  assert.equal(result.body.status, 'unknown');
  assert.deepEqual(f.calls, []);
});

test('callback confirmation validates the target device, supports cross-device callers and preserves acceptance against late timeout', async () => {
  const registry = {
    getChatById: async () => ({ chat_id: 'target-chat', task_id: 'target-task', owner_sso_id: 'target-owner' }),
    getTaskForChatOwner: async () => ({ agent_id: 'target-agent' }),
  };
  const store = requestStore({ registry });
  const input = { actorSsoId: 'source-owner', requestId: crypto.randomUUID(), agentId: 'source-agent', chatId: 'target-chat', operation: 'send', inputHash: 'hash' };
  const { row } = await store.module.reserveChatOperationRequest(input);
  store.attributions.set(row.message_id, { actorSsoId: row.actor_sso_id, chatId: row.chat_id, actionId: input.requestId });
  const callback = { agentId: 'target-agent', actionId: input.requestId, stage: 'started', payload: { chatId: 'target-chat', taskId: 'target-task', operation: 'turn' } };
  await assert.rejects(store.module.acceptChatOperationCallback({ ...callback, agentId: 'source-agent' }), /mismatch/);
  await store.module.acceptChatOperationCallback({ ...callback, payload: { ...callback.payload, operation: 'command' } });
  assert.equal([...store.rows.values()][0].status, 'pending');
  await store.module.acceptChatOperationCallback(callback);
  assert.equal([...store.rows.values()][0].status, 'accepted');
  const late = await store.module.finishChatOperationRequest(row, { statusCode: 202, body: { ok: false, status: 'unknown', error: 'late timeout' } });
  assert.equal(late.body.ok, true);
  assert.equal(late.body.error, undefined);
  const oldSchema = requestStore({ schemaReady: false });
  await oldSchema.module.acceptChatOperationCallback(callback); // Does not touch unavailable tables.
});

test('queue receipts distinguish confirmed execution failure/Stop from pre-dispatch failure/cancellation', async () => {
  for (const queueStatus of ['failed', 'cancelled']) {
    const f = fixture();
    const input = f.input('queue-add');
    await f.service.executeChatCliOperation(input, f.identity);
    f.queueRows.set(input.requestId, { status: queueStatus, action_id: 'queue-action', last_error: 'execution ended', dispatched_at: '2026-10-29 12:00:00' });
    const calls = f.calls.length;
    const result = await f.service.executeChatCliOperation(f.input('receipt', { requestId: input.requestId }), f.identity);
    assert.equal(result.statusCode, 200);
    assert.equal(result.body.status, 'accepted');
    assert.equal(result.body.executionStatus, queueStatus);
    assert.equal(result.body.error, undefined);
    assert.equal(result.body.executionError, 'execution ended');
    assert.equal(f.calls.length, calls);
    const rejected = fixture();
    const unsent = rejected.input('queue-add');
    await rejected.service.executeChatCliOperation(unsent, rejected.identity);
    rejected.queueRows.set(unsent.requestId, { status: queueStatus, action_id: 'queue-action', last_error: 'preparation failed or cancelled while queued', dispatched_at: null });
    const receipt = await rejected.service.executeChatCliOperation(rejected.input('receipt', { requestId: unsent.requestId }), rejected.identity);
    assert.equal(receipt.body.status, 'rejected');
    assert.equal(receipt.body.executionStatus, undefined);
  }
});

test('cancelled unknown dispatches and untracked legacy rows remain unknown; HTTP cannot erase the durable dispatch fence', async () => {
  const f = fixture();
  const input = f.input('queue-add');
  await f.service.executeChatCliOperation(input, f.identity);
  await f.module.markChatQueueDispatchAttempt({ actorSsoId: 'owner', chatId: 'target', messageId: input.requestId, actionId: 'queue-action' });
  const row = await f.module.getChatOperationRequest('owner', input.requestId);
  // Enqueue's HTTP completion arrives after the dispatch timed out.
  await f.module.finishChatOperationRequest(row, { statusCode: 202, body: { ok: true, status: 'queued' } });
  assert.equal(f.module.chatOperationResultBody(await f.module.getChatOperationRequest('owner', input.requestId)).dispatchAttemptedActionId, 'queue-action');
  f.queueRows.set(input.requestId, { status: 'cancelled', action_id: 'queue-action', dispatched_at: null, last_error: null });
  for (let index = 0; index < 2; index++) {
    const receipt = await f.service.executeChatCliOperation(f.input('receipt', { requestId: input.requestId }), f.identity);
    assert.equal(receipt.body.status, 'unknown');
    assert.equal(receipt.statusCode, 202);
  }
  assert.equal(f.calls.filter((call) => call.operation === 'enqueue').length, 1);
  const legacy = [...f.rows.values()][0];
  legacy.result_json = JSON.stringify({ status: 'queued', ok: true }); legacy.status = 'queued';
  assert.equal((await f.service.executeChatCliOperation(f.input('receipt', { requestId: input.requestId }), f.identity)).body.status, 'unknown');
});

test('terminal callbacks confirm delivery with execution status in either order, without started or HTTP acceptance', async () => {
  for (const startedFirst of [true, false]) for (const [stage, interrupted, expected] of [
    ['chat-failed', false, 'failed'], ['chat-failed', true, 'interrupted'], ['chat-done', false, 'succeeded'],
  ]) {
    const f = fixture();
    f.sendReply({ ok: false, actionId: 'unknown-response', error: 'transport timeout' }, 504);
    const input = f.input();
    await f.service.executeChatCliOperation(input, f.identity);
    const callback = { actionType: 'task-chat-send-codex', actionId: input.requestId, agentId: 'target-agent',
      payload: { chatId: 'target', taskId: 'task-target', operation: 'turn', interrupted, error: 'provider stopped or failed' } };
    if (startedFirst) await f.module.acceptChatOperationCallback({ ...callback, stage: 'started' });
    await f.module.acceptChatOperationCallback({ ...callback, stage });
    await f.module.acceptChatOperationCallback({ ...callback, stage: 'started' });
    const row = await f.module.getChatOperationRequest('owner', input.requestId);
    // A delayed HTTP failure cannot roll a confirmed turn back to rejected.
    await f.module.finishChatOperationRequest(row, { statusCode: 409, body: { ok: false, status: 'rejected', error: 'late response' } });
    const result = await f.service.executeChatCliOperation(f.input('receipt', { requestId: input.requestId }), f.identity);
    assert.equal(result.body.status, 'accepted');
    assert.equal(result.body.executionStatus, expected);
    assert.equal(result.body.error, undefined);
    assert.equal(f.calls.filter((call) => call.operation === 'send').length, 1);
  }
});

test('terminal callbacks require the actual target action and actor; queue busy-retry action rotation remains recoverable', async () => {
  const f = fixture();
  const input = f.input('queue-add');
  await f.service.executeChatCliOperation(input, f.identity);
  const callback = { stage: 'chat-failed', actionType: 'task-chat-send-codex', agentId: 'target-agent', actionId: 'queue-action',
    payload: { chatId: 'target', taskId: 'task-target', messageId: input.requestId, operation: 'turn', error: 'provider failed' } };
  await f.module.markChatQueueDispatchAttempt({ actorSsoId: 'owner', chatId: 'target', messageId: input.requestId, actionId: 'new-busy-retry-action' });
  assert.equal(f.attributions.get(input.requestId).actionId, 'new-busy-retry-action');
  await f.module.acceptChatOperationCallback(callback); // Previous busy rejection is not proof for the new attempt.
  assert.notEqual((await f.module.getChatOperationRequest('owner', input.requestId)).status, 'accepted');
  await f.module.acceptChatOperationCallback({ ...callback, actionId: 'new-busy-retry-action', payload: { ...callback.payload, operation: 'command' } });
  assert.notEqual((await f.module.getChatOperationRequest('owner', input.requestId)).status, 'accepted');
  await assert.rejects(f.module.acceptChatOperationCallback({ ...callback, actionType: 'task-chat-send-pi' }), /Provider mismatch/);
  f.attributions.get(input.requestId).actorSsoId = 'someone-else';
  await f.module.acceptChatOperationCallback({ ...callback, actionId: 'new-busy-retry-action' });
  assert.notEqual((await f.module.getChatOperationRequest('owner', input.requestId)).status, 'accepted');
  f.attributions.get(input.requestId).actorSsoId = 'owner';
  await f.module.acceptChatOperationCallback({ ...callback, actionId: 'new-busy-retry-action' });
  const receipt = await f.service.executeChatCliOperation(f.input('receipt', { requestId: input.requestId }), f.identity);
  assert.equal(receipt.body.status, 'accepted');
  assert.equal(receipt.body.executionStatus, 'failed');
  assert.equal(receipt.body.actionId, 'new-busy-retry-action');
});

test('authoritative terminal metadata replaces queue inference and survives later queue/HTTP/started events', async () => {
  const f = fixture();
  const input = f.input('queue-add');
  await f.service.executeChatCliOperation(input, f.identity);
  f.queueRows.set(input.requestId, { status: 'failed', action_id: 'queue-action', dispatched_at: '2026-10-29', last_error: 'queue inference' });
  const poll = () => f.service.executeChatCliOperation(f.input('receipt', { requestId: input.requestId }), f.identity);
  assert.equal((await poll()).body.executionError, 'queue inference');
  const callback = { stage: 'chat-done', actionType: 'task-chat-send-codex', agentId: 'target-agent', actionId: 'queue-action',
    payload: { chatId: 'target', taskId: 'task-target', operation: 'turn' } };
  await f.module.acceptChatOperationCallback(callback);
  for (let index = 0; index < 2; index++) {
    const result = await poll();
    assert.equal(result.body.executionStatus, 'succeeded');
    assert.equal(result.body.executionStatusSource, 'callback');
    assert.equal(result.body.executionError, undefined);
  }
  await f.module.acceptChatOperationCallback({ ...callback, stage: 'started' });
  const row = await f.module.getChatOperationRequest('owner', input.requestId);
  await f.module.finishChatOperationRequest(row, { statusCode: 200, body: { ok: true, status: 'accepted' } });
  assert.equal((await poll()).body.executionStatus, 'succeeded');
  assert.equal((await poll()).body.executionError, undefined);
});

test('queue dispatch respects durable CLI fencing and only eligible submissions authorize the next turn', async () => {
  for (const source of ['cli', 'cli-verified', 'cli-legacy', 'web', 'user-bot', 'cli-closed', 'orchestrator-revoked', 'orchestrator-revoked-late']) {
    const orchestrator = source.startsWith('orchestrator');
    const row = { id: 1, message_id: crypto.randomUUID(), action_id: crypto.randomUUID(), chat_id: crypto.randomUUID(), status: 'queued',
      payload_json: { text: 'continue', resourceIds: [], mentions: [], messageSource: source.startsWith('cli') || orchestrator ? 'cli' : source,
        submittedBySsoId: 'owner', ...(source === 'cli-verified' ? { cliOwnerTurn: true } : {}),
        ...(orchestrator ? { orchestratorGrant: { chatId: 'target' } } : {}) } };
    let markers = 0, dispatches = 0, grantChecks = 0;
    let turnActor;
    const noop = async () => {};
    class OrchestratorAccessError extends Error { status = 403; }
    const tx = {
      queryOne: async (sql) => sql.includes('FROM weacon_task_chats') ? {} : sql.includes("status IN ('dispatching'") ? null : row.status === 'queued' ? row : null,
      execute: async (sql) => { if (sql.includes("SET status = 'dispatching'")) row.status = 'dispatching'; return { affectedRows: 1 }; },
    };
    const api = load('module/tasks/chat-message-queue.ts', {
      '../rds': { withWeaconTransaction: (fn) => fn(tx), executeWeacon: async (sql) => {
        row.status = /SET status = '(running|failed|cancelled)'/.exec(sql)?.[1] ?? 'queued';
        return { affectedRows: 1 };
      } },
      '../rds/schema': { ensureChatMessageQueueSchema: noop },
      './registry': { getChatById: async () => ({ chat_id: row.chat_id, owner_sso_id: 'owner', task_id: 'task', session_id: 'session', provider: 'claude-code' }),
        getTaskForChatOwner: async () => ({ task_id: 'task', agent_id: 'agent' }), touchChatUserMessage: noop },
      '../agents/registry': { getAgent: async () => ({}), dispatchAction: async (_agent, _action, options) => {
        dispatches++;
        turnActor = options.chatCreationActorSsoId;
        return { ok: true };
      } },
      './subagent-injection-control': { dispatchUserTurn: (_id, work) => work() },
      './chat-operation-requests': { markChatQueueDispatchAttempt: async () => {
        markers++;
        if (source === 'cli-verified' || source === 'cli-legacy') return;
        throw Object.assign(new Error(source === 'cli-closed' ? 'CLI request closed' : 'storage unavailable'),
          source === 'cli-closed' ? { code: 'CLI_QUEUE_DELIVERY_REJECTED' } : {});
      } },
      './app-server': { chatSettings: () => ({}) },
      './providers': { providerAction: () => 'task-chat-send' },
      './resources': { resolveReadyResources: async () => [], markResourcesUsed: noop },
      './subagent-policy': { prepareSubagentTurn: async () => false },
      './turn-context': { queuedTurnContext: async () => null },
      '../team-digital-employees/orchestrator-access': { OrchestratorAccessError, validateOrchestratorChatGrant: async () => {
        grantChecks++;
        if (source === 'orchestrator-revoked' || grantChecks === 2) throw new OrchestratorAccessError('revoked');
      } },
      '../../app/lib/chatMentions.mjs': load('app/lib/chatMentions.mjs'),
    });
    await api.drainChatMessageQueue(row.chat_id);
    assert.equal(markers, source.startsWith('cli') ? 1 : 0);
    assert.equal(dispatches, source === 'cli' || source === 'cli-closed' || orchestrator ? 0 : 1);
    assert.equal(turnActor, source === 'web' || source === 'cli-verified' ? 'owner' : undefined);
    assert.equal(row.status, orchestrator ? 'cancelled' : source === 'cli-closed' ? 'failed' : source === 'cli' ? 'queued' : 'running');
    assert.equal(grantChecks, source === 'orchestrator-revoked' ? 1 : source === 'orchestrator-revoked-late' ? 2 : 0);
  }
});

test('HTTP endpoint verifies the consumed binding credential and uses only the bound user identity', async () => {
  let auth = true;
  const calls = [];
  const route = load('app/api/agents/chats/operations/route.ts', {
    'next/server': { NextResponse: Response },
    '@/module/agents/registry': { getAgent: async () => ({ owner_sso_id: 'bound-owner', device_type: 'local' }) },
    '@/module/auth/users': { getUserBySsoId: async () => ({ username: 'bound', email: 'bound@example.com' }) },
    '@/module/devbox/keys': { authenticateBoundAgent: async (...args) => {
      calls.push(args); return { ok: auth, ownerSsoId: 'bound-owner' };
    } },
    '@/module/tasks/chat-cli-operations': { validateChatCliInput: (body) => body, executeChatCliOperation: async (_input, identity) => {
      calls.push(identity); return { statusCode: 200, body: { ok: true } };
    }, ChatCliOperationError: class extends Error {} },
    '@/module/tasks/chat-operation-requests': { ChatOperationRequestConflict: class extends Error {} },
    '@/module/tasks/chat-cli-creation': { isChatCreationRequest: () => false },
  });
  const request = () => new Request('http://platform/api/agents/chats/operations', { method: 'POST',
    headers: { authorization: 'Bearer machine-secret', 'content-type': 'application/json' },
    body: JSON.stringify({ agentId: 'source-agent', chatId: 'target', operation: 'inspect' }) });
  assert.equal((await route.POST(request())).status, 200);
  assert.deepEqual(calls[0], ['machine-secret', 'source-agent', 'local']);
  assert.deepEqual(calls[1], { ssoId: 'bound-owner', username: 'bound', email: 'bound@example.com' });
  auth = false;
  assert.equal((await route.POST(request())).status, 401);
  assert.equal(calls.length, 3);
});


test('local CLI mutation rejection precedes receipt reservation, queue writes and delegated handlers', async () => {
  const f = fixture();
  f.chats.get('target').chat_kind = 'local-chat';
  f.tasks.get('task-target').workspace_kind = 'local';
  for (const operation of ['send', 'queue-add', 'steer', 'stop', 'queue-cancel']) {
    await assert.rejects(f.service.executeChatCliOperation(f.input(operation,
      operation === 'queue-cancel' ? { messageId: 'queued-message' } : {}), f.identity), { status: 409 });
    assert.equal(f.rows.size, 0); assert.equal(f.calls.length, 0); assert.equal(f.queueRows.size, 0);
  }
});

test('ordinary and Agent Chat creation preserve the authorized source and idempotent receipt', async () => {
  const task = { task_id: 'destination-task', agent_id: 'destination-box', workspace_kind: 'task', worktree_status: 'ready' };
  const origin = { task_id: 'source-task', agent_id: 'source-box', workspace_kind: 'task', worktree_status: 'ready' };
  const identity = { ssoId: 'bound-owner', username: '', email: '' };
  const chats = new Map(), probes = [], events = [], links = new Map(), bindings = new Map();
  const { rows, module: receipts, attributions, transact } = requestStore({ rollbackRequestsOnError: true });
  const sourceChat = { task_id: origin.task_id, provider: 'claude-code', chat_kind: 'task-chat', owner_sso_id: 'task-chat-owner' };
  let allowed = true, available = true;
  let allowAgentContext = true, linksAvailable = true, defaultProvider = 'pi';
  const registry = {
    getTaskForViewer: async (_actor, id) => [task, origin].find(item => item.task_id === id),
    getChatById: async (id) => id === 'source-chat' ? sourceChat : undefined,
    getTaskForChatOwner: async (owner, id) => owner === sourceChat.owner_sso_id && id === origin.task_id ? origin : null,
    createChat: async (input) => { chats.set(input.chatId, { task_id: input.taskId, owner_sso_id: input.ownerSsoId }); },
    getChat: async (actor, id) => chats.get(id)?.owner_sso_id === actor ? chats.get(id) : null,
    listTasks: async () => [task],
  };
  class Denied extends Error { status = 403; }
  const access = {
    requireDevboxUse: async (id) => { if (id === task.agent_id && !allowed) throw new Denied('denied'); },
    listAccessibleAgents: async () => [{ agent_id: task.agent_id, name: 'Destination', status: 'online' }],
  };
  const providers = load('module/tasks/providers.ts');
  const shared = load('module/tasks/create-task-chat.ts', {
    '../agents/access': access, './registry': registry, './providers': providers,
    '../rds': { withWeaconTransaction: (work) => transact(tx => work({
      ...tx,
      async queryOne(sql, args) {
        if (sql.includes('FROM weacon_tasks')) return [task, origin].find(item => item.task_id === args[0]) ?? null;
        if (sql.includes('FROM weacon_task_chats')) return registry.getChatById(args[0]);
        return tx.queryOne(sql, args);
      },
      async query(sql, [chatId, messageId, actionId]) {
        assert.match(sql, /WHERE chat_id = \? AND message_id = \? AND action_id = \?/);
        const attribution = attributions.get(messageId);
        return attribution?.chatId === chatId && attribution.actionId === actionId ? [{ message_id: messageId }] : [];
      },
      async execute(sql, args) {
        if (!sql.includes('INSERT INTO weacon_chat_creation_links')) return tx.execute(sql, args);
        assert.equal(links.has(args[1]), false, 'a replay must not write a second creation link');
        links.set(args[1], args);
        return { affectedRows: 1 };
      },
    })) },
    '../analytics/events': { analyticsEventId: (_name, id) => id, recordAnalyticsBestEffort: (event) => { events.push(event); } },
  });
  const service = load('module/tasks/chat-cli-creation.ts', {
    './registry': registry, './providers': providers,
    '../agent-configs/cli-identity': { requireAgentConfigChatActor: async (actor, agentId, source) => {
      assert.equal(actor, identity);
      assert.equal(agentId, origin.agent_id);
      assert.equal(source.chatId, 'source-chat');
      if (!allowAgentContext) throw new Denied('Agent config source denied');
    } },
    '../rds/schema': { chatCreationLinksSchemaAvailable: async () => linksAvailable },
    './agent-chats': {
      requireAgentChatSchema: async () => {},
      requireAgentChatDevice: async (devboxId, providers) => {
        assert.equal(devboxId, task.agent_id);
        assert.deepEqual(providers, [defaultProvider]);
      },
      resolveAgentChatTargetMetadata: async (actor, ref, selectedTeam) => {
        assert.equal(actor, identity);
        assert.equal(selectedTeam, false);
        return { ...ref, id: ref.agentId, globalId: 200, name: 'Team agent', defaultProvider };
      },
      insertDirectAgentChat: async (tx, input) => {
        assert.ok(tx);
        assert.equal(bindings.has(input.chatId), false);
        bindings.set(input.chatId, input);
        await registry.createChat({ ...input, ownerSsoId: input.actorSsoId });
      },
    },
    './chat-creation-targets': load('module/tasks/chat-creation-targets.ts', {
      '../agents/access': access, './registry': registry, './create-task-chat': shared,
    }),
    './create-task-chat': shared, './chat-operation-requests': receipts,
    './chat-creation-links': load('module/tasks/chat-creation-links.ts', {
      '../rds/schema': { chatCreationLinksSchemaAvailable: async () => linksAvailable },
    }),
    './chat-message-attributions': load('module/tasks/chat-message-attributions.ts', {
      '../rds/schema': { chatSharingSchemaAvailable: async () => true },
    }),
    '../agents/registry': { dispatchAction: async (id, action) => {
      probes.push([id, action.type]);
      return { ok: true, body: { ok: true, result: { providers: { codex: { available } } } } };
    } },
  });
  const input = { agentId: 'source-box', operation: 'create', requestId: crypto.randomUUID(),
    taskId: task.task_id, provider: 'codex', devboxId: task.agent_id };
  const execute = (overrides = {}) => service.executeChatCreation(service.validateChatCreationRequest({ ...input, ...overrides }), identity);
  const sourceContext = { taskId: origin.task_id, chatId: 'source-chat', provider: 'claude-code' };
  const sourceTurn = { ...sourceContext, actionId: 'turn-1', messageId: 'message-1' };
  attributions.set(sourceTurn.messageId, sourceTurn);
  const listed = await service.executeChatCreation(service.validateChatCreationRequest({
    operation: 'targets', agentId: input.agentId, sourceContext,
  }), identity);
  assert.equal(listed.body.devboxes[0].tasks[0].taskId, task.task_id);
  assert.throws(() => execute({ sourceContext, sourceTurn }), { status: 403 });
  await assert.rejects(execute({ sourceContext: { ...sourceContext, provider: 'pi' } }), { status: 403 });
  await assert.rejects(execute({ sourceContext, agentId: 'other-source-box' }), { status: 403 });
  sourceChat.chat_kind = 'temporary-chat';
  await assert.rejects(execute({ sourceContext }), { status: 403 });
  sourceChat.chat_kind = 'task-chat';
  await assert.rejects(execute({ devboxId: 'other-box' }), { status: 409 });
  allowed = false;
  await assert.rejects(execute({ sourceContext }), { status: 403 });
  allowed = true;
  available = false;
  await assert.rejects(execute(), /不支持 codex/);
  assert.equal(rows.size + chats.size, 0);
  available = true;
  sourceChat.settings_json = JSON.stringify({ chatTreeDeleting: { id: 'delete-branch', expiresAt: Date.now() + 60_000 } });
  await assert.rejects(execute({ sourceTurn }), { status: 409, message: /正在删除/ });
  assert.equal(rows.size + chats.size + links.size, 0);
  sourceChat.settings_json = null;
  const created = await Promise.all([execute({ sourceTurn }), execute({ sourceContext })]);
  assert.equal(created[0].body.chatId, created[1].body.chatId);
  assert.equal(chats.size, 1);
  assert.equal(chats.get(created[0].body.chatId).owner_sso_id, identity.ssoId);
  assert.equal(rows.size, 1);
  assert.deepEqual(links.get(created[0].body.chatId), ['source-chat', created[0].body.chatId, 'cli_create', 'message-1',
    receipts.chatOperationRequestKey(identity.ssoId, input.requestId)]);
  assert.equal(created[0].body.devboxId, task.agent_id);
  assert.ok(probes.every(probe => probe[0] === task.agent_id && probe[1] === 'aiagent-capabilities'));
  assert.ok(events.every(event => event.entityId === created[0].body.chatId));
  await assert.rejects(execute({ sourceTurn, title: 'different title' }), { status: 409 });
  const receiptInput = service.validateChatCreationRequest({
    operation: 'create-receipt', agentId: input.agentId, requestId: input.requestId, sourceContext,
  });
  const found = await service.executeChatCreation(receiptInput, identity);
  assert.equal(found.body.chatId, created[0].body.chatId);
  allowed = false;
  await assert.rejects(service.executeChatCreation(receiptInput, identity), { status: 403 });
  allowed = true;
  chats.delete(created[0].body.chatId);
  await assert.rejects(execute({ sourceTurn }), { status: 410 });

  const coarseRequest = crypto.randomUUID();
  const coarse = await execute({ requestId: coarseRequest, sourceContext });
  await execute({ requestId: coarseRequest, sourceTurn });
  assert.equal(links.get(coarse.body.chatId)[3], null, 'receipt replay cannot change the first source message');

  const unmatched = await execute({ requestId: crypto.randomUUID(), sourceTurn: { ...sourceTurn, actionId: 'other-turn' } });
  assert.equal(links.get(unmatched.body.chatId)[3], null, 'a message must match the authenticated source turn');

  const host = await execute({ requestId: crypto.randomUUID() });
  assert.equal(links.has(host.body.chatId), false, 'host creation without a source Chat creates a root');

  const { provider: _provider, ...sharedInput } = input;
  const boundInput = { ...sharedInput, requestId: crypto.randomUUID(), sourceTurn, agentRef: { scope: 'team', teamId: 4, agentId: 3 } };
  const createBound = (overrides = {}) => service.executeChatCreation(service.validateChatCreationRequest({ ...boundInput, ...overrides }), identity);
  for (const invalid of [{ provider: 'pi' }, { title: 1 }, { agentRef: [] }, { agentRef: { scope: 'team', agentId: 3 } },
    { agentRef: { scope: 'personal', teamId: 4, agentId: 3 } }, { agentRef: { scope: 'personal', agentId: 3, assets: [] } }]) {
    assert.throws(() => createBound(invalid), { status: 400 });
  }
  allowAgentContext = false;
  await assert.rejects(createBound(), { status: 403 });
  allowAgentContext = true;
  linksAvailable = false;
  await assert.rejects(createBound(), { status: 503, message: /079/ });
  assert.equal(bindings.size, 0);
  assert.equal(rows.has(receipts.chatOperationRequestKey(identity.ssoId, boundInput.requestId)), false);
  linksAvailable = true;

  const bound = await createBound();
  const boundId = bound.body.chatId;
  assert.deepEqual(bound.body.agentRef, boundInput.agentRef);
  assert.equal(bound.body.provider, 'pi');
  assert.equal(bindings.get(boundId).config.globalId, 200);
  assert.deepEqual(links.get(boundId), ['source-chat', boundId, 'cli_create', 'message-1', bindings.get(boundId).requestKey]);
  defaultProvider = 'codex';
  const replay = await createBound({ agentRef: { agentId: 3, scope: 'team', teamId: 4 } });
  assert.equal(replay.body.chatId, boundId);
  assert.equal(replay.body.provider, 'pi');
  await assert.rejects(createBound({ agentRef: { scope: 'personal', agentId: 3 } }), { status: 409 });
  allowAgentContext = false;
  await assert.rejects(createBound(), { status: 403 });

  linksAvailable = false;
  const hostBound = await createBound({ requestId: crypto.randomUUID(), sourceTurn: undefined,
    agentRef: { scope: 'personal', agentId: 3 } });
  assert.equal(links.has(hostBound.body.chatId), false);
  assert.equal(bindings.get(hostBound.body.chatId).config.scope, 'personal');
});
