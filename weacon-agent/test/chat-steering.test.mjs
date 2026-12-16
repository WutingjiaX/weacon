import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough, Writable } from 'node:stream';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { deliverSteering, steerStatus, checkSteeringTarget, SteeringRejected } from '../dist/actions/chat-steering.js';
import { ClaudeSteering, claudeSteeringContent } from '../dist/actions/claude-steering.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'weacon-steering-test-'));
test.mock.method(os, 'homedir', () => root);
const payload = () => ({ taskId: 'task-test', chatId: 'chat-test', messageId: randomUUID(), expectedRunId: 'run-1', text: '补充' });
test.after(() => fs.rmSync(root, { recursive: true, force: true }));

test('stable IDs reserve once across simultaneous requests and status queries', async () => {
  const input = payload();
  let sent = 0;
  let complete;
  const pending = new Promise((resolve) => { complete = resolve; });
  const first = deliverSteering('test', input, async () => { sent++; await pending; return { nativeTurnId: 'native' }; });
  const duplicate = await deliverSteering('test', input, async () => { sent++; return {}; });
  assert.equal(duplicate.result.delivery.status, 'pending');
  assert.equal((await steerStatus('test', input)).result.delivery.status, 'pending');
  complete();
  assert.equal((await first).result.delivery.status, 'accepted');
  assert.equal((await deliverSteering('test', input, async () => { sent++; return {}; })).ok, true);
  assert.equal(sent, 1);
  assert.equal((await deliverSteering('test', { ...input, text: 'different' }, async () => ({}))).result.delivery.reason, 'MESSAGE_ID_CONFLICT');
});

test('ambiguous provider failure is durable unknown, never automatically retried', async () => {
  const input = payload();
  let sent = 0;
  const send = async () => { sent++; throw new Error('timeout'); };
  assert.equal((await deliverSteering('test', input, send)).result.delivery.status, 'unknown');
  assert.equal((await deliverSteering('test', input, send)).result.delivery.status, 'unknown');
  assert.equal(sent, 1);
});

test('known preflight rejection is separate from ambiguous write failure', async () => {
  const result = await deliverSteering('test', payload(), async () => { checkSteeringTarget('old', 'new', null); return {}; });
  assert.equal(result.result.delivery.status, 'rejected');
  assert.equal(result.result.delivery.reason, 'RUN_CHANGED');
  assert.throws(() => checkSteeringTarget('same', 'same', {}), /AWAITING_USER/);
});

test('Claude waits for exact replay UUID and holds input open across old result', async () => {
  const input = new PassThrough();
  const steering = new ClaudeSteering(input, 200);
  let accepted = false;
  const message = steering.send('msg-1', 'session', [{ type: 'text', text: 'extra' }]).then(() => { accepted = true; });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(accepted, false, 'pipe write must not count as acceptance');
  steering.result();
  assert.equal(input.writableEnded, false);
  steering.observe({ type: 'user', uuid: 'other' });
  assert.equal(accepted, false);
  steering.observe({ type: 'user', uuid: 'msg-1' });
  await message;
  assert.equal(accepted, true);
  assert.equal(input.writableEnded, false, 'wait for result belonging to injected input');
  steering.result('original');
  assert.equal(input.writableEnded, false, 'old result must not close replayed input');
  steering.observe({ type: 'assistant', parent_tool_use_id: null });
  steering.result('original');
  assert.equal(input.writableEnded, true);
  assert.throws(() => steering.send('late', 'session', []), /INPUT_CLOSED/);
});

test('Claude missing replay times out and closes a waiting result without hanging', async () => {
  const input = new PassThrough();
  const steering = new ClaudeSteering(input, 10);
  const message = steering.send('msg', 'session', []);
  steering.result();
  await assert.rejects(message, /ACK_TIMEOUT/);
  assert.equal(input.writableEnded, true);
});

test('Claude process exit and EPIPE remain ambiguous rather than rejected', async () => {
  const input = new PassThrough();
  const steering = new ClaudeSteering(input);
  const message = steering.send('msg', 'session', []);
  steering.dispose();
  await assert.rejects(message, /PROCESS_EXITED_BEFORE_ACK/);
  const broken = new Writable({ write(_chunk, _encoding, cb) { cb(new Error('EPIPE')); } });
  broken.on('error', () => {});
  await assert.rejects(new ClaudeSteering(broken).send('msg', 'session', []), /EPIPE/);
});

test('Claude images use native base64 content without granting new filesystem access', () => {
  const image = path.join(root, 'image.png');
  fs.writeFileSync(image, Buffer.from([137, 80, 78, 71]));
  const content = claudeSteeringContent('look', [{ absolutePath: image, descriptor: { kind: 'image', mimeType: 'image/png' } }]);
  assert.deepEqual(content[1], { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'iVBORw==' } });
  assert.throws(() => claudeSteeringContent('', [{ absolutePath: image, descriptor: { kind: 'file', mimeType: 'text/plain' } }]), SteeringRejected);
});

test('Claude late replay reconciles timeout receipt and waits for new assistant', async () => {
  const input = new PassThrough();
  const steering = new ClaudeSteering(input, 10);
  let reconciled = false;
  const message = steering.send('late-ack', 'session', [], () => { reconciled = true; });
  await assert.rejects(message, /ACK_TIMEOUT/);
  assert.equal(input.writableEnded, false);
  steering.observe({ type: 'user', uuid: 'late-ack' });
  assert.equal(reconciled, true);
  steering.result('original');
  assert.equal(input.writableEnded, false);
  steering.observe({ type: 'assistant', parent_tool_use_id: null });
  steering.result();
  assert.equal(input.writableEnded, true);
  steering.dispose();
});

test('JSON-RPC error replies reject deterministically, transport timeout remains unknown', async () => {
  const { AppServerResponseError } = await import('../dist/app-server-response-error.js');
  const result = await deliverSteering('test', payload(), async () => { throw new AppServerResponseError('expectedTurnId mismatch'); });
  assert.equal(result.result.delivery.status, 'rejected');
});

test('native Claude history retains UUIDs required for exact receipt reconciliation', async () => {
  const { readClaudeSessionHistory } = await import('../dist/actions/session-history.js');
  const home = path.join(root, 'claude');
  const project = path.join(home, 'projects', 'fixture');
  fs.mkdirSync(project, { recursive: true });
  const sessionId = randomUUID();
  const messageId = randomUUID();
  fs.writeFileSync(path.join(project, `${sessionId}.jsonl`), JSON.stringify({ type: 'user', uuid: messageId, message: { role: 'user', content: [{ type: 'text', text: 'extra' }] } }) + '\n');
  const history = readClaudeSessionHistory(sessionId, home, 'chat-test');
  assert.equal(history.events[0].payload.event.uuid, messageId);
});
