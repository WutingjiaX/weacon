import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import ts from 'typescript';

function load(relative, modules, suffix = '') {
  const source = fs.readFileSync(new URL(`../src/${relative}.ts`, import.meta.url), 'utf8');
  const code = ts.transpileModule(source, { compilerOptions: {
    module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true,
  } }).outputText;
  const exports = {};
  new Function('exports', 'require', code + suffix)(exports, (name) => {
    assert.ok(Object.hasOwn(modules, name), `Unexpected import ${name}`);
    return modules[name];
  });
  return exports;
}
function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'weacon-transfer-inbox-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const identity = { weaconHome: () => home, getAgentId: () => 'agent-test' };
  const fence = load('actions/session-transfer-fence', { 'node:fs': fs, 'node:path': path, '../identity.js': identity });
  const transferId = crypto.randomUUID();
  const payload = { operation: 'upload-chunk', chatId: transferId, offset: 0, dataBase64: Buffer.from('private upload').toString('base64') };
  const result = { ok: true, type: 'chat-session-transfer', result: { dataBase64: Buffer.from('private export').toString('base64') } };
  const inbox = (transport, actionId) => path.join(home, ...(transport === 'sse' ? ['action-inbox'] : ['ws', 'inbox']), `${actionId}.json`);
  const read = (transport, actionId) => JSON.parse(fs.readFileSync(inbox(transport, actionId), 'utf8'));
  const write = (transport, actionId, value) => { const file = inbox(transport, actionId); fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, JSON.stringify(value)); };
  return { home, identity, fence, transferId, payload, result, inbox, read, write };
}
const tick = () => new Promise(setImmediate);

test('atomic inbox writes remove partial transfer and ordinary staging files on ENOSPC or rename failure', (t) => {
  const f = fixture(t);
  const directory = path.join(f.home, 'action-inbox');
  fs.mkdirSync(directory);
  const originalWrite = fs.writeFileSync;
  const originalRename = fs.renameSync;
  let failure;
  let staged;
  t.mock.method(fs, 'writeFileSync', (file, ...args) => {
    if (String(file).endsWith('.tmp')) {
      staged = String(file);
      if (failure === 'write') {
        originalWrite(file, '{"partial":"private session', { mode: 0o600 });
        throw Object.assign(new Error('no space left'), { code: 'ENOSPC' });
      }
    }
    return originalWrite(file, ...args);
  });
  t.mock.method(fs, 'renameSync', (...args) => {
    if (failure === 'rename') throw Object.assign(new Error('rename failed'), { code: 'EIO' });
    return originalRename(...args);
  });
  for (const type of ['chat-session-transfer', 'echo']) for (const stage of ['write', 'rename']) {
    failure = stage;
    const entry = { action: { type, actionId: 'atomic-write-action', payload: f.payload }, state: 'accepted' };
    const target = path.join(directory, 'atomic-write-action.json');
    assert.throws(() => f.fence.writeTransferInboxEntry(target, entry), /no space left|rename failed/);
    assert.equal(staged.includes(`.${f.transferId}.transfer.tmp`), type === 'chat-session-transfer');
    assert.equal(fs.existsSync(staged), false);
    assert.equal(fs.existsSync(target), false);
  }
});

