import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { Readable } from 'node:stream';
import test from 'node:test';
import ts from 'typescript';
import { fixture, admin, outsider } from './agent-config-store-test-fixture.mjs';
import { groupInitializationLoader } from './group-initialization-test-loader.mjs';

const require = createRequire(import.meta.url);
function load(path, mocks) {
  const source = fs.readFileSync(new URL(path, import.meta.url), 'utf8');
  const { outputText } = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX } });
  const module = { exports: {} };
  new Function('require', 'module', 'exports', outputText)((id) => mocks[id] ?? require(id), module, module.exports);
  return module.exports;
}
const { UserAgentConfigError } = groupInitializationLoader()('module/agent-configs/files.ts');
const http = load('../module/agent-configs/http.ts', {
  'server-only': {},
  'next/server': {},
  '../teams/http': {},
  '../user-agent-configs/registry': { UserAgentConfigError },
  '../user-bots/config-errors': {},
  './service': {},
  './version': {},
});
const deleteRequest = (body) => new Request('http://localhost/api/user/agent-configs/7', {
  method: 'DELETE', ...(body === undefined ? {} : { body, duplex: 'half' }),
});

test('body reader treats absent bodies and empty request streams identically', async () => {
  for (const request of [deleteRequest(), deleteRequest(''), deleteRequest(Readable.toWeb(Readable.from([])))]) {
    assert.deepEqual(await http.readAgentConfigBody(request), {});
    assert.equal(request.body?.locked ?? false, false);
  }
});

test('body reader still rejects malformed JSON and non-object payloads', async () => {
  for (const body of [' ', '{', 'null', '[]', 'false', '1', '"text"', new Uint8Array([0xff])]) {
    await assert.rejects(http.readAgentConfigBody(deleteRequest(body)), {
      message: '请求必须是有效 JSON object', status: 400,
    });
  }
  assert.deepEqual(await http.readAgentConfigBody(deleteRequest('{"expectedVersion":"v1"}')), { expectedVersion: 'v1' });
});

test('DELETE with team schema enabled accepts an empty stream and preserves version checks', async () => {
  const calls = [];
  const actor = { ssoId: 'signed-in-owner' };
  const route = load('../app/api/user/agent-configs/[agentId]/route.ts', {
    'next/headers': { cookies: () => ({ get: () => ({ value: 'token' }) }) },
    'next/server': { NextResponse: { json: (body, options) => ({ body, status: options?.status ?? 200 }) } },
    '@/module/auth': { SESSION_COOKIE_NAME: 'session', parseSession: () => actor },
    '@/module/agent-configs/schema': { teamAgentConfigSchemaAvailable: async () => true },
    '@/module/agent-configs/http': http,
    '@/module/user-agent-configs/registry': { UserAgentConfigError },
    '@/module/agent-configs/service': {
      getAgentConfig: async () => ({ version: 'current-version' }),
      operateAgentConfig: async (...args) => {
        calls.push(args);
        if (args[1].expectedVersion === 'stale-version') throw new UserAgentConfigError('配置已变化', 409, 'CONFIG_CHANGED');
        return { ok: true };
      },
    },
  });
  const run = (body) => route.DELETE(deleteRequest(body), { params: { agentId: '7' } });
  assert.equal((await run(Readable.toWeb(Readable.from([])))).status, 200);
  assert.deepEqual(calls[0], [actor, { operation: 'delete', scope: 'personal', id: 7, expectedVersion: 'current-version' }]);
  const stale = await run('{"expectedVersion":"stale-version"}');
  assert.equal(stale.status, 409);
  assert.equal(stale.body.code, 'CONFIG_CHANGED');
  const malformed = await run('{');
  assert.equal(malformed.status, 400);
  assert.equal(calls.length, 2);
});

test('owner deletes the source and all references atomically, preserving independent snapshots', async () => {
  const f = fixture();
  const source = await f.registry.createUserAgentConfig(admin.ssoId, 'Source');
  const token = await f.registry.shareUserAgentConfig(admin.ssoId, source.id);
  const link = await f.registry.importUserAgentConfig(outsider.ssoId, token, 'symlink');
  const snapshot = await f.registry.importUserAgentConfig(outsider.ssoId, token, 'snapshot');
  await f.registry.deleteUserAgentConfig(admin.ssoId, source.id);
  assert.equal(await f.registry.resolveVisibleUserAgentConfig(outsider.ssoId, link.id), null);
  assert.equal((await f.registry.resolveVisibleUserAgentConfig(outsider.ssoId, snapshot.id)).readonly, false);
  assert.equal(f.state.imports.length, 0);
});
test('import removal affects only the caller and bound Bots block source deletion and unlink', async () => {
  const f = fixture();
  const source = await f.registry.createUserAgentConfig(admin.ssoId, 'Source');
  const token = await f.registry.shareUserAgentConfig(admin.ssoId, source.id);
  await f.registry.importUserAgentConfig(outsider.ssoId, token, 'symlink');
  f.state.bots.push({ id: 3, agent_config_id: source.globalId, owner_sso_id: outsider.ssoId });
  await assert.rejects(f.registry.deleteUserAgentConfig(admin.ssoId, source.id), { code: 'AGENT_IN_USE' });
  await assert.rejects(f.registry.deleteUserAgentConfig(outsider.ssoId, source.id), { code: 'AGENT_IN_USE' });
  f.state.bots.length = 0;
  await f.registry.deleteUserAgentConfig(outsider.ssoId, source.id);
  assert.equal(f.state.imports.length, 0); assert.equal(f.state.personal.size, 1);
});
test('missing ownership and database failures cannot delete a source', async () => {
  const f = fixture();
  const source = await f.registry.createUserAgentConfig(admin.ssoId, 'Source');
  await assert.rejects(f.registry.deleteUserAgentConfig(outsider.ssoId, source.id), { code: 'AGENT_NOT_FOUND' });
  await assert.rejects(f.registry.lockVisibleUserAgentConfig(f.transaction, outsider.ssoId, source.id), { code: 'AGENT_NOT_FOUND' });
  await assert.rejects(f.registry.deleteUserAgentConfig(admin.ssoId, 999), { code: 'AGENT_NOT_FOUND' });
  f.state.failWrite = true;
  await assert.rejects(f.registry.deleteUserAgentConfig(admin.ssoId, source.id), /database failure/);
  assert.equal(f.state.personal.size, 1);
});

