import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import ts from 'typescript';
import * as agentAssets from '../app/lib/agentAssets.ts';
import * as providers from '../module/tasks/providers.ts';
function load(file, modules = {}) {
  const exports = {};
  const source = readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
  new Function('exports', 'require', ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText)(exports, (name) => {
    if (name.endsWith('/tasks/temporary-chat-action')) return { prepareTemporaryChatAction: async (_agentId, action) => action };
    if (name.endsWith('/local-chats/policy.mjs')) return load('module/local-chats/policy.mjs');
    if (name.endsWith('/local-chats/access')) return load('module/local-chats/access.ts', {
      'server-only': {}, 'next/server': { NextResponse: { json: (body, init) => Response.json(body, init) } },
      '../rds': modules['../rds'] ?? {}, './policy.mjs': load('module/local-chats/policy.mjs'),
      '../tasks/chat-creation-links': load('module/tasks/chat-creation-links.ts', { 'server-only': {}, '../rds/schema': {} }),
    });
    assert.ok(Object.hasOwn(modules, name), `unexpected import ${name}`); return modules[name];
  });
  return exports;
}
const policy = load('module/agents/dispatch-policy.ts');
const circuit = load('module/agents/circuit-breaker-state.ts');
const turnCapability = load('module/agents/turn-context-capability.ts');
const action = { type: 'task-chat-send', payload: { operation: 'steer' } };
function direct(overrides = {}) {
  let requests = 0;
  const sent = [];
  const writes = [];
  const overlayQueries = [];
  const reservations = [];
  const overlayGuard = load('module/agents/bot-task-overlay-guard.ts', {
    'server-only': {},
    '../rds/schema': { agentChatSchemaAvailable: async () => overrides.agentChatSchema !== false },
    '../rds': { withWeaconTransaction: async (run, options) => {
      assert.deepEqual(options, { isolationLevel: 'READ COMMITTED' });
      return run({
        queryOne: async (sql, params) => {
          overlayQueries.push({ sql, params });
          if (sql.includes('FROM weacon_tasks')) return overrides.missingTask ? null : { task_id: 'task' };
          if (sql.includes('FROM weacon_agent_chat_refs')) return overrides.scopedRef ? { chat_id: 'scoped' } : null;
          if (sql.includes('FROM weacon_action_dispatches')) return overrides.pendingOverlay ? { action_id: 'pending-overlay' } : null;
          assert.fail(`unexpected overlay query: ${sql}`);
        },
        execute: async (sql, params) => { reservations.push({ sql, params }); return { affectedRows: 1 }; },
      });
    } },
  });
  const modules = {
    'server-only': {}, 'node:crypto': { randomUUID },
    '../codex-api/dispatch': { prepareCodexApiAction: async (_agentId, action) => action },
    './turn-context-capability': { ...turnCapability, supportsTurnContext: overrides.supportsTurnContext ?? (async (_key, probe) => probe()) },
    '../rds': { queryOneWeaconRow: async (sql) => {
      if (sql.includes('SELECT c.chat_kind, t.workspace_kind')) return overrides.local ? { chat_kind: 'local-chat', workspace_kind: 'local' }
        : { chat_kind: overrides.agentChat ? 'agent-chat' : 'task-chat', workspace_kind: 'task', settings_json: overrides.chatSettings };
      if (sql.includes('SELECT workspace_kind FROM weacon_tasks')) return { workspace_kind: overrides.local ? 'local' : 'task' };
      if (overrides.agentLookup) return overrides.agentLookup();
      return Object.hasOwn(overrides, 'agent') ? overrides.agent : { agent_id: 'agent', ip: '127.0.0.1', port: 1234, report_age_seconds: 0 };
    }, executeWeacon: async (sql) => { writes.push(sql); return { affectedRows: 1 }; } },
    '../rds/schema': { ensureAgentNameSchema: async () => {}, ensureAgentRuntimeSchema: async () => {}, ensureReliabilitySchema: async () => {} },
    './circuit-breaker-state': circuit, './dispatch-policy': { ...policy, ...overrides.policy }, './notification-policy.mjs': {},
    './bot-task-overlay-guard': overlayGuard,
    '../user-bot-gateway/store': { validateLegacyBotAgentContinuation: async () => {} },
    './proxy-fetch': { proxyAwareFetch: async (_url, options) => { requests++; const action = JSON.parse(options.body); sent.push(action); return overrides.request ? overrides.request(action) : { ok: true, status: 200, text: '{}' }; } },
    './reverse-channel': { dispatchReverseAction: async (_agent, action, options) => { sent.push(action); return { ok: true, status: 202, actionId: options.actionId }; } },
    './ws-channel': { dispatchWsAction: async (_agent, action, options) => { sent.push(action); return { ok: true, status: 202, actionId: options.actionId }; } },
    '../devbox/keys': { getBoundAuthForAgent: async () => { if (overrides.authError) throw new Error('auth lookup unavailable'); return null; } },
    ...overrides.modules,
  };
  return { api: load('module/agents/registry.ts', modules), requests: () => requests, sent: () => sent, writes, overlayQueries, reservations };
}

