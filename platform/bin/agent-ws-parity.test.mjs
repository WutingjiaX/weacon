import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import ts from 'typescript';

function load(file, modules) {
  const exports = {};
  const source = readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
  new Function('exports', 'require', ts.transpileModule(source, { compilerOptions: {
    module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022,
  } }).outputText)(exports, (name) => {
    assert.ok(Object.hasOwn(modules, name), `unexpected import ${name}`); return modules[name];
  });
  return exports;
}
function fixture({ read = async () => ({ connection_id: 'connection' }), affected = 1 } = {}) {
  const writes = [];
  const api = load('module/agents/ws-channel.ts', {
    'server-only': {}, '../rds': {
      executeWeacon: async (sql, args) => { writes.push({ sql, args }); return { affectedRows: affected }; },
      queryOneWeaconRow: read, queryWeaconRows: async () => [],
    }, '../rds/schema': { ensureAgentWsSchema: async () => {}, ensureAgentRuntimeSnapshotSchema: async () => {} },
    './session-chunk-retention': { isTransientSessionResult: () => false,
      sessionChunkRetention: { record: async () => null }, releaseSessionChunk: async () => {} },
  });
  return { api, writes };
}
const snapshot = { ip: '10.0.0.12', port: 51888, instanceStartedAt: '2026-11-08T00:00:00Z', activeChatIds: ['chat', 'chat', 'child'] };

test('WS full runtime reports atomically renew the same snapshot fields as conventional reports', async () => {
  const f = fixture();
  assert.equal(await f.api.reportWsAgent('agent', 'connection', snapshot), true);
  const { sql, args } = f.writes[0];
  assert.equal(args[0], '["chat","child"]');
  assert.match(sql, /a\.runtime_report_at = CURRENT_TIMESTAMP\(3\)/);
  assert.match(sql, /a\.transport_mode = 'reverse-ws'/);
  assert.match(sql, /a\.instance_id = c\.instance_id AND c\.connection_id = \?/);
  assert.match(sql, /c\.status = 'connected'/);
  assert.match(sql, /c\.last_heartbeat_at > DATE_SUB/);
  assert.equal((sql.match(/\?/g) ?? []).length, args.length);
  assert.equal(args[1], snapshot.ip); assert.equal(args[2], snapshot.port);
  await f.api.reportWsAgent('agent', 'connection', { ...snapshot, activeChatIds: [] });
  assert.equal(f.writes[1].args[0], '[]');
  assert.equal(await fixture({ affected: 0 }).api.reportWsAgent('agent', 'stale', snapshot), false);
});

test('WS malformed reports never replace authoritative active chats', async () => {
  const f = fixture();
  for (const activeChatIds of [null, {}, 'chat', [''], [' '], [1], ['chat', null]]) {
    await assert.rejects(f.api.reportWsAgent('agent', 'connection', { ...snapshot, activeChatIds }), /invalid WS runtime/);
  }
  for (const patch of [{ port: 0 }, { port: 65536 }, { port: '51888' }, { ip: '' }, { instanceStartedAt: 'invalid' }]) {
    await assert.rejects(f.api.reportWsAgent('agent', 'connection', { ...snapshot, ...patch }), /invalid WS runtime/);
  }
  assert.equal(f.writes.length, 0);
});

test('WS synchronous callers get the actual result after accepted/running, never a transport 202', async () => {
  for (const type of ['file-read', 'terminal-ticket', 'task-git', 'chat-resource', 'chat-session-transfer', 'task-chat-send-codex']) {
    let reads = 0;
    const body = { ok: true, type, result: { ticket: 'ticket', content: 'hello' } };
    const f = fixture({ read: async (sql) => {
      if (sql.includes('weacon_ws_connections')) return { connection_id: 'connection' };
      return ++reads < 2 ? { status: 'running' } : { status: 'completed', response_status: 200, response_body: body };
    } });
    const result = await f.api.dispatchWsAction('agent', { type }, { actionId: `action-${type}`, timeoutMs: 2000, persist: true });
    assert.equal(result.status, 200); assert.deepEqual(result.body, body);
  }
});

test('WS timeout is unknown and does not cancel or report success for an executing action', async () => {
  const f = fixture({ read: async () => ({ status: 'running', connection_id: 'connection' }) });
  const result = await f.api.dispatchWsAction('agent', { type: 'file-read' }, { actionId: 'action', timeoutMs: 0, persist: true });
  assert.equal(result.ok, false); assert.equal(result.status, 504); assert.equal(result.notDispatched, undefined);
  assert.ok(f.writes.some(({ args }) => args[0] === 'unknown'));
  assert.ok(!f.writes.some(({ sql }) => /UPDATE weacon_ws_actions/.test(sql)));
});

