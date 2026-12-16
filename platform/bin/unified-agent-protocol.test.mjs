import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import ts from 'typescript';
import { fixture, admin, member, outsider, observer } from './agent-config-store-test-fixture.mjs';

const v2 = (f, actor, input) => f.service.operateAgentConfig(actor, { protocolVersion: 2, ...input });
test('unified protocol creates both types with a shared revision contract and enforces ownership', async () => {
  const f = fixture();
  const personal = (await v2(f, admin, { operation: 'create', type: 'personal', name: 'Same', requestId: 'personal' })).agent;
  const team = (await v2(f, admin, { operation: 'create', type: 'team', teamId: 1, name: 'Same', requestId: 'team' })).agent;
  assert.notEqual(personal.id, team.id); assert.equal(personal.version, 'agent:1'); assert.equal(team.version, 'agent:1');
  assert.equal(personal.type, 'personal'); assert.equal(team.type, 'team'); assert.equal(team.scope, undefined);
  for (const config of [personal, team]) {
    const saved = (await v2(f, admin, { operation: 'update', id: config.id, expectedVersion: config.version, agentsMd: 'changed' })).agent;
    assert.equal(saved.version, 'agent:2');
    await assert.rejects(v2(f, admin, { operation: 'update', id: config.id, expectedVersion: config.version, name: 'Stale' }), { code: 'CONFIG_CHANGED' });
    assert.equal((await v2(f, admin, { operation: 'update', id: config.id, expectedVersion: saved.version, agentsMd: 'changed' })).agent.version, 'agent:2');
  }
  await assert.rejects(v2(f, outsider, { operation: 'get', id: personal.id }), { code: 'AGENT_NOT_FOUND' });
  await assert.rejects(v2(f, outsider, { operation: 'get', id: team.id }), { code: 'TEAM_NOT_FOUND' });
  assert.equal((await v2(f, observer, { operation: 'get', id: team.id })).agent.capabilities.canEdit, false);
  await assert.rejects(v2(f, observer, { operation: 'update', id: team.id, expectedVersion: 'agent:2', name: 'Forbidden' }), { code: 'TEAM_AGENT_READ_ONLY' });
});
test('V2 members can update, copy and delete with version checks', async () => {
  const f = fixture();
  const team = (await v2(f, admin, { operation: 'create', type: 'team', teamId: 1, name: 'Source', requestId: 'team' })).agent;
  const { agent } = await v2(f, member, { operation: 'update', id: team.id, expectedVersion: team.version, agentsMd: 'Member edit' });
  assert.equal(agent.version, 'agent:2');
  assert.equal(agent.capabilities.canEdit, true);
  assert.equal(agent.capabilities.canDelete, true);
  const copy = await v2(f, member, { operation: 'copy', type: 'team', teamId: 1, sourceId: team.id, sourceVersion: agent.version,
    name: 'Copy', requestId: 'member-copy' });
  await assert.rejects(v2(f, member, { operation: 'delete', id: team.id, expectedVersion: team.version }), { code: 'CONFIG_CHANGED' });
  await v2(f, member, { operation: 'delete', id: team.id, expectedVersion: agent.version });
  assert.equal((await v2(f, member, { operation: 'get', id: copy.agent.id })).agent.agentsMd, 'Member edit');
});
test('protocol namespaces, target ownership and expected versions never fall through', async () => {
  const f = fixture();
  const config = (await v2(f, admin, { operation: 'create', type: 'personal', name: 'Agent', requestId: 'create' })).agent;
  for (const input of [{ protocolVersion: 3, operation: 'get', id: config.id },
    { operation: 'get', scope: 'personal', id: config.id }, { operation: 'get', type: 'team', id: config.id },
    { operation: 'get', teamId: 1, id: config.id }, { operation: 'update', id: config.id, expectedVersion: 'team:1' },
    { operation: 'update', id: config.id, expectedUpdatedAt: config.updatedAt }, { operation: 'get', type: 'unknown', id: config.id }]) {
    await assert.rejects(v2(f, admin, input));
  }
  assert.equal((await v2(f, admin, { operation: 'context' })).capabilities.unifiedAgentConfigs, 2);
  const listed = await v2(f, admin, { operation: 'list', type: 'personal' });
  assert.deepEqual(listed.agents.map((item) => item.id), [config.id]);
});
test('shared copy checks both ownership policies, source version, request identity and independent content', async () => {
  const f = fixture();
  const source = (await v2(f, admin, { operation: 'create', type: 'team', teamId: 1, name: 'Source', agentsMd: 'original', skills: [], requestId: 'create' })).agent;
  const input = { operation: 'copy', type: 'personal', sourceId: source.id, sourceVersion: source.version, name: 'Snapshot', requestId: 'copy' };
  const copy = (await v2(f, admin, input)).agent;
  assert.equal((await v2(f, admin, input)).agent.id, copy.id);
  await assert.rejects(v2(f, admin, { ...input, name: 'Another' }), { code: 'REQUEST_CONFLICT' });
  await v2(f, admin, { operation: 'update', id: source.id, expectedVersion: source.version, agentsMd: 'changed' });
  assert.equal((await v2(f, admin, { operation: 'get', id: copy.id })).agent.agentsMd, 'original');
  await assert.rejects(v2(f, admin, { ...input, requestId: 'stale' }), { code: 'CONFIG_CHANGED' });
  await assert.rejects(v2(f, outsider, { ...input, requestId: 'no-source-access' }), { code: 'TEAM_NOT_FOUND' });
  await assert.rejects(v2(f, observer, { ...input, type: 'team', teamId: 1, requestId: 'no-target-access' }), { code: 'TEAM_AGENT_READ_ONLY' });
  await v2(f, admin, { operation: 'delete', id: source.id, expectedVersion: 'agent:2' });
  assert.equal((await v2(f, admin, input)).agent.id, copy.id, 'replaying a successful copy remains possible after source deletion');
});
test('V2 personal snapshot retries use the saved receipt after source edits and deletion', async () => {
  const f = fixture();
  const source = (await v2(f, admin, { operation: 'create', type: 'personal', name: 'Source', agentsMd: 'original', skills: [], requestId: 'source' })).agent;
  const input = { operation: 'import-from-personal', type: 'team', teamId: 1,
    sourceId: source.id, sourceVersion: source.version, name: 'Snapshot', requestId: 'snapshot' };
  const imported = (await v2(f, admin, input)).agent;
  await v2(f, admin, { operation: 'update', id: source.id, expectedVersion: source.version, agentsMd: 'changed' });
  assert.equal((await v2(f, admin, input)).agent.id, imported.id);
  await v2(f, admin, { operation: 'delete', id: source.id, expectedVersion: 'agent:2' });
  const changes = f.state.changes.length;
  const replayed = (await v2(f, admin, input)).agent;
  assert.equal(replayed.id, imported.id);
  assert.equal(replayed.agentsMd, 'original');
  assert.equal(f.state.configs.size, 1);
  assert.equal(f.state.changes.length, changes, 'receipt replay must not create another audit or snapshot');
  await assert.rejects(v2(f, admin, { ...input, name: 'Changed request' }), { code: 'REQUEST_CONFLICT' });
  await assert.rejects(v2(f, admin, { ...input, requestId: 'new-request' }), { code: 'AGENT_NOT_FOUND' });
  f.state.members.find((member) => member.user_id === admin.email).role = 'member';
  assert.equal((await v2(f, admin, input)).agent.id, imported.id);
  f.state.members.find((member) => member.user_id === admin.email).role = 'observer';
  await assert.rejects(v2(f, admin, input), { code: 'TEAM_AGENT_READ_ONLY' });
});
test('V2 personal snapshot creation still checks source visibility, version and identity type', async () => {
  const f = fixture();
  const source = (await v2(f, outsider, { operation: 'create', type: 'personal', name: 'Private source', requestId: 'source' })).agent;
  const input = { operation: 'import-from-personal', type: 'team', teamId: 1,
    sourceId: source.id, sourceVersion: source.version, name: 'Snapshot', requestId: 'snapshot' };
  await assert.rejects(v2(f, admin, input), { code: 'AGENT_NOT_FOUND' });
  assert.equal(f.state.requests.has(`${admin.ssoId}:snapshot`), false);
  const owned = (await v2(f, admin, { operation: 'create', type: 'personal', name: 'Own source', requestId: 'owned' })).agent;
  await assert.rejects(v2(f, admin, { ...input, sourceId: owned.id, sourceVersion: 'agent:999' }), { code: 'CONFIG_CHANGED' });
  assert.equal(f.state.requests.has(`${admin.ssoId}:snapshot`), false);
  const team = (await v2(f, admin, { operation: 'create', type: 'team', teamId: 1, name: 'Team source', requestId: 'team' })).agent;
  await assert.rejects(v2(f, admin, { ...input, sourceId: team.id }), { code: 'AGENT_NOT_FOUND' });
  assert.equal(f.state.configs.size, 1);
});
test('V2 browser endpoint requires authenticated identity and fixes the protocol before dispatch', async () => {
  let actor = null;
  const calls = [];
  const source = readFileSync(new URL('../app/api/agent-configs/route.ts', import.meta.url), 'utf8');
  const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  const errors = new (class { UserAgentConfigError = class extends Error { constructor(message, status = 400) { super(message); this.status = status; } }; })();
  const modules = {
    'next/server': { NextResponse: { json: (body, options) => ({ body, status: options?.status ?? 200 }) } },
    '@/module/teams/http': { currentTeamIdentity: () => actor },
    '@/module/agent-configs/service': { operateAgentConfig: async (...args) => { calls.push(args); return { ok: true }; } },
    '@/module/agent-configs/http': { readAgentConfigBody: (request) => request.json(), agentConfigFailure: (error) => ({ status: error.status }) },
    '@/module/agent-configs/files': errors,
  };
  const exports = {};
  new Function('exports', 'require', compiled)(exports, (key) => { assert.ok(key in modules); return modules[key]; });
  const request = (body) => new Request('http://localhost/api/agent-configs', { method: 'POST', body: JSON.stringify(body) });
  assert.equal((await exports.POST(request({ operation: 'context' }))).status, 401);
  actor = admin;
  assert.equal((await exports.POST(request({ operation: 'context' }))).status, 200);
  assert.deepEqual(calls[0], [admin, { operation: 'context', protocolVersion: 2 }]);
  assert.equal((await exports.POST(request({ operation: 'context', protocolVersion: 1 }))).status, 400);
  assert.equal(calls.length, 1);
});
