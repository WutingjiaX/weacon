import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import ts from 'typescript';
import { deliverSteering, steerStatus, acceptLateSteering, restoreSteeringHistoryResources } from '../dist/actions/chat-steering.js';
import { ClaudeSteering } from '../dist/actions/claude-steering.js';
import { readClaudeSessionHistory } from '../dist/actions/session-history.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'weacon-steering-recovery-'));
test.mock.method(os, 'homedir', () => root);
const tasksDirectory = path.join(root, '.weacon', 'tasks');
process.env.WEACON_CLAUDE_CONFIG_DIR = path.join(root, 'legacy-claude');
process.env.CODEX_HOME = path.join(root, 'legacy-codex');
test.after(() => fs.rmSync(root, { recursive: true, force: true }));
const input = () => ({ taskId: 'task-test', chatId: randomUUID(), sessionId: randomUUID(), messageId: randomUUID(), expectedRunId: 'old-agent:run', text: 'do not log this prompt' });
const receiptFile = (p) => path.join(tasksDirectory, p.taskId, 'message-deliveries', p.chatId, `${p.messageId}.json`);
const readReceipt = (p) => JSON.parse(fs.readFileSync(receiptFile(p), 'utf8'));
const writeReceipt = (p, receipt) => fs.writeFileSync(receiptFile(p), JSON.stringify(receipt));
const status = async (p, type = 'task-chat-send') => (await steerStatus(type, { taskId: p.taskId, chatId: p.chatId, messageId: p.messageId })).result.delivery;
async function uncertain(p, type = 'task-chat-send') {
  const result = await deliverSteering(type, p, async () => { throw new Error('transport lost'); });
  assert.equal(result.result.delivery.status, 'unknown');
}
function claudeHistory(p, rows = [{ type: 'user', uuid: p.messageId, message: { role: 'user', content: [{ type: 'text', text: p.text }] } }]) {
  const home = path.join(tasksDirectory, p.taskId, 'sessions', 'claude');
  const dir = path.join(home, 'projects', p.chatId);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${p.sessionId}.jsonl`), rows.map((row) => JSON.stringify(row)).join('\n') + '\n');
  return home;
}
function codexHistory(p, id, role = 'user') {
  const dir = path.join(tasksDirectory, p.taskId, 'sessions', 'codex', 'sessions', p.chatId);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `rollout-${p.sessionId}.jsonl`), JSON.stringify({ type: 'response_item', payload: {
    type: 'message', role, ...(id ? { id } : {}), content: [{ type: 'input_text', text: p.text }],
  } }) + '\n');
}
function failReceiptWrites(t) {
  const original = fs.writeFileSync;
  const fdPaths = new Map();
  const originalOpen = fs.openSync;
  t.mock.method(fs, 'openSync', (...args) => { const fd = originalOpen(...args); fdPaths.set(fd, String(args[0])); return fd; });
  return t.mock.method(fs, 'writeFileSync', (target, ...args) => {
    const file = typeof target === 'number' ? fdPaths.get(target) : String(target);
    if (file?.includes('message-deliveries')) throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' });
    return original(target, ...args);
  });
}

test('provider/session recovery metadata is reserved before provider I/O', async () => {
  const p = input();
  await deliverSteering('task-chat-send', p, async () => {
    const reserved = readReceipt(p);
    assert.deepEqual(reserved.recovery, { provider: 'claude-code', sessionId: p.sessionId });
    assert.equal(reserved.delivery.status, 'pending');
    return {};
  });
});

test('restart leftovers converge from pending and unknown only with exact native Claude UUID', async () => {
  for (const state of ['pending', 'unknown']) {
    const p = input();
    await uncertain(p);
    const receipt = readReceipt(p);
    receipt.delivery.status = state;
    writeReceipt(p, receipt);
    claudeHistory(p);
    const delivery = await status(p);
    assert.equal(delivery.status, 'accepted');
    assert.equal(delivery.nativeMessageId, p.messageId);
    assert.equal(readReceipt(p).delivery.status, 'accepted');
    let sentAgain = false;
    await deliverSteering('task-chat-send', p, async () => { sentAgain = true; return {}; });
    assert.equal(sentAgain, false);
  }
});

test('native assistants, subagents, equal text and a different session are not delivery proof', async () => {
  const p = input();
  await uncertain(p);
  claudeHistory(p, [
    { type: 'assistant', uuid: p.messageId, message: { role: 'assistant', content: [{ type: 'text', text: p.text }] } },
    { type: 'user', uuid: p.messageId, isSidechain: true, message: { role: 'user', content: [{ type: 'text', text: p.text }] } },
    { type: 'user', uuid: randomUUID(), message: { role: 'user', content: [{ type: 'text', text: p.text }] } },
  ]);
  const other = { ...p, sessionId: randomUUID() };
  claudeHistory(other);
  const result = await steerStatus('task-chat-send', { ...p, sessionId: other.sessionId });
  assert.equal(result.result.delivery.status, 'unknown');
});

test('legacy receipts without recovery metadata cannot be upgraded by request-supplied identity', async () => {
  const p = input();
  await uncertain(p);
  const old = readReceipt(p);
  delete old.recovery;
  old.delivery.status = 'pending';
  writeReceipt(p, old);
  claudeHistory(p);
  assert.equal((await steerStatus('task-chat-send', { ...p, provider: 'claude-code' })).result.delivery.status, 'unknown');
  assert.equal(readReceipt(p).delivery.status, 'pending');
});

test('late ACK handles ENOSPC without accepting or leaking temp files, then native history recovers', async (t) => {
  const p = input();
  await uncertain(p);
  let notifications = 0;
  const original = fs.readFileSync(receiptFile(p), 'utf8');
  const failing = failReceiptWrites(t);
  assert.doesNotThrow(() => acceptLateSteering(p, () => { notifications++; }));
  assert.equal(notifications, 0);
  assert.equal(fs.readFileSync(receiptFile(p), 'utf8'), original);
  assert.deepEqual(fs.readdirSync(path.dirname(receiptFile(p))), [`${p.messageId}.json`]);
  failing.mock.restore();
  claudeHistory(p);
  assert.equal((await status(p)).status, 'accepted');
});

test('status recovery also remains unknown until native confirmation can be persisted', async (t) => {
  const p = input();
  await uncertain(p);
  claudeHistory(p);
  const failing = failReceiptWrites(t);
  assert.equal((await status(p)).status, 'unknown');
  assert.equal(readReceipt(p).delivery.status, 'unknown');
  failing.mock.restore();
  assert.equal((await status(p)).status, 'accepted');
});

test('a malformed receipt neither escapes late ACK nor authorizes another provider write', async () => {
  const p = input();
  await uncertain(p);
  fs.writeFileSync(receiptFile(p), '{broken:');
  let accepted = false;
  assert.doesNotThrow(() => acceptLateSteering(p, () => { accepted = true; }));
  assert.equal(accepted, false);
  assert.equal((await status(p)).status, 'unknown');
  let resent = false;
  const result = await deliverSteering('task-chat-send', p, async () => { resent = true; return {}; });
  assert.equal(result.result.delivery.status, 'unknown');
  assert.equal(resent, false);
});

test('duplicate late ACKs notify once; notification failure never escapes after durable acceptance', async () => {
  const p = input();
  await uncertain(p);
  let notifications = 0;
  assert.doesNotThrow(() => acceptLateSteering(p, () => { notifications++; throw new Error('notify failed'); }));
  acceptLateSteering(p, () => { notifications++; });
  assert.equal(notifications, 1);
  assert.equal((await status(p)).status, 'accepted');
});

test('the stdout observer contains an unexpected late callback exception', async () => {
  const pipe = new PassThrough();
  const steering = new ClaudeSteering(pipe, 5);
  const pending = steering.send('uuid', 'session', [], () => { throw new Error('unexpected observer callback'); });
  await assert.rejects(pending, /ACK_TIMEOUT/);
  assert.doesNotThrow(() => steering.observe({ type: 'user', uuid: 'uuid' }));
  steering.dispose();
  pipe.destroy();
});

test('Codex recovery needs an explicit native user ID, excluding synthetic and assistant IDs', async () => {
  const real = input();
  await uncertain(real, 'task-chat-send-codex');
  codexHistory(real, real.messageId);
  assert.equal((await status(real, 'task-chat-send-codex')).status, 'accepted');
  const synthetic = { ...input(), messageId: 'native-0' };
  await uncertain(synthetic, 'task-chat-send-codex');
  codexHistory(synthetic);
  assert.equal((await status(synthetic, 'task-chat-send-codex')).status, 'unknown');
  const assistant = input();
  await uncertain(assistant, 'task-chat-send-codex');
  codexHistory(assistant, assistant.messageId, 'assistant');
  assert.equal((await status(assistant, 'task-chat-send-codex')).status, 'unknown');
});

test('reconciliation preserves image resources and restores descriptors by exact UUID', async () => {
  const p = input();
  const resourceId = randomUUID();
  p.resources = [{ resourceId, kind: 'image' }];
  const dir = path.join(root, '.weacon', 'tmp', 'resource', p.chatId);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${resourceId}.png`), 'image');
  fs.writeFileSync(path.join(dir, `${resourceId}.meta.json`), JSON.stringify({ resourceId, chatId: p.chatId, status: 'ready', kind: 'image', extension: 'png', fileName: 'image.png', mimeType: 'image/png', byteSize: 5, sha256: 'a'.repeat(64) }));
  await uncertain(p);
  const home = claudeHistory(p, [{ type: 'user', uuid: p.messageId, message: { role: 'user', content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'aW1hZ2U=' } }] } }]);
  assert.equal((await status(p)).status, 'accepted');
  assert.deepEqual(readReceipt(p).resources, p.resources);
  const restored = restoreSteeringHistoryResources(p.taskId, p.chatId, readClaudeSessionHistory(p.sessionId, home, p.chatId));
  const user = restored.events[0].payload.event;
  assert.equal(user.weaconResources[0].resourceId, resourceId);
  assert.deepEqual(user.message.content, []);
});