test('revocation scrubs only matching transfer receipts in both inboxes and leaves active delivery and cleanup untouched', (t) => {
  const f = fixture(t);
  for (const transport of ['sse', 'ws']) {
    for (const operation of ['download-read', 'export-init', 'export-read', 'upload-init', 'upload-chunk', 'upload-complete']) {
      const actionId = `${transport}-${operation}`;
      const action = transport === 'sse'
        ? { type: 'chat-session-transfer', payload: { ...f.payload, operation }, actionId, deliverySeq: 7 }
        : { actionType: 'chat-session-transfer', request: { ...f.payload, operation }, actionId, deliverySeq: 7 };
      f.write(transport, actionId, { action, state: 'running', result: f.result, receivedAt: new Date().toISOString() });
    }
    for (const [actionId, type, payload] of [
      ['other-transfer', 'chat-session-transfer', { ...f.payload, chatId: crypto.randomUUID() }],
      ['ordinary-action', 'echo', f.payload],
      ['cleanup-receipt', 'chat-session-transfer', { ...f.payload, operation: 'cleanup-transfer', revoke: true }],
    ]) {
      f.write(transport, actionId, { action: transport === 'sse' ? { type, payload, actionId, deliverySeq: 8 }
        : { actionType: type, request: payload, actionId, deliverySeq: 8 }, state: 'completed', result: f.result });
    }
  }
  assert.throws(() => f.fence.scrubRevokedTransferInboxes(f.transferId), /must be revoked/);
  f.fence.revokeSessionTransfer(f.transferId);
  f.fence.scrubRevokedTransferInboxes(f.transferId);
  for (const transport of ['sse', 'ws']) {
    for (const operation of ['download-read', 'export-init', 'export-read', 'upload-init', 'upload-chunk', 'upload-complete']) {
      const row = f.read(transport, `${transport}-${operation}`);
      assert.equal(row.state, 'completed');
      assert.equal(row.responseStatus ?? row.status, 410);
      assert.equal(row.action.deliverySeq, 7);
      assert.equal((row.action.payload ?? row.action.request).operation, operation);
      assert.equal(JSON.stringify(row).includes('dataBase64'), false);
    }
    for (const id of ['other-transfer', 'ordinary-action', 'cleanup-receipt']) assert.deepEqual(f.read(transport, id).result, f.result);
  }
});

function sse(t, runAction) {
  const f = fixture(t);
  const events = [];
  let ack = false;
  let accepting;
  t.mock.method(globalThis, 'fetch', async (_url, options) => {
    const event = JSON.parse(options.body);
    events.push(event);
    if (event.type === 'accepted') await accepting?.();
    return { ok: event.type === 'accepted' || ack };
  });
  const api = load('reverse-channel', {
    'node:fs': fs, 'node:path': path, './actions/index.js': { runAction }, './identity.js': f.identity,
    './logger.js': { logRequest() {}, logResponse() {} }, './actions/session-transfer-fence.js': f.fence,
  }, '\nexports.testApi = { acceptAndRun, runFlushCompleted, recoverInterruptedActions };');
  return { ...f, api: api.testApi, events, acknowledge: () => { ack = true; }, onAcceptance: (fn) => { accepting = fn; } };
}

test('SSE: lost result ACK retains active bytes, revocation replays a 410 receipt and ACK removes it', async (t) => {
  let runs = 0;
  const f = sse(t, async () => { runs++; return f.result; });
  const action = { actionId: 'sse-export-action', deliverySeq: 1, type: 'chat-session-transfer', payload: { ...f.payload, operation: 'export-read' } };
  await f.api.acceptAndRun('http://platform', 'auth', action);
  assert.deepEqual(f.read('sse', action.actionId).result, f.result);
  f.fence.revokeSessionTransfer(f.transferId);
  f.fence.scrubRevokedTransferInboxes(f.transferId);
  await f.api.runFlushCompleted('http://platform', 'auth');
  assert.equal(f.events.at(-1).status, 410);
  assert.equal(JSON.stringify(f.events.at(-1)).includes('dataBase64'), false);
  await f.api.acceptAndRun('http://platform', 'auth', action);
  assert.equal(runs, 1);
  assert.equal(f.events.at(-1).status, 410);
  f.acknowledge();
  await f.api.runFlushCompleted('http://platform', 'auth');
  assert.equal(fs.existsSync(f.inbox('sse', action.actionId)), false);
});

test('SSE: late execution completion and revocation during acceptance cannot persist or execute cancelled bytes', async (t) => {
  let finish;
  const gate = new Promise((resolve) => { finish = resolve; });
  let started;
  const running = new Promise((resolve) => { started = resolve; });
  let runs = 0;
  const f = sse(t, async () => { runs++; started(); await gate; return f.result; });
  const action = { actionId: 'sse-late-action', deliverySeq: 1, type: 'chat-session-transfer', payload: f.payload };
  const pending = f.api.acceptAndRun('http://platform', 'auth', action);
  await running;
  f.fence.revokeSessionTransfer(f.transferId);
  f.fence.scrubRevokedTransferInboxes(f.transferId);
  finish();
  await pending;
  assert.equal(f.read('sse', action.actionId).responseStatus, 410);
  assert.equal(JSON.stringify(f.read('sse', action.actionId)).includes('dataBase64'), false);
  assert.equal(f.events.at(-1).status, 410);
  await f.api.acceptAndRun('http://platform', 'auth', { ...action, actionId: 'sse-new-late-action' });
  assert.equal(runs, 1);
  assert.equal(f.read('sse', 'sse-new-late-action').state, 'completed');
});

