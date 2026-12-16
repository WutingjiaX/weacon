import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import test from 'node:test';
import { createSessionExportService, sessionExportError, sessionExportRange } from '../module/tasks/session-export-service.mjs';
import { isPublicSessionExportPath } from '../module/tasks/session-export-path.mjs';

const taskId = 'task-public-1234';
const chatId = 'chat-public-1234';
const sessionId = 'session-public-1234';
const contents = Buffer.from('{"raw":"session"}\n'.repeat(100000));
const sha256 = crypto.createHash('sha256').update(contents).digest('hex');
const scope = { taskId, chatId, sessionId, provider: 'codex', agentId: 'agent-public-1234' };

function setup(localSession) {
  const calls = [];
  const exports = new Map();
  const session = { ...scope, ...(localSession ? { localSession } : {}) };
  const service = createSessionExportService({
    loadSession: async (task, chat) => task === taskId && chat === chatId ? session : null,
    loadSessionById: async (id) => id === sessionId || id === chatId ? session : null,
    dispatch: async (agentId, action) => {
      calls.push({ agentId, ...action.payload });
      const input = action.payload;
      assert.equal(input.taskId, taskId);
      assert.equal(input.chatId, chatId);
      assert.equal(input.sessionId, sessionId);
      assert.deepEqual(input.localSession, localSession);
      if (input.operation === 'download-init') exports.set(input.exportId, {
        ...scope, exportId: input.exportId, status: 'ready', byteSize: contents.length, sha256,
      });
      if (!exports.has(input.exportId)) return { ok: false, status: 200, body: { ok: false, error: 'export not found or expired' } };
      if (input.operation === 'download-cleanup') exports.delete(input.exportId);
      const result = input.operation === 'download-read'
        ? { offset: input.offset, dataBase64: contents.subarray(input.offset, input.offset + input.length).toString('base64') }
        : exports.get(input.exportId);
      return { ok: true, status: 200, body: { ok: true, result } };
    },
  });
  const request = (suffix = '', headers = {}, signal) => new Request(
    `https://example.test/weacon/api/public/chat-session-exports/export${suffix}?${new URLSearchParams({ taskId, chatId })}`,
    { headers, signal },
  );
  const prepare = async () => {
    const response = await service.prepare(new Request('https://example.test', {
      method: 'POST', body: JSON.stringify({ taskId, chatId }),
    }));
    assert.equal(response.status, 202);
    return (await response.json()).exportId;
  };
  return { service, calls, exports, request, prepare };
}

test('only the exact export route family bypasses the login middleware', () => {
  const id = crypto.randomUUID();
  for (const pathname of ['/api/public/chat-session-exports', `/api/public/chat-session-exports/${id}`, `/api/public/chat-session-exports/${id}/file`]) {
    assert.equal(isPublicSessionExportPath(pathname), true);
  }
  for (const pathname of ['/api/public', '/api/public/chat-session-exports-other', '/api/tasks/chat/123/history', `/api/public/chat-session-exports/${id}/other`]) {
    assert.equal(isPublicSessionExportPath(pathname), false);
  }
});

test('creates, streams, resumes, and cleans an export with no Cookie or Authorization', async () => {
  const { service, calls, request, prepare } = setup();
  const id = await prepare();
  assert.equal((await service.status(request(), id)).status, 200);
  const response = await service.file(request(), id);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.equal(response.headers.get('content-length'), String(contents.length));
  assert.equal(response.headers.get('x-weacon-session-sha256'), sha256);
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), contents);
  const resume = await service.file(request('/file', { Range: 'bytes=1048576-', 'If-Range': `"${sha256}"` }), id);
  assert.equal(resume.status, 206);
  assert.equal(resume.headers.get('content-range'), `bytes 1048576-${contents.length - 1}/${contents.length}`);
  assert.deepEqual(Buffer.from(await resume.arrayBuffer()), contents.subarray(1048576));
  assert.ok(calls.filter((call) => call.operation === 'download-read').every((call) => call.length <= 768 * 1024));
  assert.equal((await service.cleanup(request(), id)).status, 200);
  assert.equal((await service.cleanup(request(), id)).status, 200);
  await assert.rejects(service.status(request(), id), { status: 410 });
});

