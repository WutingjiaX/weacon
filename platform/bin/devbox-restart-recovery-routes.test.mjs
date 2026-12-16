import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import ts from 'typescript';

function load(file, modules, globals = {}) {
  const exports = {};
  const source = readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
  const code = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  new Function('exports', 'require', ...Object.keys(globals), code)(exports, (name) => {
    assert.ok(Object.hasOwn(modules, name), `unexpected import ${name}`); return modules[name];
  }, ...Object.values(globals));
  return exports;
}

test('report recovery runs only after authenticated agent upsert', async () => {
  for (const authorized of [false, true]) {
    const calls = [];
    const api = load('app/api/agents/report/route.ts', {
      'next/server': { NextResponse: Response },
      '@/module/agents/registry': { upsertAgent: async () => { calls.push('upsert'); } },
      '@/module/devbox/keys': { resolveOwnerForReport: async () => ({ ok: authorized, ownerSsoId: authorized ? 'owner' : undefined }) },
      '@/module/analytics/events': {},
      '@/module/scheduled-tasks/runtime': { startScheduledTaskRuntime() {} },
      '@/module/agents/restart': { resumeAgentRestarts: (id) => { assert.equal(id, 'agent'); calls.push('resume'); } },
    });
    const response = await api.POST(new Request('https://test', { method: 'POST', body: JSON.stringify({ agentId: 'agent', ip: '127.0.0.1', port: 1000, auth: 'key' }) }));
    assert.equal(response.status, authorized ? 200 : 401);
    assert.deepEqual(calls, authorized ? ['upsert', 'resume'] : []);
  }
});

test('WS registration and valid heartbeats resume work; rejected connections do not', async () => {
  const calls = [];
  let validHeartbeat = true;
  const api = load('app/api/agents/ws-gateway/route.ts', {
    'node:crypto': { randomUUID: () => 'connection' },
    '@/module/devbox/desktop-link': { registerDesktopWsLink: async () => false, DesktopLinkError: class extends Error {} },
    '@/module/devbox/keys': { resolveOwnerForWsReport: async () => ({ ok: true, ownerSsoId: 'owner', deviceType: 'devbox' }) },
    '@/module/agents/restart': { resumeAgentRestarts: (id) => { assert.equal(id, 'agent'); calls.push('resume'); } },
    '@/module/agents/ws-channel': {
      registerWsAgent: async () => { calls.push('register'); }, connectWsAgent: async () => { calls.push('connect'); },
      heartbeatWsAgent: async () => validHeartbeat, WS_PROTOCOL_VERSION: 1,
    },
  }, { process: { env: { WEACON_AGENT_WS_GATEWAY_SECRET: 'secret' } } });
  const request = (body, authorized = true) => new Request('https://test', {
    method: 'POST', headers: authorized ? { authorization: 'Bearer secret' } : {},
    body: JSON.stringify({ agentId: 'agent', connectionId: 'connection', ...body }),
  });
  assert.equal((await api.POST(request({ operation: 'authenticate', instanceId: 'instance', auth: 'key' }))).status, 200);
  assert.deepEqual(calls, ['register', 'connect', 'resume']);
  calls.length = 0;
  assert.equal((await api.POST(request({ operation: 'heartbeat' }))).status, 200);
  assert.deepEqual(calls, ['resume']);
  calls.length = 0;
  validHeartbeat = false;
  assert.equal((await api.POST(request({ operation: 'heartbeat' }))).status, 409);
  assert.equal((await api.POST(request({ operation: 'heartbeat' }, false))).status, 401);
  assert.deepEqual(calls, []);
});
