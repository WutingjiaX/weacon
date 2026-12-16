import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import test from 'node:test';
import jwt from '../../platform/node_modules/jsonwebtoken/index.js';
import { WebSocket } from 'ws';
import { startServer } from '../dist/server.js';
import { startWsChannel } from '../dist/ws-channel.js';
import { configureWsCallbackTransport, sendCallback, startCallbackOutbox } from '../dist/callback.js';
import { getAgentId } from '../dist/identity.js';
import { publishLocalControl } from '../dist/local-control.js';
import { delay, until, wsPlatform } from './ws-parity.fixture.mjs';

const exec = promisify(execFile);
function message(socket, predicate, timeout = 6000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { socket.off('message', read); reject(new Error('WS message timeout')); }, timeout);
    const read = (raw) => { const value = JSON.parse(raw.toString()); if (predicate(value)) { clearTimeout(timer); socket.off('message', read); resolve(value); } };
    socket.on('message', read);
  });
}
const closeSocket = (socket) => new Promise((resolve) => { if (socket.readyState === WebSocket.CLOSED) return resolve(); socket.once('close', resolve); socket.close(); });

test('WS parity loop through a real gateway, Agent, isolated Platform and native tmux', { timeout: 90_000 }, async (t) => {
  const saved = Object.fromEntries(['HOME', 'WEACON_CLI_SUPERVISED', 'WEACON_URL', 'WEACON_AUTH', 'WEACON_AGENT_LOCAL_URL'].map((key) => [key, process.env[key]]));
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'weacon-ws-parity-'));
  process.env.HOME = home;
  let f, server, channel;
  t.after(async () => { channel?.stop(); await server?.close(); await f?.close(); for (const [key, value] of Object.entries(saved)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } fs.rmSync(home, { recursive: true, force: true }); });
  f = await wsPlatform(t, getAgentId());
  process.env.WEACON_URL = f.platformUrl;
  process.env.WEACON_AUTH = 'binding';
  process.env.WEACON_CLI_SUPERVISED = '1';
  server = await startServer(0, { auth: 'binding', wsCallback: (body) => channel.sendCallback(body) });
  process.env.WEACON_AGENT_LOCAL_URL = `http://127.0.0.1:${server.port}`;
  publishLocalControl(server.port, { transport: 'reverse-ws', weaconUrl: f.platformUrl });
  let activeChatIds = ['live-chat'];
  channel = startWsChannel(f.channelUrl, 'binding', { port: server.port, activeChatIds: () => activeChatIds });
  configureWsCallbackTransport(channel.sendCallback);
  startCallbackOutbox(f.platformUrl);
  await until(() => f.snapshots.length > 0);
  const direct = async (type, payload) => {
    const response = await fetch(`http://127.0.0.1:${server.port}/action`, { method: 'POST',
      headers: { authorization: 'Bearer binding', 'content-type': 'application/json' }, body: JSON.stringify({ type, payload }) });
    return { ok: response.ok, status: response.status, body: await response.json() };
  };

  await t.test('successful, failed, large and synchronous actions return identical HTTP and WS bodies', async () => {
    const file = path.join(home, 'sample.txt'); fs.writeFileSync(file, 'hello\n'.repeat(100_000));
    const cases = [
      ['echo', { unicode: '你好', nested: [1, true, null], content: 'x'.repeat(2 * 1024 * 1024) }],
      ['exec', { cmd: "printf parity" }], ['exec', {}], ['unknown-action', {}],
      ['file-read', { path: file }], ['file-read', { path: path.join(home, 'missing') }],
      ['repo-list', {}], ['file-list', {}],
      ...['task-chat-send', 'task-chat-send-codex', 'task-chat-send-traex', 'task-chat-send-pi'].map((type) => [type, { operation: 'invalid' }]),
    ];
    for (const [type, payload] of cases) {
      const baseline = await direct(type, payload);
      const ws = await f.dispatch(type, payload);
      assert.equal(ws.status, baseline.status, `${type}: ${JSON.stringify(ws.body)}`);
      assert.deepEqual(ws.body, baseline.body, type);
    }
    assert.ok(!f.requests.some((req) => /\/api\/(callback|agents\/report|agents\/channel|agents\/action-events)$/.test(req.url)), 'WS never falls back to conventional ingress');
  });

  await t.test('native history larger than the legacy 16 MiB frame limit returns unchanged', async () => {
    const taskId = randomUUID();
    const directory = path.join(home, '.weacon', 'tasks', taskId, 'sessions', 'traex', 'cli', 'sessions');
    fs.mkdirSync(directory, { recursive: true });
    fs.mkdirSync(path.join(home, '.weacon', 'tasks', taskId, 'worktree'), { recursive: true });
    const text = 'history正文'.repeat(2_000_000);
    fs.writeFileSync(path.join(directory, 'rollout-large.jsonl'), JSON.stringify({
      type: 'event_msg', payload: { type: 'agent_message', message: text },
    }));
    const payload = { operation: 'history', taskId, chatId: randomUUID(), sessionId: 'large' };
    const baseline = await direct('task-chat-send-traex', payload);
    assert.equal(baseline.body.ok, true, JSON.stringify(baseline.body).slice(0, 200));
    assert.ok(Buffer.byteLength(JSON.stringify(baseline.body)) > 16 * 1024 * 1024);
    const ws = await f.dispatch('task-chat-send-traex', payload, 15_000);
    assert.equal(ws.status, baseline.status); assert.deepEqual(ws.body, baseline.body);
  });

  await t.test('attachment upload, duplicate chunks, reads and deletion match conventional operations', async () => {
    const chatId = randomUUID(), resourceId = randomUUID();
    const bytes = Buffer.from('WS attachment parity\n');
    for (const payload of [
      { operation: 'upload-init', chatId, resourceId, fileName: 'sample.txt', mimeType: 'text/plain', byteSize: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') },
      { operation: 'upload-chunk', chatId, resourceId, offset: 0, dataBase64: bytes.toString('base64') },
      { operation: 'upload-complete', chatId, resourceId }, { operation: 'read', chatId, resourceId },
    ]) {
      const baseline = await direct('chat-resource', payload), ws = await f.dispatch('chat-resource', payload);
      assert.equal(ws.status, baseline.status); assert.deepEqual(ws.body, baseline.body);
    }
    assert.equal((await f.dispatch('chat-resource', { operation: 'delete', chatId, resourceId })).body.ok, true);
  });

  await t.test('four slow actions do not block a control/probe action', async () => {
    const slow = Array.from({ length: 4 }, () => f.dispatch('exec', { cmd: 'sleep 1.2' }));
    await until(() => [...f.actions.values()].filter((row) => row.action_type === 'exec' && row.status === 'running').length === 4);
    const started = Date.now();
    assert.equal((await f.dispatch('ping')).body.result.pong, true);
    assert.ok(Date.now() - started < 900, 'control lane must not wait for slow actions');
    await Promise.all(slow);
  });

  await t.test('runtime snapshot clears activity authoritatively while transport remains connected', async () => {
    assert.deepEqual(f.snapshots.at(-1).activeChatIds, ['live-chat']);
    assert.equal(f.snapshots.at(-1).port, server.port);
    activeChatIds = [];
    await until(() => f.snapshots.at(-1).activeChatIds.length === 0);
    assert.equal(JSON.parse(fs.readFileSync(path.join(home, '.weacon', 'weacon-agent-connection.json'))).state, 'visible');
  });

  await t.test('durable callbacks and independent notify CLI use WS and recover after delivery failure', async () => {
    const eventId = randomUUID();
    assert.equal(await sendCallback(f.platformUrl, { eventId, actionType: 'task-chat-send-codex', stage: 'progress', payload: { text: 'live event' } }), true);
    assert.equal(f.callbacks.at(-1).eventId, eventId);
    // Host command uses its local control token, without inheriting a Task identity.
    const originalToken = process.env.WEACON_TASK_CONTEXT_TOKEN; delete process.env.WEACON_TASK_CONTEXT_TOKEN;
    const notify = async () => {
      const env = { ...process.env }; delete env.WEACON_TASK_CONTEXT_TOKEN;
      const { stdout } = await exec(process.execPath, ['dist/cli.js', 'notify', 'WS command notification', '--channel', 'platform', '--json'], {
        cwd: new URL('../', import.meta.url), env, timeout: 20_000,
      }); return JSON.parse(stdout);
    };
    try {
      assert.equal((await notify()).status, 'delivered');
      f.callbackUnavailable(true);
      const queued = await notify(); assert.equal(queued.status, 'queued');
      assert.ok(fs.existsSync(path.join(home, '.weacon', 'ws', 'outbox', `${queued.eventId}.json`)));
      f.callbackUnavailable(false);
      await until(() => f.callbacks.some((item) => item.eventId === queued.eventId), 12_000);
      await until(() => !fs.existsSync(path.join(home, '.weacon', 'ws', 'outbox', `${queued.eventId}.json`)));
      assert.ok(!fs.existsSync(path.join(home, '.weacon', 'callback-outbox')));
    } finally { if (originalToken !== undefined) process.env.WEACON_TASK_CONTEXT_TOKEN = originalToken; f.callbackUnavailable(false); }
  });

  await t.test('result loss, reconnect and replay never repeat a side effect', async () => {
    const file = path.join(home, 'counter');
    const actionId = randomUUID();
    f.dropNextResult();
    const result = await f.dispatch('exec', { cmd: `printf x >> '${file}'` }, 12_000, actionId);
    assert.equal(result.ok, true, f.output()); assert.equal(f.resultSeen(), true);
    await until(() => {
      const name = path.join(home, '.weacon', 'ws', 'inbox', `${actionId}.json`);
      return fs.existsSync(name) && JSON.parse(fs.readFileSync(name)).acknowledged;
    });
    const row = f.actions.get(actionId);
    row.status = 'queued'; row.deliveredAt = undefined;
    await until(() => row.status === 'failed');
    assert.equal(fs.readFileSync(file, 'utf8'), 'x');
  });

  await t.test('ordinary Agent business APIs remain usable by a WS-bound device', async () => {
    const { requestChatOperation } = await import('../dist/chat-operations.js');
    const { updateChatStatusForContext } = await import('../dist/chat-status.js');
    const { listScheduledTasksForOwner } = await import('../dist/scheduled-tasks.js');
    const { requestBotSetting } = await import('../dist/bot-setting.js');
    const { requestPersonalApiConfig } = await import('../dist/codex-personal-api.js');
    const context = { taskId: 'task', chatId: 'chat', provider: 'codex' };
    assert.equal((await requestChatOperation({ operation: 'inspect', chat: 'chat' })).statusCode, 200);
    assert.equal((await updateChatStatusForContext(context, { chatId: 'chat', status: 'in_review' })).status, 'in_review');
    assert.deepEqual(await listScheduledTasksForOwner(context), []);
    assert.equal((await requestBotSetting(f.platformUrl, 'binding', { operation: 'poll', jobId: 'job' })).ok, true);
    assert.equal((await requestPersonalApiConfig('task', 'chat', { actionId: 'action', binding: { modelId: 'model' } })).model, 'model');
    for (const req of f.requests.filter((item) => /chats\/operations|\/status$|scheduled-tasks|bot-setting|codex-api-config/.test(item.url))) assert.equal(req.auth, 'Bearer binding');
  });

  await t.test('temporary registration 5xx and multibyte errors retry without poisoning the binding', async () => {
    f.authUnavailable(true);
    await f.stopGateway();
    const count = f.requests.filter((req) => req.body.operation === 'authenticate').length;
    await f.startGateway();
    try {
      await until(() => f.requests.filter((req) => req.body.operation === 'authenticate').length > count);
      await delay(100);
      const state = JSON.parse(fs.readFileSync(path.join(home, '.weacon', 'weacon-agent-connection.json')));
      assert.notEqual(state.state, 'fatal');
      assert.equal((await fetch(`http://127.0.0.1:${f.gatewayPort}/health`)).ok, true);
    } finally { f.authUnavailable(false); }
    const reports = f.snapshots.length; await until(() => f.snapshots.length > reports);
  });

  await t.test('reverse terminal works without a reachable Agent address and survives gateway restart', async () => {
    const taskId = randomUUID();
    fs.mkdirSync(path.join(home, '.weacon', 'tasks', taskId, 'worktree'), { recursive: true });
    const terminal = (operation) => f.dispatch('terminal-ticket', { taskId, operation });
    const connect = (ticket) => {
      const token = jwt.sign({ agentId: getAgentId(), transport: 'reverse-ws', agentHost: '192.0.2.1', agentPort: 1,
        agentTicket: ticket, taskId, sessionId: taskId, shellId: 'default', ownerSsoId: 'owner' }, 'ws-test-secret', {
        algorithm: 'HS256', audience: 'weacon-terminal-gateway', issuer: 'weacon-platform', expiresIn: 45,
      });
      return new WebSocket(`ws://127.0.0.1:${f.gatewayPort}/weacon/agent-channel-ws`, ['weacon-terminal', `bearer.${token}`]);
    };
    let socket;
    try {
      const rejected = new WebSocket(`ws://127.0.0.1:${f.gatewayPort}/weacon/agent-channel-ws`, ['weacon-terminal', 'bearer.invalid']);
      await new Promise((resolve) => rejected.once('error', (error) => { assert.match(error.message, /401/); resolve(); }));
      const first = await terminal('attach'); assert.equal(first.body.ok, true, JSON.stringify(first.body));
      socket = connect(first.body.result.ticket);
      await message(socket, (item) => item.type === 'ready');
      const file = path.join(home, 'terminal-output');
      socket.send(JSON.stringify({ type: 'resize', cols: 120, rows: 32 }));
      socket.send(JSON.stringify({ type: 'input', data: `printf ws-terminal-ok > '${file}'\n` }));
      await until(() => fs.existsSync(file)); assert.equal(fs.readFileSync(file, 'utf8'), 'ws-terminal-ok');
      await f.stopGateway();
      await until(() => socket.readyState === WebSocket.CLOSED);
      await f.startGateway();
      const count = f.snapshots.length; await until(() => f.snapshots.length > count);
      assert.equal((await terminal('status')).body.result.running, true);
      const resumed = await terminal('attach'); assert.equal(resumed.body.result.generation, first.body.result.generation);
      socket = connect(resumed.body.result.ticket);
      await message(socket, (item) => item.type === 'ready');
      await closeSocket(socket);
      const replay = connect(resumed.body.result.ticket);
      const closed = new Promise((r) => replay.once('close', (code) => r(code)));
      replay.on('error', () => {}); assert.equal(await closed, 1011, 'single-use Agent ticket must still be enforced');
    } finally { if (socket) await closeSocket(socket); await direct('terminal-ticket', { taskId, operation: 'terminate' }); }
  });
});
