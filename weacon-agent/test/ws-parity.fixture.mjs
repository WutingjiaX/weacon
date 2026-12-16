import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import ts from 'typescript';

export const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
export async function until(predicate, timeout = 6000) {
  const end = Date.now() + timeout;
  while (!await predicate()) { if (Date.now() > end) throw new Error('condition timed out'); await delay(20); }
}
export async function listen(server) {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve)); return server.address().port;
}
async function reserve() { const s = http.createServer(); const p = await listen(s); await new Promise((r) => s.close(r)); return p; }

export async function wsPlatform(t, agentId, rds, routes = {}) {
  const actions = new Map();
  const callbacks = [];
  const requests = [];
  const snapshots = [];
  const writes = [];
  const failures = [];
  let connection;
  let sequence = 0;
  let dropResult = false;
  let resultSeen = false;
  let callbackUnavailable = false;
  let authUnavailable = false;
  const execute = async (sql, args) => {
    writes.push({ sql, args });
    if (sql.includes('INSERT IGNORE INTO weacon_ws_actions')) {
      if (!actions.has(args[0])) actions.set(args[0], { action_id: args[0], agent_id: args[1], action_type: args[2],
        request_payload: args[3] === null ? null : JSON.parse(args[3]), status: 'queued', delivery_seq: ++sequence,
        expires_at: new Date(Date.now() + args[4] * 1000).toISOString() });
    } else if (sql.includes('UPDATE weacon_ws_actions SET status = IF')) {
      const row = actions.get(args[1]); if (row) { if (row.status === 'queued') row.status = 'delivered'; row.deliveredAt = Date.now(); }
    } else if (sql.includes('UPDATE weacon_ws_actions SET status = ?')) {
      const row = actions.get(sql.includes('response_status') ? args[5] : args[2]);
      if (row) {
        row.status = args[0];
        if (sql.includes('response_status')) { row.response_status = args[1]; row.response_body = JSON.parse(args[2]); }
      }
    }
    return { affectedRows: 1 };
  };
  const modules = {
    'server-only': {}, '../rds': { executeWeacon: execute,
      queryOneWeaconRow: async (sql, args) => {
        if (sql.includes('FROM weacon_ws_connections')) return connection ? { connection_id: connection } : null;
        if (sql.includes('FROM weacon_ws_actions')) return actions.get(sql.includes('WHERE agent_id') ? args[1] : args[0]) ?? null;
        throw new Error(`unexpected query ${sql}`);
      },
      queryWeaconRows: async () => [...actions.values()].filter((row) => ['queued', 'delivered'].includes(row.status)
        && Date.parse(row.expires_at) > Date.now() && (!row.deliveredAt || Date.now() - row.deliveredAt >= 2000)),
    }, '../rds/schema': { ensureAgentWsSchema: async () => {}, ensureAgentRuntimeSnapshotSchema: async () => {} },
    './session-chunk-retention': { isTransientSessionResult: () => false,
      sessionChunkRetention: { record: async () => null }, releaseSessionChunk: async () => {} },
  };
  if (rds) modules['../rds'] = rds;
  const service = {};
  const source = fs.readFileSync(new URL('../../platform/module/agents/ws-channel.ts', import.meta.url), 'utf8');
  new Function('exports', 'require', ts.transpileModule(source, { compilerOptions: {
    module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022,
  } }).outputText)(service, (name) => { assert.ok(Object.hasOwn(modules, name), name); return modules[name]; });
  const platform = http.createServer(async (req, res) => {
    const chunks = []; for await (const chunk of req) chunks.push(chunk);
    const raw = Buffer.concat(chunks).toString();
    const body = raw ? JSON.parse(raw) : {};
    requests.push({ url: req.url, body, auth: req.headers.authorization });
    const reply = (value, status = 200) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(value)); };
    try {
      if (req.url.endsWith('/api/agents/ws-gateway')) {
        if (routes.gateway) {
          const response = await routes.gateway(new Request('http://127.0.0.1' + req.url,
            { method: 'POST', headers: req.headers, body: raw }));
          if (body.operation === 'report' && response.ok) snapshots.push(body.snapshot);
          reply(await response.json(), response.status);
          return;
        }
        assert.equal(req.headers.authorization, 'Bearer ws-test-secret');
        if (body.operation === 'authenticate') {
          if (authUnavailable) { reply({ ok: false, error: '临时不可用'.repeat(100) }, 503); return; }
          if (body.auth !== 'binding') { reply({ ok: false }, 401); return; }
          connection = randomUUID();
          if (rds) {
            await service.registerWsAgent({ agentId: body.agentId, ownerSsoId: 'test-owner', instanceId: body.instanceId, hostname: body.hostname, version: body.version });
            await service.connectWsAgent({ agentId: body.agentId, connectionId: connection, instanceId: body.instanceId, gatewayNodeId: 'test-gateway' });
          }
          reply({ ok: true, connectionId: connection }); return;
        }
        if (body.connectionId !== connection) { reply({ ok: false }, 409); return; }
        if (body.operation === 'pull') { reply({ ok: true, actions: await service.pullWsActions(body.agentId, connection) }); return; }
        if (body.operation === 'event') {
          if (body.type === 'result') { resultSeen = true; if (dropResult) { dropResult = false; reply({ ok: false }, 503); return; } }
          if (body.type === 'accepted') await delay(25); // Expose out-of-order gateway handlers.
          reply({ ok: await service.recordWsActionEvent(body) }); return;
        }
        if (body.operation === 'report') {
          await service.reportWsAgent(body.agentId, connection, body.snapshot);
          snapshots.push(body.snapshot); reply({ ok: true }); return;
        }
        if (body.operation === 'disconnect') { if (rds) await service.disconnectWsAgent(body.agentId, connection, 'test disconnect'); connection = undefined; reply({ ok: true }); return; }
        reply({ ok: true }); return;
      }
      if (req.url.endsWith('/api/agents/ws-callback')) {
        if (callbackUnavailable) { reply({ ok: false }, 503); return; }
        callbacks.push(body); reply({ ok: true }); return;
      }
      if (req.url.endsWith('/api/agents/chats/operations')) { reply({ ok: true, status: 'idle', chatId: body.chatId }); return; }
      if (req.url.endsWith('/status')) { reply({ ok: true, chatId: req.url.split('/').at(-2), status: body.status }); return; }
      if (req.url.split('?')[0].endsWith('/api/agents/scheduled-tasks')) { reply({ ok: true, schedules: [] }); return; }
      if (req.url.endsWith('/api/agents/bot-setting')) { reply({ ok: true, provisioning: { status: 'complete' } }); return; }
      if (req.url.endsWith('/api/agents/codex-api-config')) {
        reply({ ok: true, apiKey: 'test-only', baseUrl: 'http://127.0.0.1/provider', models: [], model: body.binding.modelId, sessionId: body.chatId }); return;
      }
      reply({ ok: false, error: 'unexpected test API' }, 404);
    } catch (error) { failures.push({ operation: body.operation, error: String(error) }); reply({ ok: false, error: String(error) }, 500); }
  });
  const platformPort = await listen(platform);
  const gatewayPort = await reserve();
  let child;
  let output = '';
  const startGateway = async () => {
    child = spawn(process.execPath, ['bin/agent-channel-gateway.mjs'], {
      cwd: new URL('../../platform/', import.meta.url), stdio: ['ignore', 'pipe', 'pipe'], env: {
        ...process.env, WEACON_AGENT_WS_GATEWAY_PORT: String(gatewayPort), WEACON_AGENT_WS_GATEWAY_HOST: '127.0.0.1',
        WEACON_AGENT_WS_PLATFORM_URL: `http://127.0.0.1:${platformPort}/weacon`, WEACON_SESSION_SECRET: 'ws-test-secret',
        WEACON_PLATFORM_RUNTIME_STATE: '', WEACON_AGENT_WS_GATEWAY_SECRET: 'ws-test-secret',
      },
    });
    child.stdout.on('data', (data) => { output += data; }); child.stderr.on('data', (data) => { output += data; });
    await until(async () => { try { return (await fetch(`http://127.0.0.1:${gatewayPort}/health`)).ok; } catch { return false; } });
  };
  const stopGateway = async () => {
    if (child.exitCode !== null) return;
    const exited = new Promise((r) => child.once('exit', r)); child.kill('SIGTERM'); await exited;
  };
  let closed = false;
  const close = async () => { if (closed) return; closed = true; await stopGateway(); platform.closeAllConnections(); await new Promise((r) => platform.close(r)); };
  t.after(close);
  await startGateway();
  return { service, actions, callbacks, requests, snapshots, writes, failures, gatewayPort,
    platformUrl: `http://127.0.0.1:${platformPort}/weacon`, channelUrl: `http://127.0.0.1:${gatewayPort}/weacon`,
    startGateway, stopGateway, close, output: () => output,
    dropNextResult: () => { dropResult = true; resultSeen = false; }, resultSeen: () => resultSeen,
    authUnavailable: (value) => { authUnavailable = value; },
    callbackUnavailable: (value) => { callbackUnavailable = value; },
    dispatch: (type, payload, timeoutMs = 6000, actionId = randomUUID()) => service.dispatchWsAction(agentId, { type, payload }, { actionId, timeoutMs, persist: false }),
  };
}
