import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { assertNoDesktopTerminal, settleDesktopTerminals } from '../dist/desktop/terminal.js';
import { atomicJson, fingerprint, localChatsRoot, readJson } from '../dist/local-chats/store.js';

function useDesktopFixture(t) {
  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'weacon-desktop-settlement-'));
  const previous = { WEACON_URL: process.env.WEACON_URL, WEACON_AUTH: process.env.WEACON_AUTH };
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(fixture, { recursive: true, force: true });
  });
  t.mock.method(os, 'homedir', () => fixture);
  process.env.WEACON_URL = 'https://desktop-settlement.test';
}

test('a damaged receipt only blocks archive and delete when the target Task cannot be confirmed idle', async (t) => {
  useDesktopFixture(t);
  process.env.WEACON_AUTH = 'test-binding';
  const directory = path.join(localChatsRoot(), 'desktop-terminals');
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const damaged = path.join(directory, '00000000-0000-0000-0000-000000000001.json');
  fs.writeFileSync(damaged, '{"taskId":"another-task",', { mode: 0o600 });

  const checked = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url, 'https://desktop-settlement.test/api/agents/local-chats/desktop-launch');
    assert.equal(options.headers.authorization, 'Bearer test-binding');
    const { operation, taskId } = JSON.parse(options.body);
    assert.equal(operation, 'workspace-idle');
    checked.push(taskId);
    switch (taskId) {
      case 'web-task': return Response.json({ ok: true, workspaceIdle: true });
      case 'another-task': return Response.json({ ok: true, workspaceIdle: false });
      case 'ambiguous-task': return Response.json({ ok: true });
      default: return Response.json({ ok: false }, { status: 503 });
    }
  });

  await assertNoDesktopTerminal('web-task');
  await assert.rejects(assertNoDesktopTerminal('another-task'), /尚未确认退出/);
  await assert.rejects(assertNoDesktopTerminal('ambiguous-task'), /无法通过平台核实/);
  await assert.rejects(assertNoDesktopTerminal('offline-task'), /无法通过平台核实/);
  assert.deepEqual(checked, ['web-task', 'another-task', 'ambiguous-task', 'offline-task']);
  assert.equal(fs.existsSync(damaged), true);
});

test('exit receipts rejected after rebinding leave room for the new owner and retry when the original owner returns', async (t) => {
  useDesktopFixture(t);
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  t.mock.method(process, 'kill', (_pid, signal) => {
    assert.equal(signal, 0);
    throw Object.assign(new Error('fixture process has exited'), { code: 'ESRCH' });
  });

  const receipt = (id) => `00000000-0000-0000-0000-${String(id).padStart(12, '0')}`;
  const oldReceipts = Array.from({ length: 20 }, (_, index) => receipt(index + 1));
  const newReceipt = receipt(21);
  const file = (requestId) => path.join(localChatsRoot(), 'desktop-terminals', `${requestId}.json`);
  const writeExited = (requestId) => atomicJson(file(requestId), {
    requestId, taskId: 'desktop-task', fingerprint: fingerprint(), pid: 9000, started: 'previous process',
    created: Date.now() - 10_000, exitedAt: Date.now() - 5_000, closed: false,
  });
  process.env.WEACON_AUTH = 'original-binding';
  oldReceipts.forEach(writeExited);
  process.env.WEACON_AUTH = 'new-owner-binding';
  writeExited(newReceipt);
  fs.writeFileSync(file(receipt(0)), '{invalid', { mode: 0o600 });

  const sent = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url, 'https://desktop-settlement.test/api/agents/local-chats/desktop-launch');
    const { operation, requestId } = JSON.parse(options.body);
    assert.equal(operation, 'closed');
    const binding = options.headers.authorization;
    sent.push({ requestId, binding });
    const accepted = requestId === newReceipt ? binding === 'Bearer new-owner-binding' : binding === 'Bearer original-owner-rebound';
    return accepted ? Response.json({ ok: true }) : Response.json({ ok: false }, { status: 404 });
  });

  await settleDesktopTerminals();
  assert.deepEqual(sent.map(({ requestId }) => requestId), oldReceipts);
  assert.equal(readJson(file(newReceipt)).closed, false);
  assert.ok(oldReceipts.every(requestId => !readJson(file(requestId)).closed));

  sent.length = 0;
  await settleDesktopTerminals();
  assert.deepEqual(sent, [{ requestId: newReceipt, binding: 'Bearer new-owner-binding' }]);
  assert.equal(readJson(file(newReceipt)).closed, true);

  sent.length = 0;
  now += 31_000;
  await settleDesktopTerminals();
  assert.deepEqual(sent.map(({ requestId }) => requestId), oldReceipts);
  assert.ok(oldReceipts.every(requestId => !readJson(file(requestId)).closed));

  sent.length = 0;
  process.env.WEACON_AUTH = 'original-owner-rebound';
  await settleDesktopTerminals();
  assert.deepEqual(sent, oldReceipts.map(requestId => ({ requestId, binding: 'Bearer original-owner-rebound' })));
  assert.ok(oldReceipts.every(requestId => readJson(file(requestId)).closed));
});
