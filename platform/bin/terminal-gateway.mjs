#!/usr/bin/env node
import http from 'node:http';
import jwt from 'jsonwebtoken';
import { WebSocket, WebSocketServer } from 'ws';

const embedded = process.env.WEACON_EMBED_GATEWAYS === '1';
const port = Number(process.env.WEACON_TERMINAL_GATEWAY_PORT);
const host = process.env.WEACON_TERMINAL_GATEWAY_HOST || '127.0.0.1';
const secret = String(process.env.WEACON_SESSION_SECRET || '').trim();
const MAX_CONNECTIONS = 64;
const MAX_BUFFERED_BYTES = 1024 * 1024;
const MAX_PENDING_MESSAGES = 8;
const MAX_CLOSE_REASON_BYTES = 123;
const connections = new Set();

if (!process.env.WEACON_SESSION_SECRET?.trim()) throw new Error('WEACON_SESSION_SECRET is required');
if (!embedded && (!Number.isInteger(port) || port < 1 || port > 65535)) throw new Error('invalid WEACON_TERMINAL_GATEWAY_PORT');

function reject(socket, status, message) {
  socket.write(`HTTP/1.1 ${status} ${message}\r\nConnection: close\r\n\r\n`);
  socket.destroy();
}

function sendableCloseCode(code) {
  return (
    (code >= 1000 && code <= 1014 && ![1004, 1005, 1006].includes(code))
    || (code >= 3000 && code <= 4999)
  );
}

function closeReason(value, fallback = '') {
  let reason = String(value ?? '');
  if (!reason) reason = fallback;
  while (Buffer.byteLength(reason, 'utf8') > MAX_CLOSE_REASON_BYTES) reason = reason.slice(0, -1);
  return reason;
}

function closeBrowser(browser, code, reason, fallbackReason = '') {
  if (browser.readyState !== WebSocket.OPEN) return;
  const safeCode = sendableCloseCode(code) ? code : 1011;
  const safeReason = closeReason(reason, safeCode === code ? fallbackReason : 'agent terminal unavailable');
  try {
    browser.close(safeCode, safeReason);
  } catch {
    // A malformed peer close frame must only end this attachment, never the gateway process.
    browser.terminate();
  }
}

function bearerProtocol(request) {
  const protocols = String(request.headers['sec-websocket-protocol'] || '')
    .split(',')
    .map((value) => value.trim());
  const bearer = protocols.find((value) => value.startsWith('bearer.'));
  return bearer ? bearer.slice('bearer.'.length) : '';
}

function verifyClaims(request) {
  const token = bearerProtocol(request);
  if (!token) throw new Error('missing gateway token');
  const claims = jwt.verify(token, secret, {
    algorithms: ['HS256'],
    audience: 'weacon-terminal-gateway',
    issuer: 'weacon-platform',
  });
  if (!claims || typeof claims === 'string') throw new Error('invalid gateway token');
  if (
    typeof claims.agentHost !== 'string'
    || !Number.isInteger(claims.agentPort)
    || claims.agentPort < 1
    || claims.agentPort > 65535
    || typeof claims.agentTicket !== 'string'
  ) {
    throw new Error('invalid gateway claims');
  }
  return claims;
}

const server = http.createServer((request, response) => {
  if (request.url === '/health' || request.url === '/healthz') {
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ ok: true, role: 'weacon-terminal-gateway', connections: connections.size }));
    return;
  }
  response.writeHead(404);
  response.end();
});
const webSockets = new WebSocketServer({
  noServer: true,
  maxPayload: 1024 * 1024,
  handleProtocols: (protocols) => protocols.has('weacon-terminal') ? 'weacon-terminal' : false,
});

server.on('upgrade', (request, socket, head) => {
  const pathname = new URL(request.url || '/', 'http://gateway.local').pathname;
  if (!pathname.endsWith('/terminal-ws')) {
    reject(socket, 404, 'Not Found');
    return;
  }
  if (connections.size >= MAX_CONNECTIONS) {
    reject(socket, 503, 'Terminal Capacity Reached');
    return;
  }
  let claims;
  try {
    claims = verifyClaims(request);
  } catch {
    reject(socket, 401, 'Unauthorized');
    return;
  }
  webSockets.handleUpgrade(request, socket, head, (browser) => {
    webSockets.emit('connection', browser, claims);
  });
});

webSockets.on('connection', (browser, claims) => {
  connections.add(browser);
  const agentUrl = `ws://${claims.agentHost}:${claims.agentPort}/terminal?ticket=${encodeURIComponent(claims.agentTicket)}`;
  const agent = new WebSocket(agentUrl, { maxPayload: 1024 * 1024, handshakeTimeout: 10_000 });
  let agentReady = false;
  const pending = [];

  browser.on('message', (data, binary) => {
    if (agent.bufferedAmount >= MAX_BUFFERED_BYTES) {
      browser.close(1013, 'agent backpressure limit reached');
      agent.close();
      return;
    }
    if (agentReady && agent.readyState === WebSocket.OPEN) agent.send(data, { binary });
    else if (pending.length < MAX_PENDING_MESSAGES) pending.push([data, binary]);
    else closeBrowser(browser, 1013, 'terminal input queue full');
  });
  agent.on('open', () => {
    agentReady = true;
    for (const [data, binary] of pending.splice(0)) agent.send(data, { binary });
  });
  agent.on('message', (data, binary) => {
    if (browser.bufferedAmount >= MAX_BUFFERED_BYTES) {
      closeBrowser(browser, 1013, 'browser backpressure limit reached');
      agent.close();
      return;
    }
    if (browser.readyState === WebSocket.OPEN) browser.send(data, { binary });
  });
  agent.on('close', (code, reason) => {
    closeBrowser(browser, code, reason, 'agent terminal disconnected');
  });
  agent.on('error', () => {
    closeBrowser(browser, 1011, 'agent terminal unavailable');
  });
  browser.on('close', () => {
    connections.delete(browser);
    if (agent.readyState === WebSocket.OPEN || agent.readyState === WebSocket.CONNECTING) agent.close();
  });
  browser.on('error', () => agent.close());
});

const heartbeat = setInterval(() => {
  for (const browser of connections) {
    if (browser.isAlive === false) {
      browser.terminate();
      continue;
    }
    browser.isAlive = false;
    browser.ping();
  }
}, 30_000);
heartbeat.unref();
webSockets.on('connection', (socket) => {
  socket.isAlive = true;
  socket.on('pong', () => {
    socket.isAlive = true;
  });
});

function shutdown() {
  clearInterval(heartbeat);
  for (const socket of connections) socket.close(1012, 'gateway restart');
  webSockets.close(() => server.close(() => process.exit(0)));
  setTimeout(() => process.exit(1), 5_000).unref();
}
export { server };
if (!embedded) {
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
  server.listen(port, host, () => console.log(`[weacon-terminal-gateway] listening on ${host}:${port}`));
}