test('new turns are rejected before device dispatch while the target Chat is reserved for deletion', async () => {
  const f = direct({ chatSettings: { chatTreeDeleting: { id: 'delete-branch', expiresAt: Date.now() + 60_000 } } });
  const result = await f.api.dispatchAction('agent', { type: 'task-chat-send', payload: { chatId: 'chat', taskId: 'task' } });
  assert.equal(result.status, 409);
  assert.equal(result.notDispatched, true);
  assert.equal(result.body.code, 'CHAT_TREE_DELETING');
  assert.equal(f.requests(), 0);
});

test('direct missing Agent, offline lease, and open circuit are authoritative non-dispatches', async () => {
  for (const overrides of [{ agent: null }, { agent: { report_age_seconds: 600 } }, { policy: { canDispatchThroughCircuit: () => false } }, { authError: true }]) {
    const f = direct(overrides);
    assert.equal((await f.api.dispatchAction('agent', action)).notDispatched, true);
    assert.equal(f.requests(), 0);
  }
});
test('serialization before HTTP is unsent; HTTP 503 and transport throws remain uncertain', async () => {
  const circular = {}; circular.self = circular;
  const before = direct();
  assert.equal((await before.api.dispatchAction('agent', { ...action, payload: circular })).notDispatched, true);
  assert.equal(before.requests(), 0);
  for (const request of [async () => ({ ok: false, status: 503, text: '{"error":"upstream"}' }), async () => { throw new Error('connection reset'); }]) {
    const after = direct({ request });
    assert.equal((await after.api.dispatchAction('agent', action)).notDispatched, undefined);
    assert.equal(after.requests(), 1);
  }
});
function reverse(kind, options = {}) {
  const writes = [];
  const modules = { 'server-only': {}, '../rds': {
    queryOneWeaconRow: async () => options.connected ? { connection_id: 'connection', status: 'delivered' } : null,
    queryWeaconRows: async () => [],
    executeWeacon: async (sql) => { writes.push(sql); if (options.insertError && sql.startsWith('INSERT')) throw new Error('commit response lost'); return { affectedRows: 1 }; },
  }, '../rds/schema': { ensureAgentWsSchema: async () => { if (options.schemaError) throw new Error('schema unavailable'); } },
  './session-chunk-retention': { isTransientSessionResult: () => false, sessionChunkRetention: { record: async () => null } } };
  const api = load(`module/agents/${kind === 'ws' ? 'ws-channel' : 'reverse-channel'}.ts`, modules);
  return {
    writes,
    send: (payload = action) => kind === 'ws'
      ? api.dispatchWsAction('agent', payload, { actionId: 'attempt', timeoutMs: 0, persist: false })
      : api.dispatchReverseAction({ agent_id: 'agent', connection_status: options.connected ? 'connected' : 'disconnected', channel_age_seconds: 0 }, payload, { actionId: 'attempt', timeoutMs: 0, persist: false }),
    record: (type) => {
      const event = { agentId: 'agent', actionId: 'attempt', deliverySeq: 17, type,
        ...(type === 'result' ? { status: 200, body: { ok: true, type: 'task-chat-send' } } : {}),
      };
      return kind === 'ws' ? api.recordWsActionEvent({ ...event, connectionId: 'connection' }) : api.recordReverseEvent(event);
    },
  };
}
test('reverse transports distinguish offline/serialization from post-enqueue uncertainty', async () => {
  for (const kind of ['ws', 'sse']) {
    const offline = reverse(kind);
    assert.equal((await offline.send()).notDispatched, true); assert.equal(offline.writes.length, 0);
    const circular = {}; circular.self = circular;
    const invalid = reverse(kind, { connected: true });
    assert.equal((await invalid.send({ ...action, payload: circular })).notDispatched, true); assert.equal(invalid.writes.length, 0);
    const timedOut = reverse(kind, { connected: true });
    assert.equal((await timedOut.send()).notDispatched, undefined); assert.ok(timedOut.writes.some((sql) => sql.startsWith('INSERT')));
    if (kind === 'ws') {
      const uncertain = await reverse(kind, { connected: true, insertError: true }).send();
      assert.equal(uncertain.status, 504); assert.equal(uncertain.notDispatched, undefined);
    } else await assert.rejects(reverse(kind, { connected: true, insertError: true }).send(), /commit response lost/);
  }
  assert.equal((await reverse('ws', { schemaError: true }).send()).notDispatched, true);
});

test('reverse acceptance does not release the Bot overlay guard before the Agent action result', async () => {
  for (const kind of ['ws', 'sse']) {
    const device = reverse(kind, { connected: true });
    assert.equal(await device.record('accepted'), true);
    if (kind === 'ws') assert.equal(await device.record('running'), true);
    assert.ok(device.writes.every((sql) => !sql.includes('weacon_action_dispatches')));
    assert.equal(await device.record('result'), true);
    assert.ok(device.writes.some((sql) => sql.includes('weacon_action_dispatches')));
  }
});


