#!/usr/bin/env node
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import { WebSocket, WebSocketServer } from 'ws';
import { createWsWire } from './agent-channel-wire.mjs';
import { createAgentChannelTerminals } from './agent-channel-terminals.mjs';

const embedded = process.env.WEACON_EMBED_GATEWAYS === '1';
const port = Number(process.env.WEACON_AGENT_WS_GATEWAY_PORT);
const host = process.env.WEACON_AGENT_WS_GATEWAY_HOST || '127.0.0.1';
const platformUrl = String(process.env.WEACON_AGENT_WS_PLATFORM_URL || '').replace(/\/+$/, '');
const secret = String(process.env.WEACON_AGENT_WS_GATEWAY_SECRET || process.env.WEACON_SESSION_SECRET || '').trim();
const gatewayNodeId = `${process.env.WEACON_RELEASE_ID || 'dev'}:${process.pid}:${crypto.randomUUID()}`;
const releaseId = process.env.WEACON_RELEASE_ID || 'dev';
const runtimeState = process.env.WEACON_PLATFORM_RUNTIME_STATE || '';
const sockets = new Map();

if (!process.env.WEACON_SESSION_SECRET?.trim()) throw new Error('WEACON_SESSION_SECRET is required');
if (!embedded && (!Number.isInteger(port) || port < 1 || port > 65535)) throw new Error('invalid WEACON_AGENT_WS_GATEWAY_PORT');
if (!platformUrl) throw new Error('WEACON_AGENT_WS_PLATFORM_URL is required');
if (!secret) throw new Error('WEACON_AGENT_WS_GATEWAY_SECRET or WEACON_SESSION_SECRET is required');

