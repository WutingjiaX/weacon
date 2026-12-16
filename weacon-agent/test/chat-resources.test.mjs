import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { chatResource, resolveReadyChatResource } from '../dist/actions/chat-resources.js';

function resourcePayload(operation, chatId, resourceId, extra = {}) {
  return { operation, chatId, resourceId, ...extra };
}

test('preserves JSON attachment bytes separately from its metadata sidecar', (t) => {
  const originalHome = process.env.HOME;
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'weacon-chat-resource-'));
  process.env.HOME = home;
  t.after(() => {
    process.env.HOME = originalHome;
    fs.rmSync(home, { recursive: true, force: true });
  });

  const chatId = '11111111-1111-4111-8111-111111111111';
  const resourceId = '22222222-2222-4222-8222-222222222222';
  const content = Buffer.from('{"trace":[{"role":"user","content":"hello"}]}\n');
  const sha256 = crypto.createHash('sha256').update(content).digest('hex');

  const init = chatResource(resourcePayload('upload-init', chatId, resourceId, {
    fileName: '0728.json',
    mimeType: 'application/json',
    byteSize: content.length,
    sha256,
  }));
  assert.equal(init.ok, true);

  const chunk = chatResource(resourcePayload('upload-chunk', chatId, resourceId, {
    offset: 0,
    dataBase64: content.toString('base64'),
  }));
  assert.equal(chunk.ok, true);

  const complete = chatResource(resourcePayload('upload-complete', chatId, resourceId));
  assert.equal(complete.ok, true);

  const { absolutePath } = resolveReadyChatResource(chatId, resourceId);
  assert.equal(path.extname(absolutePath), '.json');
  assert.deepEqual(fs.readFileSync(absolutePath), content);
  assert.notEqual(absolutePath, path.join(path.dirname(absolutePath), `${resourceId}.meta.json`));

  const read = chatResource(resourcePayload('read', chatId, resourceId));
  assert.equal(read.ok, true);
  assert.deepEqual(Buffer.from(read.result.dataBase64, 'base64'), content);

  const deleted = chatResource(resourcePayload('delete', chatId, resourceId));
  assert.equal(deleted.ok, true);
  assert.equal(deleted.result.deleted, true);
  assert.equal(fs.existsSync(absolutePath), false);
  assert.equal(fs.existsSync(path.join(path.dirname(absolutePath), `${resourceId}.meta.json`)), false);
});

test('imports an existing image from any absolute local path', (t) => {
  const originalHome = process.env.HOME;
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'weacon-chat-output-'));
  process.env.HOME = home;
  t.after(() => {
    process.env.HOME = originalHome;
    fs.rmSync(home, { recursive: true, force: true });
  });

  const taskId = '11111111-1111-4111-8111-111111111111';
  const chatId = '22222222-2222-4222-8222-222222222222';
  const resourceId = '33333333-3333-4333-8333-333333333333';
  const worktree = path.join(home, '.weacon', 'tasks', taskId, 'worktree');
  fs.mkdirSync(worktree, { recursive: true });
  const imagePath = path.join(worktree, 'result.png');
  const png = Buffer.alloc(24);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(png);
  png.writeUInt32BE(1, 16);
  png.writeUInt32BE(1, 20);
  fs.writeFileSync(imagePath, png);

  const imported = chatResource(resourcePayload('import-local', chatId, resourceId, {
    taskId,
    absolutePath: imagePath,
  }));
  assert.equal(imported.ok, true);
  assert.equal(imported.result.kind, 'image');
  assert.equal(imported.result.mimeType, 'image/png');
  assert.equal(imported.result.width, 1);

  const outside = path.join(home, 'outside.png');
  fs.writeFileSync(outside, png);
  const outsideImported = chatResource(resourcePayload('import-local', chatId, '44444444-4444-4444-8444-444444444444', {
    taskId,
    absolutePath: outside,
  }));
  assert.equal(outsideImported.ok, true);
  assert.equal(outsideImported.result.kind, 'image');
});

test('resolves relative image paths from the chat cwd inside the task worktree', (t) => {
  const originalHome = process.env.HOME;
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'weacon-chat-relative-output-'));
  process.env.HOME = home;
  t.after(() => {
    process.env.HOME = originalHome;
    fs.rmSync(home, { recursive: true, force: true });
  });

  const taskId = '55555555-5555-4555-8555-555555555555';
  const chatId = '66666666-6666-4666-8666-666666666666';
  const resourceId = '77777777-7777-4777-8777-777777777777';
  const cwd = path.join(home, '.weacon', 'tasks', taskId, 'worktree', 'repo', 'output');
  fs.mkdirSync(cwd, { recursive: true });
  const png = Buffer.alloc(24);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(png);
  png.writeUInt32BE(2, 16);
  png.writeUInt32BE(3, 20);
  fs.writeFileSync(path.join(cwd, 'result.png'), png);

  const imported = chatResource(resourcePayload('import-local', chatId, resourceId, {
    taskId,
    imagePath: 'result.png',
    relativeCwd: 'repo/output',
  }));
  assert.equal(imported.ok, true);
  assert.equal(imported.result.width, 2);
  assert.equal(imported.result.height, 3);

  const escaped = chatResource(resourcePayload('import-local', chatId, '88888888-8888-4888-8888-888888888888', {
    taskId,
    imagePath: '../../../../outside.png',
    relativeCwd: 'repo/output',
  }));
  assert.equal(escaped.ok, false);
});
