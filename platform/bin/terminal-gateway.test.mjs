import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import http from 'node:http';
import test from 'node:test';
import jwt from 'jsonwebtoken';
import { WebSocket, WebSocketServer } from 'ws';

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve(server.address().port));
  });
}

function waitForMessage(socket) {
  return new Promise((resolve, reject) => {
    socket.once('message', (data) => resolve(data.toString()));
    socket.once('error', reject);
  });
}

function waitForClose(socket) {
  return new Promise((resolve, reject) => {
    socket.once('close', (code, reason) => resolve({ code, reason: reason.toString() }));
    socket.once('error', reject);
  });
}

function waitForHealth(port) {
  return new Promise((resolve, reject) => {
    const deadline = Date.now() + 5000;
    const poll = () => {
      http.get(`http://127.0.0.1:${port}/health`, (response) => {
        response.resume();
        if (response.statusCode === 200) resolve();
        else setTimeout(poll, 50);
      }).on('error', (error) => {
        if (Date.now() >= deadline) reject(error);
        else setTimeout(poll, 50);
      });
    };
    poll();
  });
}

test('same-origin terminal gateway verifies a short token and proxies websocket frames', async (t) => {
  const agentHttp = http.createServer();
  const agentWebSocket = new WebSocketServer({ noServer: true });
  let receivedTicket = '';
  agentHttp.on('upgrade', (request, socket, head) => {
    receivedTicket = new URL(request.url, 'http://agent.local').searchParams.get('ticket') ?? '';
    agentWebSocket.handleUpgrade(request, socket, head, (ws) => agentWebSocket.emit('connection', ws));
  });
  agentWebSocket.on('connection', (socket) => socket.on('message', (data) => socket.send(`agent:${data}`)));
  const agentPort = await listen(agentHttp);
  t.after(() => new Promise((resolve) => agentWebSocket.close(() => agentHttp.close(resolve))));

  const reservation = http.createServer();
  const gatewayPort = await listen(reservation);
  await new Promise((resolve) => reservation.close(resolve));
  const secret = 'terminal-gateway-test-secret';
  const gateway = spawn(process.execPath, ['bin/terminal-gateway.mjs'], {
    cwd: new URL('..', import.meta.url),
    stdio: 'ignore',
    env: {
      ...process.env,
      WEACON_SESSION_SECRET: secret,
      WEACON_TERMINAL_GATEWAY_PORT: String(gatewayPort),
      WEACON_TERMINAL_GATEWAY_HOST: '127.0.0.1',
    },
  });
  t.after(() => gateway.kill('SIGTERM'));
  await waitForHealth(gatewayPort);

  const token = jwt.sign({
    agentHost: '127.0.0.1',
    agentPort,
    agentTicket: 'one-time-agent-ticket',
    sessionId: 'session1234567890',
    taskId: 'task',
    ownerSsoId: 'owner',
  }, secret, {
    algorithm: 'HS256',
    audience: 'weacon-terminal-gateway',
    issuer: 'weacon-platform',
    expiresIn: 45,
  });
  const browser = new WebSocket(
    `ws://127.0.0.1:${gatewayPort}/devbox/terminal-ws`,
    ['weacon-terminal', `bearer.${token}`],
  );
  await new Promise((resolve, reject) => {
    browser.once('open', resolve);
    browser.once('error', reject);
  });
  browser.send('hello');
  assert.equal(await waitForMessage(browser), 'agent:hello');
  assert.equal(receivedTicket, 'one-time-agent-ticket');
  browser.close();
});

test('abnormal agent disconnect closes one browser without crashing the gateway', async (t) => {
  const agentHttp = http.createServer();
  const agentWebSocket = new WebSocketServer({ noServer: true });
  agentHttp.on('upgrade', (request, socket, head) => {
    agentWebSocket.handleUpgrade(request, socket, head, (ws) => agentWebSocket.emit('connection', ws));
  });
  agentWebSocket.on('connection', (socket) => socket.terminate());
  const agentPort = await listen(agentHttp);
  t.after(() => new Promise((resolve) => agentWebSocket.close(() => agentHttp.close(resolve))));

  const reservation = http.createServer();
  const gatewayPort = await listen(reservation);
  await new Promise((resolve) => reservation.close(resolve));
  const secret = 'terminal-gateway-abnormal-close-test-secret';
  const gateway = spawn(process.execPath, ['bin/terminal-gateway.mjs'], {
    cwd: new URL('..', import.meta.url),
    stdio: 'ignore',
    env: {
      ...process.env,
      WEACON_SESSION_SECRET: secret,
      WEACON_TERMINAL_GATEWAY_PORT: String(gatewayPort),
      WEACON_TERMINAL_GATEWAY_HOST: '127.0.0.1',
    },
  });
  t.after(() => gateway.kill('SIGTERM'));
  await waitForHealth(gatewayPort);

  const token = jwt.sign({
    agentHost: '127.0.0.1',
    agentPort,
    agentTicket: 'abnormal-close-ticket',
    sessionId: 'session-abnormal-close',
    taskId: 'task',
    ownerSsoId: 'owner',
  }, secret, {
    algorithm: 'HS256',
    audience: 'weacon-terminal-gateway',
    issuer: 'weacon-platform',
    expiresIn: 45,
  });
  const browser = new WebSocket(
    `ws://127.0.0.1:${gatewayPort}/devbox/terminal-ws`,
    ['weacon-terminal', `bearer.${token}`],
  );
  const closed = await waitForClose(browser);
  assert.equal(closed.code, 1011);
  assert.equal(closed.reason, 'agent terminal unavailable');
  assert.equal(gateway.exitCode, null);
  await waitForHealth(gatewayPort);
});