test('sender-aware turns degrade to legacy delivery for old Agents and failed probes', async () => {
  const turn = { type: 'task-chat-send-codex', payload: { text: '授权', sessionId: 'native-session', resume: true,
    settings: { model: 'model-a' }, turnContext: { version: 1, actor: { kind: 'unknown' } } } };
  for (const supportsTurnContext of [async () => false, async () => { throw new Error('probe offline'); }]) {
    const old = direct({ supportsTurnContext });
    const result = await old.api.dispatchAction('agent', turn);
    assert.equal(result.ok, true); assert.equal(result.notDispatched, undefined);
    assert.equal(old.requests(), 1);
    const { turnContext: _ignored, ...expected } = turn.payload;
    assert.deepEqual(old.sent()[0].payload, expected);
    assert.ok(turn.payload.turnContext, 'negotiation must not mutate the queued message');
  }
  const ordinary = direct({ supportsTurnContext: async () => { assert.fail('ordinary turns must not probe identity capability'); } });
  assert.equal((await ordinary.api.dispatchAction('agent', { type: turn.type, payload: { text: '网页对话' } })).ok, true);
  assert.equal(ordinary.requests(), 1);
  const supported = direct({ supportsTurnContext: async () => true });
  assert.equal((await supported.api.dispatchAction('agent', turn)).ok, true);
  assert.deepEqual(supported.sent()[0].payload, turn.payload);
});

test('old capability responses and temporary probe errors do not reject the original message', async () => {
  const turn = { type: 'task-chat-send-codex', payload: { text: '继续', turnContext: { version: 1, actor: { kind: 'unknown' } } } };
  for (const response of [
    { ok: true, status: 200, text: '{"result":{"providers":{"codex":{"available":true}}}}' },
    { ok: false, status: 503, text: '{"error":"probe unavailable"}' },
    { ok: true, status: 200, text: '{"result":{"turnContext":1,"providers":{"codex":{"turnContext":0}}}}' },
  ]) {
    const f = direct({ request: async (action) => action.type === 'aiagent-capabilities' ? response : { ok: true, status: 202, text: '{"ok":true}' } });
    assert.equal((await f.api.dispatchAction('agent', turn)).ok, true);
    assert.equal(f.requests(), 2);
    assert.deepEqual(f.sent()[1].payload, { text: '继续' });
  }
});

test('legacy negotiation applies before reverse SSE and WS dispatch', async () => {
  const turn = { type: 'task-chat-send', payload: { text: 'User Bot', turnContext: { version: 1, actor: { kind: 'unknown' } } } };
  for (const transport_mode of ['reverse-sse', 'reverse-ws']) {
    const f = direct({ agent: { agent_id: 'agent', device_type: 'local', transport_mode }, supportsTurnContext: async () => false });
    assert.equal((await f.api.dispatchAction('agent', turn)).ok, true);
    assert.deepEqual(f.sent()[0].payload, { text: 'User Bot' });
    assert.equal(f.requests(), 0);
  }
});

test('file browsing and health probes never persist diagnostic dispatches, including failures', async () => {
  for (const type of ['file-list', 'file-read', 'aiagent-capabilities', 'ping']) {
    for (const overrides of [{}, { request: async () => { throw new Error('timeout'); } }, { agent: null }]) {
      const f = direct(overrides);
      await f.api.dispatchAction('agent', { type, payload: { operation: 'list' } }, { persist: true });
      assert.deepEqual(f.writes, [], type);
    }
  }
  const durable = direct();
  await durable.api.dispatchAction('agent', { type: 'repo-clone', payload: {} });
  assert.ok(durable.writes.some((sql) => sql.includes('INSERT IGNORE INTO weacon_action_dispatches')));
});


test('dispatch refuses local native mutations before any transport or durable write, while history reuses transport', async () => {
  for (const type of ['task-chat-send', 'task-chat-send-codex', 'task-chat-send-dsh']) {
    for (const operation of [undefined, 'stop', 'steer', 'command', 'options', 'answer-interaction']) {
      const f = direct({ local: true });
      const result = await f.api.dispatchAction('agent', { type, payload: { chatId: 'local-chat', taskId: 'local-task', operation } });
      assert.equal(result.status, 409);
      assert.equal(result.body.code, 'LOCAL_CHAT_READ_ONLY');
      assert.equal(result.notDispatched, true);
      assert.equal(f.requests(), 0); assert.deepEqual(f.writes, []);
    }
    const readable = direct({ local: true });
    const result = await readable.api.dispatchAction('agent', { type, payload: { chatId: 'local-chat', taskId: 'local-task', operation: 'history' } });
    assert.equal(result.ok, true); assert.equal(readable.requests(), 1);
  }
  for (const type of ['task-delete', 'task-archive', 'task-script-start', 'task-automation-retry']) {
    const f = direct({ local: true });
    const result = await f.api.dispatchAction('agent', { type, payload: { taskId: 'local-task' } });
    assert.equal(result.body.code, 'LOCAL_CHAT_READ_ONLY'); assert.equal(f.requests(), 0); assert.deepEqual(f.writes, []);
  }
});

