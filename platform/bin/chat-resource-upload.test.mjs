import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import ts from 'typescript';

function uploader(response, checkRequest = () => {}) {
  const exports = {};
  const js = ts.transpileModule(fs.readFileSync(new URL('../app/components/ChatResources.tsx', import.meta.url), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
  }).outputText;
  new Function('exports', 'require', 'fetch', js)(exports, (name) => {
    if (name === 'antd') return { Typography: {} };
    if (name === '../lib/basePath') return { withBase: (path) => `/weacon${path}` };
    return {};
  }, async (url, init) => { checkRequest(url, init); return response; });
  return () => exports.uploadChatResource('chat-id', new File(['image'], 'image.png', { type: 'image/png' }));
}

test('image upload preserves multipart submission and successful resource responses', async () => {
  const resource = { resourceId: 'resource', kind: 'image', fileName: 'image.png' };
  const upload = uploader(Response.json({ ok: true, resource }), (url, init) => {
    assert.equal(url, '/weacon/api/tasks/chat/chat-id/resources');
    assert.equal(init.method, 'POST');
    assert.equal(init.body.get('file').name, 'image.png');
  });
  assert.deepEqual(await upload(), resource);
});

test('HTML proxy failures show HTTP status instead of leaking a JSON parser error', async () => {
  for (const status of [500, 502, 413]) {
    const upload = uploader(new Response('<html><h1>proxy error</h1></html>', { status }));
    await assert.rejects(upload(), (error) => {
      assert.match(error.message, new RegExp(`HTTP ${status}`));
      assert.doesNotMatch(error.message, /Unexpected token|<html>/);
      return true;
    });
  }
});

test('image upload retains the API error message', async () => {
  await assert.rejects(uploader(Response.json({ ok: false, error: '未登录' }, { status: 401 }))(), /未登录/);
});
