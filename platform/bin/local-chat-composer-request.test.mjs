import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import ts from 'typescript';

function fixture(respond) {
  const timers = new Map();
  const calls = [];
  let nextId = 0;
  const exports = {};
  const browser = {
    setTimeout: (callback, delay) => { const id = ++nextId; timers.set(id, { callback, delay }); return id; },
    clearTimeout: id => timers.delete(id),
  };
  const source = readFileSync(new URL('../app/components/LocalChatComposer.tsx', import.meta.url), 'utf8');
  const code = ts.transpileModule(source, { compilerOptions: {
    target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX,
  } }).outputText;
  new Function('exports', 'require', 'window', 'fetch', `${code}\nexports.request = requestControl;`)(
    exports, () => ({}), browser, (url, options) => { calls.push({ url, options }); return respond(url, options); },
  );
  return { request: exports.request, calls, timers };
}

test('a successful local control request clears its deadline and never caches the response', async () => {
  const f = fixture(async () => ({ ok: true, status: 200, json: async () => ({ delivery: { status: 'accepted' } }) }));
  const result = await f.request('/control', { method: 'POST', body: 'original-message' });
  assert.equal(result.value.delivery.status, 'accepted');
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].options.body, 'original-message');
  assert.equal(f.calls[0].options.cache, 'no-store');
  assert.equal(f.timers.size, 0);
});

test('an unanswered POST is aborted after 20 seconds without replaying the message', async () => {
  const f = fixture((_url, { signal }) => new Promise((_resolve, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  }));
  const pending = f.request('/control', { method: 'POST', body: 'stable-message-id' });
  const rejected = assert.rejects(pending, { name: 'AbortError' });
  const deadline = [...f.timers.values()][0];
  assert.equal(deadline.delay, 20_000);
  deadline.callback();
  await rejected;
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].options.body, 'stable-message-id');
  assert.equal(f.timers.size, 0);
});

test('the deadline also bounds a stalled response body, and unmount can cancel a receipt lookup', async () => {
  const f = fixture(async (_url, { signal }) => ({ json: () => new Promise((_resolve, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  }) }));
  const controller = new AbortController();
  const lookup = f.request('/control?messageId=original', {}, controller);
  await Promise.resolve();
  const rejected = assert.rejects(lookup, { name: 'AbortError' });
  controller.abort();
  await rejected;
  assert.equal(f.timers.size, 0);
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].url, '/control?messageId=original');
});