test('managed Task turn checks the pinned legacy Bot first receipt before calling the Agent', async () => {
  const turn = { type: 'task-chat-send-codex', payload: { operation: 'turn', taskId: 'task', chatId: 'chat',
    sessionId: 'reserved-session', resume: true, text: 'Follow up' } };
  const queries = [];
  const state = { pinned: true, receipt: false, schemaAvailable: true };
  const rds = { queryOneWeaconRow: async (sql, params) => {
    if (sql.includes('origin.origin_evidence LIKE')) {
      queries.push('origin');
      assert.match(sql, /origin.chat_type = 'group'.*chat.chat_kind = 'task-chat'/);
      assert.deepEqual(params, ['chat', 'legacy-v1:%']);
      return state.pinned ? { chat_id: 'chat', task_id: 'task', provider: 'codex', session_id: 'reserved-session' } : null;
    }
    if (sql.includes('LEFT JOIN weacon_action_dispatches dispatch')) {
      queries.push('initial-receipt');
      assert.deepEqual(params, ['task', 'codex', 'chat']);
      assert.match(sql, /message.status = 'succeeded'/);
      assert.match(sql, /dispatch.status IN \('accepted', 'done', 'chat-done'\)/);
      assert.match(sql, /dispatch.response_status BETWEEN 200 AND 299/);
      return state.receipt ? { id: 7 } : null;
    }
    queries.push('deleted-bot-receipt');
    assert.match(sql, /NOT EXISTS \(SELECT 1 FROM weacon_user_bots bot/);
    return null;
  } };
  const receipts = load('module/tasks/bot-agent-chat-turn.ts', {
    'server-only': {}, '../auth/users': {}, '../rds': rds, '../rds/schema': {}, '../teams': {},
    '../user-bot-gateway/digital-employees': {}, './agent-chats': {}, './providers': providers,
  });
  const store = load('module/user-bot-gateway/store.ts', {
    'server-only': {}, 'node:crypto': { randomUUID, createHash }, '../rds': rds,
    '../rds/schema': { botContextSchemaAvailable: async () => state.schemaAvailable }, '../analytics/bot-links': {},
    '../user-bots/credentials': {}, './commands': {}, './command-policy': {}, './attachments': {}, './logs': {},
    './external-app-policy.mjs': {}, '../tasks/bot-agent-chat-turn': receipts,
  });
  const device = direct({ modules: { '../user-bot-gateway/store': store } });
  const pending = await device.api.dispatchAction('agent', turn);
  assert.equal(pending.notDispatched, true);
  assert.equal(pending.body.code, 'AGENT_CHAT_BINDING');
  assert.match(pending.body.error, /首轮尚未确认启动/);
  assert.equal(device.requests(), 0);
  assert.deepEqual(device.writes, []);
  assert.deepEqual(queries.splice(0), ['origin', 'initial-receipt', 'deleted-bot-receipt']);

  const wrongSession = await device.api.dispatchAction('agent', { ...turn, payload: { ...turn.payload, sessionId: 'other' } });
  assert.equal(wrongSession.notDispatched, true);
  assert.deepEqual(queries.splice(0), ['origin']);
  const history = { ...turn, payload: { ...turn.payload, operation: 'history' } };
  assert.equal((await device.api.dispatchAction('agent', history)).ok, true);
  assert.deepEqual(queries, []);
  state.receipt = true;
  assert.equal((await device.api.dispatchAction('agent', turn)).ok, true);
  assert.deepEqual(queries.splice(0), ['origin', 'initial-receipt']);
  state.pinned = false;
  assert.equal((await device.api.dispatchAction('agent', turn)).ok, true);
  assert.deepEqual(queries.splice(0), ['origin']);
  state.schemaAvailable = false;
  assert.equal((await device.api.dispatchAction('agent', turn)).ok, true);
  assert.deepEqual(queries, []);
  assert.deepEqual(device.sent().map(({ payload }) => payload.operation), ['history', 'turn', 'turn', 'turn']);
});

test('complete Agent assets are never dispatched to a legacy or unreachable consumer; legacy Skills still work', async () => {
  const turn = { type: 'task-chat-send', payload: { text: 'Read wiki', taskAgentRuntime: {
    agentConfigId: 1, revision: 'v1', agentsMd: '# Entry', skills: [],
    files: [{ path: 'wiki/overview.md', content: '# Wiki' }],
  } } };
  for (const reply of [
    { ok: true, status: 200, text: '{"result":{}}' },
    { ok: false, status: 503, text: '{"error":"offline"}' },
  ]) {
    const f = direct({ request: async () => reply });
    const result = await f.api.dispatchAction('agent', turn);
    assert.equal(result.notDispatched, true);
    assert.equal(result.body.code, 'AGENT_ASSETS_UNSUPPORTED');
    assert.deepEqual(f.sent().map((entry) => entry.type), ['aiagent-capabilities']);
    assert.deepEqual(f.writes, []);
  }
  const supported = direct({ request: async (request) => ({ ok: true, status: 200,
    text: request.type === 'aiagent-capabilities' ? '{"result":{"agentAssets":1}}' : '{"ok":true}' }) });
  assert.equal((await supported.api.dispatchAction('agent', turn)).ok, true);
  assert.deepEqual(supported.sent()[1].payload.taskAgentRuntime.files, turn.payload.taskAgentRuntime.files);
  const legacy = direct();
  const runtime = { revision: 'old', skills: [{ path: 'demo/SKILL.md', content: 'legacy' }] };
  assert.equal((await legacy.api.dispatchAction('agent', { ...turn, payload: { ...turn.payload, taskAgentRuntime: runtime } })).ok, true);
  assert.deepEqual(legacy.sent().map((entry) => entry.type), ['task-chat-send']);
});

test('scoped Team Agent Bot dispatch requires the target DevBox to preserve snapshots across Task overlays', async () => {
  const action = { type: 'task-chat-send', payload: { text: 'Read wiki', taskAgentRuntime: {
    agentConfigId: 1, revision: 'a'.repeat(64), chatScoped: true, agentsMd: '# Entry', files: [],
  } } };
  const device = (capabilities) => direct({ request: async (request) => ({ ok: true, status: 200,
    text: JSON.stringify(request.type === 'aiagent-capabilities' ? { result: capabilities } : { ok: true }),
  }) });
  const old = device({ agentChat: 1, agentAssets: 1 });
  const unsupported = await old.api.dispatchAction('agent', action, { requireStableAgentChatRuntime: true });
  assert.equal(unsupported.notDispatched, true);
  assert.match(unsupported.body.error, /升级开发机.*隔离会话资产/);
  assert.deepEqual(old.sent().map(({ type }) => type), ['aiagent-capabilities']);
  assert.deepEqual(old.writes, []);
  assert.equal((await old.api.dispatchAction('agent', action)).ok, true, 'existing Agent Chats still accept agentChat:1');

  const current = device({ agentChat: 1, agentAssets: 1, agentChatPreservesTaskOverlay: 1 });
  assert.equal((await current.api.dispatchAction('agent', action, { requireStableAgentChatRuntime: true })).ok, true);
  assert.deepEqual(current.sent()[1].payload.taskAgentRuntime, action.payload.taskAgentRuntime);
});

const legacyBotTurn = { type: 'task-chat-send', payload: { taskId: 'task', text: 'Read wiki', taskAgentRuntime: {
  agentConfigId: 1, revision: 'v1', agentsMd: '# Entry', skills: [], files: [{ path: 'wiki/context.md', content: '# Context' }],
} } };
const legacyBotDispatch = { guardLegacyBotOverlay: true, persistedRequestPayload: { origin: 'user_bot' } };

function legacyBotDevice(overrides = {}) {
  const snapshot = { exists: false, kind: 'missing' };
  const flags = { agentAssets: 1, agentChat: 1 };
  return direct({ ...overrides, request: async (action) => {
    if (action.type === 'task-chat-send') overrides.assertReservation?.();
    if (action.type === 'file-read' && overrides.probeReply) return overrides.probeReply;
    if (action.type === 'task-chat-send' && overrides.providerReply) return overrides.providerReply;
    return { ok: true, status: 200, text: JSON.stringify({ ok: true, type: action.type,
      result: action.type === 'aiagent-capabilities' ? { providers: { 'claude-code': { available: true } }, ...(overrides.flags ?? flags) }
        : action.type === 'file-read' ? overrides.snapshot ?? snapshot : {},
    }) };
  } });
}

test('legacy personal Bot complete assets reserve the Task before sending the existing turn action', async () => {
  for (const snapshot of [{ exists: false, kind: 'missing' }, { exists: true, kind: 'directory', entries: [], truncated: false }]) {
    const f = legacyBotDevice({ snapshot, assertReservation: () => assert.equal(f.reservations.length, 1) });
    const result = await f.api.dispatchAction('agent', legacyBotTurn, legacyBotDispatch);
    assert.equal(result.ok, true);
    assert.deepEqual(f.sent().map(({ type }) => type), ['aiagent-capabilities', 'file-read', 'task-chat-send']);
    assert.deepEqual(f.sent()[1].payload, { path: '~/.weacon/tasks/task/agent-runtime/chats', allowedRoot: '~/.weacon/tasks/task',
      limit: 1, encoding: 'base64', length: 1 });
    assert.deepEqual(f.sent()[2].payload.taskAgentRuntime.files, legacyBotTurn.payload.taskAgentRuntime.files);
    assert.equal(f.sent()[2].payload.taskAgentRuntime.skills, undefined);
    assert.match(f.overlayQueries[0].sql, /weacon_tasks.*FOR UPDATE/s);
    assert.deepEqual(f.overlayQueries[0].params, ['task', 'agent']);
    assert.deepEqual(JSON.parse(f.reservations[0].params[3]), { origin: 'user_bot', taskId: 'task', guardLegacyBotOverlay: true });
  }
});

test('legacy personal Bot leaves scoped artifacts intact and retries an uncertain filesystem probe', async () => {
  for (const [overrides, code] of [
    [{ scopedRef: true }, 'BOT_TASK_OVERLAY_CONFLICT'],
    [{ snapshot: { exists: true, kind: 'directory', entries: [{ name: 'chat-a', kind: 'directory' }] } }, 'BOT_TASK_OVERLAY_CONFLICT'],
    [{ probeReply: { ok: false, status: 503, text: '{}' } }, 'BOT_AGENT_CAPABILITY_UNAVAILABLE'],
    [{ snapshot: { kind: 'missing' } }, 'BOT_AGENT_CAPABILITY_UNAVAILABLE'],
  ]) {
    const f = legacyBotDevice(overrides);
    const result = await f.api.dispatchAction('agent', legacyBotTurn, legacyBotDispatch);
    assert.equal(result.notDispatched, true);
    assert.equal(result.body.code, code);
    assert.deepEqual(f.sent().map(({ type }) => type), ['aiagent-capabilities', 'file-read']);
    assert.deepEqual(f.reservations, []);
  }
  const older = legacyBotDevice({ flags: {} });
  const runtime = { agentConfigId: 1, revision: 'v1', skills: [{ path: 'tools/SKILL.md', content: 'Use tools.' }] };
  assert.equal((await older.api.dispatchAction('agent', { ...legacyBotTurn, payload: {
    ...legacyBotTurn.payload, taskAgentRuntime: runtime,
  } }, legacyBotDispatch)).ok, true);
  assert.deepEqual(older.sent().map(({ type }) => type), ['aiagent-capabilities', 'task-chat-send']);
  assert.deepEqual(older.sent()[1].payload.taskAgentRuntime, runtime);
  assert.deepEqual(older.overlayQueries, []);
});

test('a DevBox restart during asset preflight never claims or sends the Bot turn on the changed instance', async () => {
  let lookups = 0;
  const device = legacyBotDevice({ agentLookup: () => ({ agent_id: 'agent', ip: '127.0.0.1', port: 1234,
    instance_id: ++lookups < 4 ? 'before-restart' : 'after-restart', report_age_seconds: 0,
  }) });
  const result = await device.api.dispatchAction('agent', legacyBotTurn, legacyBotDispatch);
  assert.equal(result.notDispatched, true);
  assert.equal(result.body.code, 'BOT_AGENT_CAPABILITY_UNAVAILABLE');
  assert.deepEqual(device.sent().map(({ type }) => type), ['aiagent-capabilities', 'file-read']);
  assert.deepEqual(device.reservations, []);
});

test('a pending legacy write blocks scoped writes on a vulnerable Agent and an ambiguous reply remains pending', async () => {
  const old = legacyBotDevice({ pendingOverlay: true });
  const scoped = { ...legacyBotTurn, payload: { ...legacyBotTurn.payload, taskAgentRuntime: {
    ...legacyBotTurn.payload.taskAgentRuntime, chatScoped: true,
  } } };
  const conflict = await old.api.dispatchAction('agent', scoped);
  assert.equal(conflict.notDispatched, true);
  assert.equal(conflict.body.code, 'BOT_TASK_OVERLAY_CONFLICT');
  assert.deepEqual(old.sent().map(({ type }) => type), ['aiagent-capabilities']);
  assert.deepEqual(old.overlayQueries[1].params, ['agent', 'task']);
  assert.match(old.overlayQueries[1].sql, /dispatching.*unknown.*response_status = 504/s);

  const done = legacyBotDevice({ providerReply: { ok: false, status: 503, text: '{"error":"proxy timeout"}' } });
  const uncertain = await done.api.dispatchAction('agent', legacyBotTurn, legacyBotDispatch);
  assert.equal(uncertain.status, 504);
  assert.equal(uncertain.notDispatched, undefined);
  assert.equal(done.reservations.length, 1);
});

function pinnedBot(overrides = {}) {
  const chat = { chat_id: 'chat', task_id: 'task', chat_kind: 'agent-chat', owner_sso_id: 'owner', provider: 'codex', session_id: null,
    ...overrides.chat };
  const ref = { task_id: chat.task_id, source: 'bot', agent_config_id: 60, agent_legacy_id: 12, agent_scope: 'team', agent_team_id: 8,
    agent_revision_at_create: 3, source_message_id: '7' };
  const configuration = { globalId: 60, revision: 3, defaultProvider: 'pi', scope: 'team', unifiedVersion: 'agent:3', name: 'Scope A',
    agentsMd: '# Team playbook', skills: [], files: [{ path: 'wiki/example.bin', content: 'AP8=', encoding: 'base64' }], ...overrides.configuration };
  const action = { type: 'task-chat-send-codex', payload: { chatId: chat.chat_id, taskId: chat.task_id, resume: false,
    text: 'Actual message', requirementSystemPrompt: 'untrusted system', taskAgentRuntime: { agentConfigId: 999 } } };
  const first = { actionId: 'initial-action', botAgentFirstTurn: { botId: 5, messageId: 7,
    systemPromptPrefix: 'trusted prefix', systemPromptSuffix: 'trusted group history' } };
  const source = { owner_sso_id: chat.owner_sso_id, owner_open_id: 'owner-open', sender_kind: 'user', sender_sso_id: 'sender',
    sender_open_id: 'sender-open', requirement_id: 16, allow_group_mentions_from_others: 1, allow_cross_team_group_mentions: 0,
    ...overrides.origin };
  const checks = [];
  const configs = [];
  const agents = load('module/tasks/agent-chats.ts', {
    'server-only': {}, 'node:crypto': { randomUUID, createHash }, '../auth/user-settings': {}, '../agents/registry': {}, './registry': {},
    '../auth/users': { getUserBySsoId: async (ssoId) => ssoId === overrides.missingUser ? null
      : { sso_id: ssoId, email: `${ssoId}@example.test` } },
    '../agent-configs/access': { requireTeamAgentAccess: async (actor, teamId) => {
      checks.push([actor.ssoId, teamId]);
      const role = actor.ssoId === 'sender' ? overrides.senderRole ?? 'member' : overrides.ownerRole ?? 'member';
      if (role === 'nonmember') throw new Error('团队不存在或无权访问');
      return role;
    } },
    '../agent-configs/store': { readConfig: async (actor, owner, id) => {
      configs.push([actor.ssoId, owner, id]);
      return configuration;
    } },
    '../agent-configs/storage': { ensureUnifiedAgentStorage: async () => {} },
    '../agent-configs/files': { UserAgentConfigError: Error }, '../rds/schema': {}, '../rds': {},
    '../../app/lib/agentAssets': agentAssets, './providers': providers,
  });
  const states = { initial: 0, resume: 0, deletedBotReceipt: 0 };
  const native = load('module/tasks/bot-agent-chat-turn.ts', {
    'server-only': {}, './agent-chats': agents, './providers': providers,
    '../auth/users': { getUserBySsoId: async (id) => ({ sso_id: id, email: `${id}@example.test` }) },
    '../rds/schema': { digitalEmployeesSchemaAvailable: async () => overrides.digitalSchema !== false },
    '../rds': { queryOneWeaconRow: async (sql, args) => {
      if (sql.includes('LEFT JOIN weacon_action_dispatches dispatch')) {
        states.resume++;
        assert.deepEqual(args, [chat.task_id, chat.provider, chat.chat_id]);
        assert.match(sql, /message\.status = 'succeeded'/);
        assert.match(sql, /dispatch\.status IN \('accepted', 'done', 'chat-done'\)/);
        assert.match(sql, /dispatch\.response_status BETWEEN 200 AND 299 AND .*dispatch\.response_body/);
        const evidence = overrides.resumeEvidence ?? {};
        const confirmed = evidence.messageStatus === 'succeeded' || ['accepted', 'done', 'chat-done'].includes(evidence.actionStatus)
          || (evidence.responseStatus >= 200 && evidence.responseStatus < 300 && evidence.body?.ok === true);
        return confirmed ? { id: 7 } : null;
      }
      if (sql.includes('NOT EXISTS (SELECT 1 FROM weacon_user_bots bot')) {
        states.deletedBotReceipt++;
        assert.deepEqual(args, [chat.task_id, chat.chat_id, 'task-chat-send-codex', chat.provider]);
        assert.match(sql, /'\$\.origin'\)\) = 'user_bot'/);
        assert.match(sql, /'\$\.chatId'\)\) = origin\.chat_id/);
        assert.match(sql, /'\$\.taskId'\)\) = task\.task_id/);
        assert.match(sql, /'\$\.operation'\) IS NULL/);
        return overrides.deletedBotReceipt ? { action_id: 'initial-action' } : null;
      }
      states.initial++;
      assert.match(sql, /message\.action_id = \?/);
      assert.match(sql, /AND message\.status = 'dispatching'/);
      if (overrides.digitalSchema === false) {
        assert.match(sql, /NULL AS digital_employee_json/);
        assert.doesNotMatch(sql, /message\.digital_employee_json/);
      } else assert.match(sql, /message\.digital_employee_json/);
      assert.deepEqual(args, [chat.chat_id, 5, 7, 'initial-action', chat.task_id, chat.provider, chat.owner_sso_id]);
      return overrides.unlinked ? null : source;
    } },
    '../teams': { resolveRequirementForTask: async (requirementId, actors) => {
      const actor = source.allow_group_mentions_from_others && source.allow_cross_team_group_mentions
        ? 'owner' : source.sender_sso_id ?? 'owner';
      assert.deepEqual([requirementId, actors], [16, [actor, `${actor}@example.test`]]);
      return { team_id: overrides.groupTeam ?? 9 };
    } },
    '../user-bot-gateway/digital-employees': {},
  });
  const f = direct({ agentChat: true, modules: {
    '../tasks/registry': { getChatById: async () => chat, getTaskForChatOwner: async () => ({ task_id: chat.task_id, agent_id: 'agent' }) },
    '../tasks/agent-chats': { readAgentChatRef: async () => ref, prepareBoundAgentTurn: () => assert.fail('live Agent resolution for a pinned Bot') },
    '../tasks/providers': providers, '../tasks/bot-agent-chat-turn': native,
  }, request: async ({ type }) => ({ ok: true, status: 200, text: JSON.stringify(type === 'aiagent-capabilities'
    ? { ok: true, result: { agentChat: 1, agentAssets: 1, agentChatPreservesTaskOverlay: 1, providers: { codex: { available: true } } } } : { ok: true }) }) });
  return { ...f, action, first, configuration, checks, configs, states };
}