test('DELETE route validates session and ID and derives owner from session', async () => {
  const calls = [];
  let actor = null;
  const api = { UserAgentConfigError };
  const route = load('../app/api/user/agent-configs/[agentId]/route.ts', {
    'next/headers': { cookies: () => ({ get: () => ({ value: 'token' }) }) },
    'next/server': { NextResponse: { json: (body, options) => ({ body, status: options?.status ?? 200 }) } },
    '@/module/auth': { SESSION_COOKIE_NAME: 'session', parseSession: () => actor },
    '@/module/agent-configs/service': {},
    '@/module/agent-configs/schema': { teamAgentConfigSchemaAvailable: async () => false },
    '@/module/agent-configs/http': {},
    '@/module/user-agent-configs/registry': {
      UserAgentConfigError: api.UserAgentConfigError,
      deleteUserAgentConfig: async (...args) => { calls.push(args); if (args[1] === 8) throw new api.UserAgentConfigError('in use', 409, 'AGENT_IN_USE'); },
    },
  });
  const request = new Request('http://localhost/api/user/agent-configs/7', { method: 'DELETE' });
  const run = (agentId) => route.DELETE(request, { params: { agentId } });
  assert.equal((await run('7')).status, 401);
  actor = { ssoId: 'signed-in-owner' };
  for (const id of ['0', '-1', 'NaN', '1.5', '9007199254740992']) assert.equal((await run(id)).status, 400);
  assert.equal(calls.length, 0);
  assert.equal((await run('7')).status, 200);
  assert.deepEqual(calls[0], ['signed-in-owner', 7]);
  assert.equal((await run('8')).status, 409);
});

function deleteButton(agent, onDeleted) {
  let confirmation;
  const messages = [];
  const ui = load('../app/components/DeleteAgentConfigButton.tsx', {
    '@ant-design/icons': { DeleteOutlined: () => null },
    antd: { Button: 'button', App: { useApp: () => ({
      modal: { confirm: (value) => { confirmation = value; } },
      message: { success: (value) => messages.push(value), error: (value) => messages.push(value) },
    }) } },
    react: { useState: () => [false, () => {}], useRef: (value) => ({ current: value }), useEffect: () => {} },
    './agent-configs/useScopedConfirm': { useScopedConfirm: () => (value) => { confirmation = value; } },
    '../lib/basePath': { withBase: (path) => `/weacon${path}` },
  });
  const button = ui.DeleteAgentConfigButton({ agent, dirty: true, disabled: false, onDeleted });
  button.props.onClick();
  return { confirmation, messages };
}

test('UI confirms destructive effects before requesting deletion, then updates selection', async (t) => {
  const requests = [], deleted = [];
  t.mock.method(globalThis, 'fetch', async (...args) => {
    requests.push(args);
    return Response.json({ ok: true });
  });
  const ui = deleteButton({ id: 7, name: 'Review', readonly: false }, (id) => deleted.push(id));
  assert.equal(requests.length, 0);
  assert.match(ui.confirmation.content, /分享链接.*软链.*失效/);
  assert.match(ui.confirmation.content, /未保存的修改/);
  await ui.confirmation.onOk();
  assert.deepEqual(requests, [['/weacon/api/user/agent-configs/7', { method: 'DELETE' }]]);
  assert.deepEqual(deleted, [7]);
});

test('UI explains import removal and preserves the list on failure', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => Response.json({ ok: false, error: 'Agent 正被 Bot 使用' }, { status: 409 }));
  const deleted = [];
  const ui = deleteButton({ id: 7, name: 'Imported', readonly: true }, (id) => deleted.push(id));
  assert.equal(ui.confirmation.okText, '移除');
  assert.match(ui.confirmation.content, /不影响来源 Agent/);
  await assert.rejects(ui.confirmation.onOk(), /Bot/);
  assert.deepEqual(deleted, []);
  assert.deepEqual(ui.messages, ['Agent 正被 Bot 使用']);
});