test('an asynchronous notification failure after a late ACK is contained', async () => {
  const p = input();
  await uncertain(p);
  acceptLateSteering(p, async () => { throw new Error('async notification failure'); });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal((await status(p)).status, 'accepted');
});

test('old, unsupported and wrong-provider receipts stay unknown without fabricated native associations', async () => {
  const p = input();
  await uncertain(p, 'task-chat-send-traex');
  claudeHistory(p);
  codexHistory(p, p.messageId);
  assert.equal((await status(p, 'task-chat-send-traex')).status, 'unknown');
  assert.equal((await status(p, 'task-chat-send')).status, 'unknown');
  assert.equal((await status(p, 'task-chat-send-codex')).status, 'unknown');
});

test('a fresh Agent process resolves a crashed reservation from the original native session', async () => {
  const p = input();
  const moduleUrl = new URL('../dist/actions/chat-steering.js', import.meta.url).href;
  const script = `
    import os from 'node:os';
    import { deliverSteering } from ${JSON.stringify(moduleUrl)};
    os.homedir = () => process.env.STEERING_TEST_HOME;
    const result = await deliverSteering('task-chat-send', JSON.parse(process.env.STEERING_TEST_PAYLOAD),
      async () => { await new Promise(() => {}); return {}; });
    console.log(result.result.delivery.status);
  `;
  const output = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
    encoding: 'utf8', timeout: 5_000,
    env: { ...process.env, STEERING_TEST_HOME: root, STEERING_TEST_PAYLOAD: JSON.stringify(p) },
  });
  assert.equal(output.trim(), 'pending');
  assert.equal(readReceipt(p).delivery.status, 'pending');
  claudeHistory(p);
  assert.equal((await status(p)).status, 'accepted');
});

