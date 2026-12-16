import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { WebSocketServer } from 'ws';

test('isolated WS channel executes an action and acknowledges the durable result', async () => {
  const originalHome = process.env.HOME;
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'weacon-ws-test-'));
  process.env.HOME = home;
  const server = http.createServer();
  const webSockets = new WebSocketServer({ server, handleProtocols: (protocols) => protocols.has('weacon-agent-channel-v1') ? 'weacon-agent-channel-v1' : false });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const messages = [];
  const completed = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('timed out waiting for WS action result')), 5_000);
    webSockets.on('connection', (socket, request) => {
      assert.equal(request.headers.authorization, 'Bearer secret');
      socket.send(JSON.stringify({ version: 1, type: 'ready', connectionId: 'connection-1', payload: {} }));
      socket.send(JSON.stringify({
        version: 1,
        type: 'action',
        connectionId: 'connection-1',
        payload: { actionId: 'action-test-1', deliverySeq: 1, actionType: 'echo', request: { value: 42 } },
      }));
      socket.on('message', (raw) => {
        const message = JSON.parse(raw.toString());
        messages.push(message);
        if (message.type !== 'action.result') return;
        socket.send(JSON.stringify({
          version: 1,
          type: 'action.result-acked',
          connectionId: 'connection-1',
          payload: { actionId: 'action-test-1', deliverySeq: 1 },
        }));
        clearTimeout(timer);
        resolve();
      });
    });
  });
  const { startWsChannel } = await import('../dist/ws-channel.js');
  const channel = startWsChannel(`http://127.0.0.1:${address.port}`, 'secret');
  try {
    await completed;
    assert.deepEqual(messages.map((message) => message.type), ['action.accepted', 'action.running', 'action.result']);
    assert.equal(messages[2].payload.body.ok, true);
    await new Promise((resolve) => setTimeout(resolve, 20));
    const receipt = JSON.parse(fs.readFileSync(path.join(home, '.weacon', 'ws', 'inbox', 'action-test-1.json'), 'utf8'));
    assert.equal(receipt.acknowledged, true);
    assert.equal(receipt.action.request, undefined);
    assert.equal(receipt.status, 410);
    assert.equal(fs.existsSync(path.join(home, '.weacon', 'action-inbox')), false);
  } finally {
    channel.stop();
    await new Promise((resolve) => webSockets.close(() => server.close(resolve)));
    fs.rmSync(home, { recursive: true, force: true });
    if (originalHome === undefined) delete process.env.HOME;
    else process.env.HOME = originalHome;
  }
});

test('WS process recovery executes accepted work once and reports interrupted running work without replay', async () => {
  const originalHome = process.env.HOME;
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'weacon-ws-recovery-'));
  process.env.HOME = home;
  const inbox = path.join(home, '.weacon', 'ws', 'inbox'); fs.mkdirSync(inbox, { recursive: true });
  const counter = path.join(home, 'counter');
  const actions = [
    { actionId: 'recovered-accepted', deliverySeq: 1, actionType: 'exec', request: { cmd: `printf x >> '${counter}'` } },
    { actionId: 'interrupted-running', deliverySeq: 2, actionType: 'exec', request: { cmd: `printf y >> '${counter}'` } },
  ];
  for (const [index, action] of actions.entries()) fs.writeFileSync(path.join(inbox, `${action.actionId}.json`), JSON.stringify({ action, state: index ? 'running' : 'accepted' }));
  const server = http.createServer(); const sockets = new WebSocketServer({ server });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const results = new Map();
  const completed = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('recovery did not settle both actions')), 5000);
    sockets.on('connection', (socket) => {
      socket.on('message', (raw) => {
        const message = JSON.parse(raw);
        if (message.type !== 'action.result') return;
        results.set(message.payload.actionId, message.payload);
        socket.send(JSON.stringify({ type: 'action.result-acked', connectionId: 'recovery', payload: { actionId: message.payload.actionId, deliverySeq: message.payload.deliverySeq } }));
        if (results.size === 2) { clearTimeout(timer); resolve(); }
      });
      socket.send(JSON.stringify({ type: 'ready', connectionId: 'recovery' }));
      socket.send(JSON.stringify({ type: 'action', connectionId: 'recovery', payload: actions[0] }));
    });
  });
  const { startWsChannel } = await import('../dist/ws-channel.js');
  const channel = startWsChannel(`http://127.0.0.1:${server.address().port}`, 'secret');
  try {
    await completed;
    assert.equal(results.get('recovered-accepted').status, 200);
    assert.equal(results.get('interrupted-running').status, 500);
    assert.match(results.get('interrupted-running').body.error, /interrupted/);
    assert.equal(fs.readFileSync(counter, 'utf8'), 'x');
  } finally {
    channel.stop();
    await new Promise((resolve) => sockets.close(() => server.close(resolve)));
    if (originalHome === undefined) delete process.env.HOME; else process.env.HOME = originalHome;
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('WS visibility waits for the first runtime ACK and reports the Cloud IDE mapped endpoint', async (t) => {
  const saved = process.env.WEACON_CLI_SUPERVISED;
  process.env.WEACON_CLI_SUPERVISED = '1';
  t.after(() => {
    if (saved === undefined) delete process.env.WEACON_CLI_SUPERVISED;
    else process.env.WEACON_CLI_SUPERVISED = saved;
  });
  const originalHome = process.env.HOME;
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'weacon-ws-report-'));
  process.env.HOME = home;
  const server = http.createServer(); const sockets = new WebSocketServer({ server });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const state = () => JSON.parse(fs.readFileSync(path.join(home, '.weacon', 'weacon-agent-connection.json')));
  const reported = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('runtime report missing')), 3000);
    sockets.on('connection', (socket) => {
      socket.on('message', (raw) => {
        const message = JSON.parse(raw);
        if (message.type !== 'agent.report') return;
        clearTimeout(timer);
        assert.equal(state().state, 'connecting');
        assert.equal(message.payload.snapshot.ip, '203.0.113.10');
        assert.equal(message.payload.snapshot.port, 65432);
        assert.deepEqual(message.payload.snapshot.activeChatIds, []);
        socket.send(JSON.stringify({ type: 'agent.report-acked', connectionId: 'report', payload: { reportId: message.payload.reportId } }));
        resolve();
      });
      socket.send(JSON.stringify({ type: 'ready', connectionId: 'report', payload: { runtimeReports: 1 } }));
    });
  });
  const { startWsChannel } = await import('../dist/ws-channel.js');
  const channel = startWsChannel(`http://127.0.0.1:${server.address().port}`, 'secret', {
    port: 51888, reportPort: 65432, ip: '203.0.113.10', activeChatIds: () => [],
  });
  try {
    await reported;
    for (let n = 0; n < 100 && state().state !== 'visible'; n++) await new Promise((resolve) => setTimeout(resolve, 5));
    assert.equal(state().state, 'visible');
  } finally {
    channel.stop(); await new Promise((resolve) => sockets.close(() => server.close(resolve)));
    if (originalHome === undefined) delete process.env.HOME; else process.env.HOME = originalHome;
    fs.rmSync(home, { recursive: true, force: true });
  }
});