test('SSE: revocation while waiting for accepted ACK prevents replay and startup preserves failure receipts', async (t) => {
  let runs = 0;
  const f = sse(t, async () => { runs++; return f.result; });
  f.onAcceptance(() => {
    f.fence.revokeSessionTransfer(f.transferId);
    f.fence.scrubRevokedTransferInboxes(f.transferId);
  });
  const action = { actionId: 'sse-accept-race', deliverySeq: 2, type: 'chat-session-transfer', payload: f.payload };
  await f.api.acceptAndRun('http://platform', 'auth', action);
  assert.equal(runs, 0);
  assert.equal(f.events.at(-1).status, 410);
  f.write('sse', action.actionId, { action, state: 'running', result: f.result, receivedAt: new Date().toISOString() });
  f.api.recoverInterruptedActions();
  const receipt = f.read('sse', action.actionId);
  assert.equal(receipt.responseStatus, 410);
  assert.equal(JSON.stringify(receipt).includes('dataBase64'), false);
});

function ws(t, runAction) {
  const f = fixture(t);
  class Socket extends EventEmitter {
    static OPEN = 1;
    static instance;
    readyState = 1;
    sent = [];
    constructor() { super(); Socket.instance = this; }
    send(value) { this.sent.push(JSON.parse(value)); }
    close() {}
  }
  const api = load('ws-channel', {
    'node:crypto': crypto, 'node:fs': fs, 'node:os': os, 'node:path': path, ws: { WebSocket: Socket },
    './actions/index.js': { runAction }, './identity.js': f.identity, './logger.js': { logRequest() {}, logResponse() {} },
    './version.js': { getVersion: () => 'test' }, './connection-status.js': { writeConnectionStatus() {} },
    './runtime-instance.js': { AGENT_INSTANCE_ID: 'instance-test' },
    './actions/session-transfer-fence.js': f.fence,
    './ws-terminal.js': {},
    './ws-wire.js': { createWsWire: (socket) => ({ send: (value) => socket.send(JSON.stringify(value)), decode: (value) => value, stop() {} }) },
  });
  const channel = api.startWsChannel('http://platform', 'auth');
  t.after(() => channel.stop());
  const socket = Socket.instance;
  const message = (type, payload = {}) => socket.emit('message', Buffer.from(JSON.stringify({ type, connectionId: 'connection-test', payload })));
  message('ready');
  return { ...f, socket, message };
}

test('WS: disconnected or unacknowledged results retain reliability until cancelled, then resend only failure receipts', async (t) => {
  let runs = 0;
  const f = ws(t, async () => { runs++; return f.result; });
  const action = { actionId: 'ws-export-action', deliverySeq: 1, actionType: 'chat-session-transfer', request: { ...f.payload, operation: 'export-read' } };
  f.message('action', action);
  await tick();
  assert.deepEqual(f.read('ws', action.actionId).result, f.result);
  f.fence.revokeSessionTransfer(f.transferId);
  f.fence.scrubRevokedTransferInboxes(f.transferId);
  f.message('ready');
  assert.equal(f.socket.sent.at(-1).payload.status, 410);
  assert.equal(JSON.stringify(f.socket.sent.at(-1)).includes('dataBase64'), false);
  f.message('action', action);
  await tick();
  assert.equal(runs, 1);
  assert.equal(f.socket.sent.at(-1).payload.status, 410);
  f.message('action.result-acked', { actionId: action.actionId, deliverySeq: 1 });
  assert.equal(f.read('ws', action.actionId).acknowledged, true);
  assert.equal(JSON.stringify(f.read('ws', action.actionId)).includes('dataBase64'), false);
});