test('actual Agent accepted reporter lambdas expose rejected outbox promises to the receipt guard', async () => {
  // Use the production callbacks rather than a hand-written reporter so a
  // future `void report(...)` cannot silently sever rejection propagation.
  const taskSource = fs.readFileSync(new URL('../src/actions/tasks.ts', import.meta.url), 'utf8');
  const traexSource = fs.readFileSync(new URL('../src/actions/traex-steering.ts', import.meta.url), 'utf8');
  const callbacks = [];
  for (const source of [taskSource, traexSource]) {
    const tree = ts.createSourceFile('callbacks.ts', source, ts.ScriptTarget.Latest, true);
    const visit = (node) => {
      if (ts.isArrowFunction(node) && node.parameters.length === 1
        && node.parameters[0].name.getText(tree) === 'delivery'
        && node.body.getText(tree).includes("'message-accepted'")) callbacks.push(node.getText(tree));
      ts.forEachChild(node, visit);
    };
    visit(tree);
  }
  assert.equal(callbacks.length, 4);
  const resources = [];
  for (const source of callbacks) {
    const p = input();
    const report = async () => { throw Object.assign(new Error('outbox ENOSPC'), { code: 'ENOSPC' }); };
    const callback = new Function('active', 'steeringReporter', 'report', 'resources', 'images', 'payload', 'text', `return (${source})`)(
      { report }, report, report, resources, resources, p, p.text,
    );
    await uncertain(p);
    acceptLateSteering(p, callback);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal((await status(p)).status, 'accepted');
    const fresh = input();
    const result = await deliverSteering('task-chat-send', fresh, async () => ({}), callback);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(result.result.delivery.status, 'accepted');
  }
});