test('every terminal download operation retains the private locator without exposing it in lookup', async () => {
  const localSession = { locatorId: 'native-locator', providerHomeKey: 'native-home', sessionId };
  const f = setup(localSession);
  const lookup = await f.service.lookup(new Request(`https://example.test/exports?sessionId=${sessionId}`));
  assert.deepEqual(await lookup.json(), { ok: true, taskId, chatId, sessionId, provider: 'codex' });
  const id = await f.prepare();
  await f.service.status(f.request(), id);
  const response = await f.service.file(f.request('/file'), id);
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), contents);
  await f.service.cleanup(f.request(), id);
  assert.equal(f.exports.size, 0);
  assert.ok(f.calls.every(call => call.localSession === localSession));
  assert.deepEqual(new Set(f.calls.map(call => call.operation)), new Set(['download-init', 'download-status', 'download-read', 'download-cleanup']));
});

test('anonymous native lookup returns only the exact download identity and never dispatches a turn or export', async () => {
  const f = setup();
  for (const id of [sessionId, chatId]) {
    const req = new Request(`https://example.test/api/public/chat-session-exports?sessionId=${id}`);
    const response = await f.service.lookup(req);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.deepEqual(await response.json(), { ok: true, taskId, chatId, sessionId, provider: 'codex' });
  }
  assert.deepEqual(f.calls, []);
  for (const [query, status] of [
    ['', 400], ['sessionId=../native', 400], ['sessionId=one&sessionId=two', 400],
    [`sessionId=${sessionId}&path=/etc/passwd`, 400], ['sessionId=missing-session', 404],
  ]) await assert.rejects(f.service.lookup(new Request(`https://example.test/exports?${query}`)), { status });
});

test('rejects bad task/chat pairs before dispatch, validates ranges, and obeys If-Range', async () => {
  const { service, calls, request, prepare } = setup();
  const bad = new Request('https://example.test', { method: 'POST', body: JSON.stringify({ taskId: 'wrong-task-123', chatId }) });
  await assert.rejects(service.prepare(bad), { status: 404 });
  assert.equal(calls.length, 0);
  const id = await prepare();
  const invalid = await service.file(request('/file', { Range: 'bytes=999999999-' }), id);
  assert.equal(invalid.status, 416);
  assert.equal(invalid.headers.get('content-range'), `bytes */${contents.length}`);
  const changed = await service.file(request('/file', { Range: 'bytes=10-', 'If-Range': '"wrong"' }), id);
  assert.equal(changed.status, 200);
  await changed.body.cancel();
  assert.deepEqual(sessionExportRange('bytes=-4', 10), { start: 6, end: 9 });
  assert.equal(sessionExportRange('bytes=0-1,3-4', 10), null);
  assert.equal(sessionExportRange('bytes=-', 10), null);
});

test('uses backpressure and cancellation without deleting the resumable snapshot', async () => {
  const { service, calls, exports, request, prepare } = setup();
  const id = await prepare();
  const abort = new AbortController();
  const response = await service.file(request('/file', {}, abort.signal), id);
  assert.equal(calls.filter((call) => call.operation === 'download-read').length, 0);
  const reader = response.body.getReader();
  assert.equal((await reader.read()).value.length, 768 * 1024);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(calls.filter((call) => call.operation === 'download-read').length, 1);
  abort.abort();
  await assert.rejects(reader.read(), /aborted/);
  assert.equal(exports.has(id), true);
});

test('an old Agent returns an actionable upgrade error', async () => {
  const service = createSessionExportService({
    loadSession: async () => scope,
    dispatch: async () => ({ ok: true, status: 200, body: { ok: false, error: 'unsupported operation: download-init' } }),
  });
  let response;
  try {
    await service.prepare(new Request('https://example.test', { method: 'POST', body: JSON.stringify({ taskId, chatId }) }));
  } catch (error) { response = sessionExportError(error); }
  assert.equal(response.status, 409);
  assert.match((await response.json()).error, /Agent needs an update/);
});
