import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { chatSessionTransfer } from '../dist/actions/chat-session-transfer.js';

function fixture(t) {
  const previousHome = process.env.HOME;
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'weacon-transfer-revoke-'));
  process.env.HOME = home;
  t.after(() => {
    if (previousHome === undefined) delete process.env.HOME; else process.env.HOME = previousHome;
    fs.rmSync(home, { recursive: true, force: true });
  });
  const transferId = crypto.randomUUID(), taskId = crypto.randomUUID(), sessionId = crypto.randomUUID();
  const sourceDir = path.join(home, '.weacon', 'tasks', taskId, 'sessions', 'claude', 'projects', 'project');
  fs.mkdirSync(sourceDir, { recursive: true });
  const contents = '{"type":"user","message":{"content":"historical evidence"}}\n';
  fs.writeFileSync(path.join(sourceDir, `${sessionId}.jsonl`), contents);
  const cache = path.join(home, '.weacon', 'tmp', 'chat-session', transferId);
  const exportInit = () => chatSessionTransfer({ operation: 'export-init', chatId: transferId, taskId, sessionId, provider: 'claude-code' });
  const metadata = { provider: 'claude-code', byteSize: Buffer.byteLength(contents), sha256: crypto.createHash('sha256').update(contents).digest('hex') };
  const uploadInit = () => chatSessionTransfer({ operation: 'upload-init', chatId: transferId, ...metadata });
  const cleanup = (revoke = true) => chatSessionTransfer({ operation: 'cleanup-transfer', chatId: transferId, ...(revoke ? { revoke: true } : {}) });
  return { home, transferId, sourceDir, taskId, sessionId, contents, cache, exportInit, uploadInit, cleanup, metadata };
}

test('revocation fences delayed exports and uploads even before their first request arrives', async (t) => {
  const f = fixture(t);
  assert.equal((await f.cleanup()).result.revoked, true);
  assert.equal((await f.exportInit()).ok, false);
  assert.equal((await f.uploadInit()).ok, false);
  assert.equal(fs.existsSync(f.cache), false);
  assert.equal((await f.cleanup()).result.revoked, true, 'repeated cleanup must acknowledge the persistent fence');
});

test('revocation survives module reload and rejects chunks or completion without recreating directories', async (t) => {
  const f = fixture(t);
  assert.equal((await f.uploadInit()).ok, true);
  assert.equal((await f.cleanup()).ok, true);
  const fresh = await import(`../dist/actions/chat-session-transfer.js?restart=${crypto.randomUUID()}`);
  for (const payload of [
    { operation: 'upload-init', ...f.metadata },
    { operation: 'upload-chunk', offset: 0, dataBase64: Buffer.from(f.contents).toString('base64') },
    { operation: 'upload-complete' },
    { operation: 'export-init', taskId: f.taskId, sessionId: f.sessionId, provider: 'claude-code' },
    { operation: 'export-read', offset: 0, length: 1 },
  ]) assert.equal((await fresh.chatSessionTransfer({ ...payload, chatId: f.transferId })).ok, false);
  assert.equal(fs.existsSync(f.cache), false);
});

test('cleanup fences an in-flight snapshot and all already queued requests before releasing its transfer index', async (t) => {
  const f = fixture(t);
  const originalOpen = fs.promises.open;
  let started, release;
  const opened = new Promise((resolve) => { started = resolve; });
  const blocked = new Promise((resolve) => { release = resolve; });
  fs.promises.open = async function (...args) {
    const handle = await originalOpen.apply(this, args);
    if (String(args[0]).includes(f.sessionId)) { started(); await blocked; }
    return handle;
  };
  t.after(() => { fs.promises.open = originalOpen; });
  const copying = f.exportInit();
  await opened;
  const queuedUpload = f.uploadInit();
  const cleaned = f.cleanup();
  release();
  assert.equal((await copying).ok, false);
  assert.equal((await queuedUpload).ok, false);
  assert.equal((await cleaned).result.revoked, true);
  assert.equal(fs.existsSync(f.cache), false);
});

test('ordinary cache cleanup retains reusable legacy transfer ids and fresh ids remain independent', async (t) => {
  const f = fixture(t);
  assert.equal((await f.uploadInit()).ok, true);
  assert.equal((await f.cleanup(false)).ok, true);
  assert.equal((await f.uploadInit()).ok, true);
  assert.equal((await f.cleanup()).ok, true);
  const freshId = crypto.randomUUID();
  assert.equal((await chatSessionTransfer({ operation: 'upload-init', chatId: freshId, ...f.metadata })).ok, true);
});