test('WS: late result write and pending upload delivery cannot revive revoked bytes or replay cancelled work', async (t) => {
  let finish;
  const gate = new Promise((resolve) => { finish = resolve; });
  let runs = 0;
  const f = ws(t, async () => { runs++; await gate; return f.result; });
  const action = { actionId: 'ws-late-action', deliverySeq: 1, actionType: 'chat-session-transfer', request: f.payload };
  f.message('action', action);
  await tick();
  f.fence.revokeSessionTransfer(f.transferId);
  f.fence.scrubRevokedTransferInboxes(f.transferId);
  finish();
  await tick();
  assert.equal(f.read('ws', action.actionId).status, 410);
  assert.equal(JSON.stringify(f.read('ws', action.actionId)).includes('dataBase64'), false);
  assert.equal(f.socket.sent.at(-1).payload.status, 410);
  f.message('action', { ...action, actionId: 'ws-pending-cancelled' });
  await tick();
  assert.equal(runs, 1);
  assert.equal(f.read('ws', 'ws-pending-cancelled').status, 410);
});

test('actual cleanup-transfer returns revoked acknowledgement only after both durable inboxes have been scrubbed', async (t) => {
  const previous = process.env.HOME;
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'weacon-inbox-cleanup-entry-'));
  process.env.HOME = home;
  t.after(() => {
    if (previous === undefined) delete process.env.HOME; else process.env.HOME = previous;
    fs.rmSync(home, { recursive: true, force: true });
  });
  const { chatSessionTransfer } = await import('../dist/actions/chat-session-transfer.js');
  const transferId = crypto.randomUUID();
  const payload = { operation: 'upload-chunk', chatId: transferId, dataBase64: Buffer.from('private session').toString('base64') };
  const files = [];
  const orphaned = [];
  const unrelated = [];
  for (const transport of ['sse', 'ws']) {
    const directory = path.join(home, '.weacon', ...(transport === 'sse' ? ['action-inbox'] : ['ws', 'inbox']));
    fs.mkdirSync(directory, { recursive: true });
    const file = path.join(directory, 'cleanup-integrated-action.json');
    const action = transport === 'sse'
      ? { type: 'chat-session-transfer', payload, actionId: 'cleanup-integrated-action', deliverySeq: 5 }
      : { actionType: 'chat-session-transfer', request: payload, actionId: 'cleanup-integrated-action', deliverySeq: 5 };
    fs.writeFileSync(file, JSON.stringify({ action, state: 'running', result: { ok: true, result: { dataBase64: 'private result' } } }));
    files.push(file);
    const temporary = path.join(directory, `cleanup-integrated-action.json.4242.${transferId}.transfer.tmp`);
    fs.writeFileSync(temporary, '{"action":{"payload":{"dataBase64":"crash-truncated private bytes');
    orphaned.push(temporary);
    for (const name of [`other-transfer-action.json.4242.${crypto.randomUUID()}.transfer.tmp`, 'ordinary-action.json.4242.tmp']) {
      const other = path.join(directory, name);
      fs.writeFileSync(other, 'unrelated temporary file');
      unrelated.push(other);
    }
  }
  const cleaned = await chatSessionTransfer({ operation: 'cleanup-transfer', chatId: transferId, revoke: true });
  assert.equal(cleaned.ok, true, cleaned.error);
  assert.equal(cleaned.result.revoked, true);
  for (const file of files) {
    const receipt = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(receipt.state, 'completed');
    assert.equal(receipt.status ?? receipt.responseStatus, 410);
    assert.equal(receipt.action.deliverySeq, 5);
    assert.equal(JSON.stringify(receipt).includes('dataBase64'), false);
  }
  for (const temporary of orphaned) assert.equal(fs.existsSync(temporary), false, 'revoked ACK must fence and remove crash-truncated transfer staging');
  for (const temporary of unrelated) assert.equal(fs.existsSync(temporary), true, 'another scope or ordinary staging must remain untouched');
  assert.equal(fs.existsSync(path.join(home, '.weacon', 'tmp', 'chat-session', transferId)), false);
});
