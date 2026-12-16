import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import ts from 'typescript';

function fixture(owner = true, pending = {}) {
  const calls = [];
  const modules = {
    'next/server': { NextResponse: { json: (body, init) => Response.json(body, init) } },
    'next/headers': { cookies: () => ({ get: () => ({ value: 'session' }) }) },
    '@/module/auth': { SESSION_COOKIE_NAME: 'session', parseSession: () => ({ ssoId: 'viewer' }) },
    '@/module/agents/registry': {
      getAgent: async () => ({ owner_sso_id: owner ? 'viewer' : 'other' }),
      dispatchAction: async (...args) => {
        calls.push(args);
        return { ok: true, status: 200, actionId: 'install-one', body: { ok: true, result: { accepted: true } } };
      },
    },
    '@/module/devbox/keys': {}, '@/module/super-admin': {},
    '@/module/agents/access': { canUseDevbox: async () => true },
    '@/module/agents/update': { hasPendingDeviceUpdate: async () => pending.update === true },
    '@/module/agents/restart': { hasPendingRestart: async () => pending.restart === true },
  };
  const source = readFileSync(new URL('../app/api/agents/[id]/action/route.ts', import.meta.url), 'utf8');
  const code = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  const exports = {};
  new Function('exports', 'require', code)(exports, name => { assert.ok(name in modules, name); return modules[name]; });
  return {
    calls,
    request: (type, payload) => exports.POST(new Request('http://test/api/agents/device/action', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ type, payload }),
    }), { params: { id: 'device' } }),
  };
}

test('shared device access never authorizes machine plugin inspection, installation or removal', async () => {
  const f = fixture(false);
  for (const type of ['plugin-install', 'plugin-status', 'plugin-uninstall']) {
    assert.equal((await f.request(type, { providers: ['codex'] })).status, 403);
  }
  assert.equal(f.calls.length, 0);
});

test('plugin uninstall accepts an owner request without forwarding client-supplied targets', async () => {
  const f = fixture();
  const response = await f.request('plugin-uninstall', { providers: ['codex'], providerHome: '/untrusted' });
  assert.equal(response.status, 202);
  assert.deepEqual(f.calls[0][1], { type: 'plugin-uninstall', payload: undefined });
  for (const pending of [{ update: true }, { restart: true }]) {
    const f = fixture(true, pending);
    assert.equal((await f.request('plugin-uninstall')).status, 409);
    assert.equal(f.calls.length, 0);
  }
});

test('plugin install validates providers, strips untrusted fields and returns asynchronous acceptance', async () => {
  const f = fixture();
  for (const providers of [[], ['dsh'], 'codex', ['codex; touch /tmp/untrusted']]) {
    assert.equal((await f.request('plugin-install', { providers })).status, 400);
  }
  assert.equal(f.calls.length, 0);
  const response = await f.request('plugin-install', { providers: ['codex', 'codex', 'traex'], command: 'ignored', providerHome: '/untrusted' });
  assert.equal(response.status, 202);
  assert.deepEqual(f.calls[0][1], { type: 'plugin-install', payload: { providers: ['codex', 'traex'] } });
  assert.equal((await f.request('plugin-status')).status, 200);
  assert.equal(f.calls[1][2].timeoutMs, 70_000);
});