async function platform(operation, body) {
  const response = await fetch(`${platformUrl}/api/agents/ws-gateway`, {
    method: 'POST',
    headers: { authorization: `Bearer ${secret}`, 'content-type': 'application/json' },
    body: JSON.stringify({ operation, ...body }),
    signal: AbortSignal.timeout(10_000),
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok || result.ok !== true) {
    const error = new Error(result.error || `Platform returned HTTP ${response.status}`);
    error.status = response.status; throw error;
  }
  return result;
}

async function callback(body) {
  const response = await fetch(`${platformUrl}/api/agents/ws-callback`, {
    method: 'POST',
    headers: { authorization: `Bearer ${secret}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) throw new Error(`Callback ingest returned HTTP ${response.status}`);
}

function header(request, name) {
  const value = request.headers[name];
  return Array.isArray(value) ? value[0] : String(value || '').trim();
}

function closeChannel(socket, code, reason) {
  let text = String(reason);
  while (Buffer.byteLength(text) > 123) text = text.slice(0, -1);
  try { socket.close(code, text); } catch { socket.terminate(); }
}

function send(socket, message) {
  if (socket.readyState !== WebSocket.OPEN) return;
  if (socket.bufferedAmount >= 16 * 1024 * 1024) { closeChannel(socket, 1013, 'agent channel backpressure limit reached'); return; }
  try { socket.wire.send(message); } catch { socket.terminate(); }
}

const terminals = createAgentChannelTerminals({ sockets, send, sessionSecret: String(process.env.WEACON_SESSION_SECRET || '').trim() });

const server = http.createServer((request, response) => {
  if (request.url === '/health' || request.url === '/healthz') {
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ ok: true, role: 'weacon-agent-channel-gateway', connections: sockets.size }));
    return;
  }
  response.writeHead(404);
  response.end();
});
const webSockets = new WebSocketServer({
  noServer: true,
  maxPayload: 16 * 1024 * 1024,
  handleProtocols: (protocols) => protocols.has('weacon-agent-channel-v1') ? 'weacon-agent-channel-v1' : false,
});

server.on('upgrade', (request, socket, head) => {
  const pathname = new URL(request.url || '/', 'http://gateway.local').pathname;
  if (!pathname.endsWith('/agent-channel-ws')) {
    socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
    socket.destroy();
    return;
  }
  if (String(request.headers['sec-websocket-protocol'] || '').split(',').some((item) => item.trim() === 'weacon-terminal')) {
    terminals.upgrade(request, socket, head); return;
  }
  webSockets.handleUpgrade(request, socket, head, (ws) => webSockets.emit('connection', ws, request));
});

webSockets.on('connection', async (socket, request) => {
  const authorization = header(request, 'authorization');
  const auth = authorization.replace(/^Bearer\s+/i, '');
  const agentId = header(request, 'x-weacon-agent-id');
  const instanceId = header(request, 'x-weacon-instance-id');
  const hostname = header(request, 'x-weacon-hostname');
  const version = header(request, 'x-weacon-agent-version');
  if (!auth || !agentId || !instanceId) {
    closeChannel(socket, 4003, 'missing agent credentials');
    return;
  }
  socket.wire = createWsWire(socket, header(request, 'x-weacon-chunked-messages') === '1');
  let connectionId = '';
  let pullTimer;
  let leaseTimer;
  let pulling = false;
  let closed = false;
  const actionEvents = new Map();
  socket.on('close', () => {
    closed = true;
    socket.wire.stop();
    if (pullTimer) clearInterval(pullTimer);
    if (leaseTimer) clearInterval(leaseTimer);
    terminals.detach(socket);
    if (sockets.get(agentId) === socket) sockets.delete(agentId);
    if (connectionId) void platform('disconnect', { agentId, connectionId, reason: 'socket closed' }).catch(() => undefined);
  });
  socket.on('error', () => socket.terminate());
  try {
    const result = await platform('authenticate', {
      auth, agentId, instanceId, hostname, version, gatewayNodeId,
      ip: request.socket.remoteAddress,
    });
    connectionId = result.connectionId;
    if (closed || socket.readyState !== WebSocket.OPEN) {
      await platform('disconnect', { agentId, connectionId, reason: 'closed during authentication' }); return;
    }
    socket.connectionId = connectionId;
    socket.terminalBridge = header(request, 'x-weacon-terminal-bridge') === '1';
    const previous = sockets.get(agentId);
    if (previous && previous !== socket) closeChannel(previous, 4001, 'superseded');
    sockets.set(agentId, socket);
    socket.isAlive = true;
    socket.on('pong', () => { socket.isAlive = true; });

    const pull = async () => {
      if (pulling || socket.readyState !== WebSocket.OPEN) return;
      pulling = true;
      try {
        const pulled = await platform('pull', { agentId, connectionId });
        for (const action of pulled.actions || []) {
          send(socket, {
            version: 1,
            type: 'action',
            connectionId,
            payload: {
              actionId: action.action_id,
              deliverySeq: action.delivery_seq,
              actionType: action.action_type,
              request: action.request_payload,
              expiresAt: action.expires_at,
            },
          });
        }
      } catch (error) {
        closeChannel(socket, 4001, error.message || error);
      } finally {
        pulling = false;
      }
    };
    pullTimer = setInterval(() => void pull(), 250);
    pullTimer.unref();
    leaseTimer = setInterval(() => void platform('heartbeat', { agentId, connectionId }).catch(() => closeChannel(socket, 4001, 'connection lease lost')), 10_000);
    leaseTimer.unref();
  } catch (error) {
    closeChannel(socket, [400, 401, 403].includes(error.status) ? 4003 : 1011, error.message || error);
    return;
  }

  socket.on('message', async (data) => {
    try {
      const decoded = socket.wire.decode(data.toString(), connectionId);
      if (!decoded) return;
      const message = JSON.parse(decoded);
      if (message.connectionId !== connectionId || !['action.accepted', 'action.running', 'action.result', 'agent.event', 'agent.report', 'terminal.ready', 'terminal.data', 'terminal.close'].includes(message.type)) {
        throw new Error('invalid WS message');
      }
      const payload = message.payload || {};
      if (sockets.get(agentId) !== socket) throw new Error('WS connection was superseded');
      if (message.type.startsWith('terminal.')) { terminals.handle(socket, message.type, payload); return; }
      if (message.type === 'agent.report') {
        await platform('report', { agentId, connectionId, snapshot: payload.snapshot });
        send(socket, { version: 1, type: 'agent.report-acked', connectionId, payload: { reportId: payload.reportId } });
        return;
      }
      if (message.type === 'agent.event') {
        // Fence callbacks as well as action results: a superseded socket must
        // never impersonate another agent or continue producing side effects.
        await platform('heartbeat', { agentId, connectionId });
        await callback({ ...payload, agentId });
        await platform('callback-recorded', {
          agentId,
          connectionId,
          eventId: payload.eventId,
          actionId: payload.actionId,
          eventType: payload.type,
          // The transport receipt must not archive chat/session content.
          payload: undefined,
        });
        send(socket, { version: 1, type: 'agent.event-acked', connectionId, payload: { eventId: payload.eventId } });
        return;
      }
      const type = message.type === 'action.accepted' ? 'accepted' : message.type === 'action.running' ? 'running' : 'result';
      // Keep each action's accepted/running/result writes ordered without
      // blocking callbacks which may dispatch another action before returning.
      const previous = actionEvents.get(payload.actionId) || Promise.resolve();
      const pending = previous.then(async () => {
        await platform('event', { agentId, connectionId, type,
          actionId: payload.actionId, deliverySeq: payload.deliverySeq, status: payload.status, body: payload.body });
        if (type === 'result') send(socket, { version: 1, type: 'action.result-acked', connectionId,
          payload: { actionId: payload.actionId, deliverySeq: payload.deliverySeq } });
      });
      actionEvents.set(payload.actionId, pending);
      try { await pending; }
      finally { if (actionEvents.get(payload.actionId) === pending) actionEvents.delete(payload.actionId); }
    } catch (error) {
      closeChannel(socket, 1008, error.message || error);
    }
  });
  send(socket, { version: 1, type: 'ready', connectionId, payload: { heartbeatIntervalMs: 15_000, runtimeReports: 1, terminalBridge: 1, chunkedMessages: 1 } });

});

const heartbeat = setInterval(() => {
  for (const socket of sockets.values()) {
    if (!socket.isAlive) socket.terminate();
    else {
      socket.isAlive = false;
      socket.ping();
    }
  }
}, 15_000);
heartbeat.unref();

let wasLive = false;
const releaseWatch = runtimeState ? setInterval(() => {
  try {
    const state = JSON.parse(fs.readFileSync(runtimeState, 'utf8'));
    const isLive = state.live?.id === releaseId;
    if (wasLive && !isLive) {
      for (const socket of sockets.values()) closeChannel(socket, 1012, 'platform release changed');
    }
    wasLive = isLive;
  } catch {
    // Deployment writes state atomically; transient read failures do not affect sockets.
  }
}, 1000) : undefined;
releaseWatch?.unref();

function shutdown() {
  clearInterval(heartbeat);
  terminals.stop();
  if (releaseWatch) clearInterval(releaseWatch);
  for (const socket of sockets.values()) closeChannel(socket, 1012, 'server restart');
  webSockets.close(() => server.close(() => process.exit(0)));
  setTimeout(() => process.exit(1), 5_000).unref();
}
export { server };
if (!embedded) {
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
  server.listen(port, host, () => console.log(`[weacon-agent-ws] listening on ${host}:${port}`));
}