test('common Bot Agent dispatch uses the durable ref and preserves system context and the configured provider', async () => {
  const f = pinnedBot();
  assert.equal((await f.api.dispatchAction('agent', f.action, f.first)).ok, true);
  assert.deepEqual(f.sent().map(({ type }) => type), ['aiagent-capabilities', 'task-chat-send-codex']);
  assert.deepEqual(f.checks, [['sender', 8], ['owner', 8]]);
  assert.deepEqual(f.configs, [['owner', { type: 'team', teamId: 8 }, 12]]);
  const [{ payload }] = f.sent().slice(1);
  assert.equal(payload.text, 'Actual message');
  assert.equal(payload.taskAgentRuntime.agentConfigId, 60);
  assert.deepEqual(payload.taskAgentRuntime.files, f.configuration.files);
  assert.equal(payload.taskAgentRuntime.chatScoped, true);
  assert.match(payload.requirementSystemPrompt, /^trusted prefix\n\n<bound-user-agent.*\n# Team playbook\n<\/bound-user-agent>\n完整 Agent 资产位于/);
  assert.ok(payload.requirementSystemPrompt.includes(`/agent-runtime/chats/chat/${payload.taskAgentRuntime.revision}/files`));
  assert.match(payload.requirementSystemPrompt, /\n\ntrusted group history$/);
  assert.doesNotMatch(payload.requirementSystemPrompt, /untrusted system/);
});

test('Bot Agent first turn permits a cross-team member only with both group switches enabled', async () => {
  for (const [others, crossTeam, error] of [
    [1, 1, null],
    [1, 0, /团队不存在或无权访问/],
    [0, 1, /未允许当前发起人/],
  ]) {
    const f = pinnedBot({ senderRole: 'nonmember',
      origin: { allow_group_mentions_from_others: others, allow_cross_team_group_mentions: crossTeam } });
    const result = await f.api.dispatchAction('agent', f.action, f.first);
    if (error) {
      assert.equal(result.notDispatched, true);
      assert.match(result.body.error, error);
      assert.deepEqual(f.sent(), []);
      continue;
    }
    assert.equal(result.ok, true);
    assert.deepEqual(f.checks, [['owner', 8]]);
    assert.deepEqual(f.configs, [['owner', { type: 'team', teamId: 8 }, 12]]);
    assert.equal(f.sent()[1].payload.taskAgentRuntime.agentConfigId, 60);
  }
});

test('Bot Agent first turn fails closed for a changed revision, unauthorized actor, and missing source', async () => {
  for (const [overrides, error] of [
    [{ configuration: { revision: 4 } }, /版本已变化/],
    [{ senderRole: 'observer' }, /观察者/],
    [{ unlinked: true }, /消息或群聊绑定已失效/],
    [{ origin: { sender_kind: 'app', sender_sso_id: null, allow_cross_team_group_mentions: 1 } }, /已注册的 Weacon 用户发起/],
    [{ missingUser: 'sender', origin: { allow_cross_team_group_mentions: 1 } }, /无法核验/],
    [{ ownerRole: 'nonmember', origin: { allow_cross_team_group_mentions: 1 } }, /团队不存在或无权访问/],
  ]) {
    const f = pinnedBot(overrides);
    const result = await f.api.dispatchAction('agent', f.action, f.first);
    assert.equal(result.notDispatched, true);
    assert.match(result.body.error, error);
    assert.deepEqual(f.sent(), []);
  }
  const f = pinnedBot();
  const forged = await f.api.dispatchAction('agent', { ...f.action, payload: { ...f.action.payload, botAgentFirstTurn: f.first.botAgentFirstTurn } });
  assert.equal(forged.notDispatched, true);
  assert.match(forged.body.error, /飞书中发起首轮/);
  assert.deepEqual(f.sent(), []);
});

test('an ordinary Bot Agent first turn can dispatch when optional migration 066 is absent', async () => {
  const f = pinnedBot({ digitalSchema: false });
  assert.equal((await f.api.dispatchAction('agent', f.action, f.first)).ok, true);
  assert.deepEqual(f.checks, [['sender', 8], ['owner', 8]]);
  assert.deepEqual(f.sent().map(({ type }) => type), ['aiagent-capabilities', 'task-chat-send-codex']);
});

test('Bot Agent resume requires positive first-dispatch evidence rather than a reserved ID or running inbox', async () => {
  for (const [resumeEvidence, accepted] of [
    [{ messageStatus: 'processing' }, false],
    [{ messageStatus: 'running', actionStatus: 'unknown', responseStatus: 504 }, false],
    [{ messageStatus: 'failed', actionStatus: 'failed', responseStatus: 200, body: { ok: false } }, false],
    [{ messageStatus: 'running', actionStatus: 'accepted', responseStatus: 200, body: { ok: true } }, true],
    [{ messageStatus: 'failed', actionStatus: 'chat-failed', responseStatus: 200, body: { ok: true } }, true],
    [{ messageStatus: 'succeeded', actionStatus: 'done', responseStatus: 504 }, true],
    [{ messageStatus: 'succeeded', actionStatus: 'failed', responseStatus: 504 }, true],
  ]) {
    const f = pinnedBot({ chat: { session_id: 'native' }, resumeEvidence, configuration: { revision: 4 } });
    const resume = { ...f.action, payload: { ...f.action.payload, resume: true, sessionId: 'native' } };
    const result = await f.api.dispatchAction('agent', resume);
    assert.equal(result.ok, accepted);
    assert.equal(f.states.resume, 1);
    assert.equal(f.states.initial, 0);
    assert.deepEqual(f.configs, []);
    if (!accepted) {
      assert.match(result.body.error, /首轮尚未确认启动/);
      assert.deepEqual(f.sent(), []);
    } else {
      assert.equal(f.sent().length, 1);
      assert.equal(f.sent()[0].payload.taskAgentRuntime, undefined);
    }
  }
});

test('a started Chat can resume with its original Bot dispatch receipt after the Bot is deleted', async () => {
  const f = pinnedBot({ chat: { session_id: 'native' }, deletedBotReceipt: true });
  const resume = { ...f.action, payload: { ...f.action.payload, resume: true, sessionId: 'native' } };
  assert.equal((await f.api.dispatchAction('agent', resume)).ok, true);
  assert.equal(f.states.deletedBotReceipt, 1);
  assert.deepEqual(f.configs, []);
  assert.equal(f.sent()[0].payload.taskAgentRuntime, undefined);
});