test('WS duplicate ACKs and late results cannot regress terminal actions or completed callbacks', async () => {
  for (const status of ['completed', 'failed', 'expired']) for (const type of ['accepted', 'running', 'result']) {
    const f = fixture({ read: async () => ({ status }) });
    assert.equal(await f.api.recordWsActionEvent({ agentId: 'agent', connectionId: 'connection', actionId: 'action', deliverySeq: 1, type, status: 200 }), true);
    assert.ok(!f.writes.some(({ sql }) => /UPDATE weacon_(ws_actions|action_dispatches)/.test(sql)));
  }
  const f = fixture({ read: async () => ({ status: 'running' }) });
  assert.equal(await f.api.recordWsActionEvent({ agentId: 'agent', connectionId: 'connection', actionId: 'action', deliverySeq: 1, type: 'result', status: 200, body: { ok: true } }), true);
  const lifecycle = f.writes.find(({ sql }) => sql.includes('UPDATE weacon_action_dispatches'));
  assert.match(lifecycle.sql, /IF\(status IN \('dispatching','unknown'\), \?, status\)/);
});

function terminalFixture(transport) {
  const claims = [];
  const agent = { agent_id: 'agent', ip: '192.0.2.1', port: 51888, device_type: 'devbox', owner_sso_id: 'owner', transport_mode: transport };
  const modules = {
    'next/headers': { cookies: () => ({ get: () => ({ value: 'session' }) }) },
    'next/server': { NextResponse: { json: (body, options) => ({ body, status: options?.status ?? 200 }) } },
    '@/module/auth': { SESSION_COOKIE_NAME: 'session', parseSession: () => ({ ssoId: 'owner' }) },
    '@/module/agents/registry': { getAgent: async () => agent,
      dispatchAction: async () => ({ ok: true, body: { result: { ticket: 'ticket', shellId: 'default' } } }) },
    '@/module/agents/access': { requireDevboxUse: async () => agent },
    '@/module/tasks/registry': { getTaskForViewer: async () => ({ task_id: 'task', agent_id: 'agent' }) },
    '@/module/terminal/gateway-token': { signTerminalGatewayToken: (input) => { claims.push(input); return 'signed'; } }, ws: {},
  };
  return { modules, claims };
}

test('only WS terminals select the reverse gateway; conventional terminal endpoints and claims are unchanged', async () => {
  for (const transport of ['direct-http', 'reverse-ws']) for (const file of ['app/api/tasks/[taskId]/terminal/route.ts', 'app/api/agents/[id]/terminal/route.ts']) {
    const f = terminalFixture(transport);
    const route = load(file, f.modules);
    const result = await route.POST({ json: async () => ({ purpose: 'shell' }) }, { params: { taskId: 'task', id: 'agent' } });
    assert.equal(result.status, 200);
    assert.ok(result.body.endpoint.endsWith(transport === 'reverse-ws' ? '/agent-channel-ws' : '/terminal-ws'));
    assert.equal(f.claims[0].agentId, transport === 'reverse-ws' ? 'agent' : undefined);
    assert.equal(f.claims[0].transport, transport === 'reverse-ws' ? 'reverse-ws' : undefined);
    assert.equal(f.claims[0].agentHost, '192.0.2.1'); assert.equal(f.claims[0].agentPort, 51888);
  }
});

test('WS read failures stay unknown and acknowledged results repair an interrupted lifecycle write from stored data', async () => {
  const failedRead = fixture({ read: async (sql) => {
    if (sql.includes('weacon_ws_connections')) return { connection_id: 'connection' };
    throw new Error('RDS reply lost');
  } });
  const unknown = await failedRead.api.dispatchWsAction('agent', { type: 'file-read' }, { actionId: 'action', timeoutMs: 100, persist: true });
  assert.equal(unknown.status, 504); assert.equal(unknown.notDispatched, undefined);
  const saved = { ok: true, result: { content: 'authoritative' } };
  const f = fixture({ read: async () => ({ status: 'completed', response_status: 200, response_body: saved }) });
  assert.equal(await f.api.recordWsActionEvent({ agentId: 'agent', connectionId: 'connection', actionId: 'action', deliverySeq: 1,
    type: 'result', status: 410, body: { error: 'late discarded receipt' } }), true);
  const repaired = f.writes.find(({ sql }) => sql.includes('UPDATE weacon_action_dispatches'));
  assert.match(repaired.sql, /AND status IN \('dispatching','unknown'\)/);
  assert.equal(repaired.args[1], 200); assert.deepEqual(JSON.parse(repaired.args[2]), saved);
});
