import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import ts from 'typescript';

function load(file, modules = {}, globals = {}) {
  const exports = {};
  const source = readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
  const code = ts.transpileModule(source, { compilerOptions: {
    module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true,
  } }).outputText;
  new Function('exports', 'require', ...Object.keys(globals), code)(exports, (name) => {
    assert.ok(Object.hasOwn(modules, name), `unexpected import ${name}`);
    return modules[name];
  }, ...Object.values(globals));
  return exports;
}

const binding = load('app/lib/devboxBinding.ts');
const input = { platformUrl: 'https://example.test/weacon', agentVersion: '1.2.3', auth: 'binding-key' };

test('source binding keeps the device key out of shell history and escapes the public URL', () => {
  for (const connectionType of ['ws', 'local', 'devbox', 'cloud-ide']) for (const modalKind of ['add', 'reconnect']) {
    const lines = binding.buildDevboxBindCommand({ ...input, connectionType, modalKind }).split('\n');
    assert.equal(binding.bindingDeviceType(connectionType), connectionType === 'local' ? 'local' : 'devbox');
    assert.equal(lines.length, 3);
    assert.equal(lines[0], 'pnpm install --frozen-lockfile && pnpm run build:agent');
    const flags = connectionType === 'local' || connectionType === 'ws' ? ' --ws' : connectionType === 'cloud-ide' ? ' --port 41888 --cloud-ide' : '';
    assert.equal(lines[1], "pnpm run cli start -b 'https://example.test/weacon'" + flags + ' --prompt-auth');
    assert.equal(lines[2], input.auth);
  }
  const tricky = binding.buildDevboxBindCommand({ ...input, connectionType: 'local', platformUrl: "https://example.test/x'foo" });
  assert.ok(tricky.includes("x'\\''foo'"));
});

function keysFixture(row) {
  const writes = [];
  const api = load('module/devbox/keys.ts', {
    'server-only': {}, 'node:crypto': crypto,
    '../rds': {
      queryOneWeaconRow: async () => row,
      executeWeacon: async (sql, args) => {
        writes.push({ sql, args });
        if (!row || row.consumed_at || row.expired || args[2] !== row.expected_device_type) return { affectedRows: 0 };
        row.consumed_at = 'now'; row.agent_id = args[0];
        return { affectedRows: 1 };
      },
    },
  });
  return { api, writes };
}

test('WS binding uses the key device type, consumes it once, and permits the same machine to reconnect', async () => {
  for (const deviceType of ['local', 'devbox']) {
    const f = keysFixture({ expected_device_type: deviceType, owner_sso_id: 'owner', consumed_at: null });
    const first = await f.api.resolveOwnerForWsReport('binding-key', 'agent');
    assert.equal(first.ok, true); assert.equal(first.deviceType, deviceType);
    assert.equal(first.ownerSsoId, 'owner'); assert.equal(first.newlyBound, true);
    assert.equal(f.writes[0].args[2], deviceType);
    assert.match(f.writes[0].sql, /expected_device_type = \?.*consumed_at IS NULL AND expires_at > CURRENT_TIMESTAMP/s);
    const second = await f.api.resolveOwnerForWsReport('binding-key', 'agent');
    assert.equal(second.ok, true); assert.equal(second.newlyBound, false);
    assert.equal((await f.api.resolveOwnerForWsReport('binding-key', 'other-agent')).ok, false);
  }
});

test('WS rejects missing, unknown, expired and unsupported keys, and direct binding still enforces its type', async () => {
  assert.equal((await keysFixture(null).api.resolveOwnerForWsReport('', 'agent')).ok, false);
  assert.equal((await keysFixture(null).api.resolveOwnerForWsReport('unknown', 'agent')).ok, false);
  assert.equal((await keysFixture({ expected_device_type: 'invalid' }).api.resolveOwnerForWsReport('key', 'agent')).ok, false);
  const local = { expected_device_type: 'local', owner_sso_id: 'owner', consumed_at: null };
  const expired = await keysFixture({ ...local, expired: true }).api.resolveOwnerForWsReport('key', 'agent');
  assert.equal(expired.ok, false); assert.equal(expired.reason, 'auth key expired');
  assert.equal((await keysFixture({ ...local }).api.resolveOwnerForReport('key', 'agent')).ok, false);
});

test('WS registration persists the authenticated device type on insert and reconnect, defaulting to DevBox', async () => {
  const writes = [];
  const api = load('module/agents/ws-channel.ts', {
    'server-only': {}, '../rds': { executeWeacon: async (sql, args) => { writes.push({ sql, args }); } },
    '../rds/schema': { ensureAgentWsSchema() {}, ensureAgentRuntimeSnapshotSchema() {} },
    './session-chunk-retention': {},
  });
  for (const deviceType of ['local', 'devbox', undefined]) {
    await api.registerWsAgent({ agentId: 'agent', ownerSsoId: 'owner', instanceId: 'instance', deviceType });
    const { sql, args } = writes.at(-1);
    assert.equal(args[5], deviceType ?? 'devbox');
    assert.equal((sql.match(/\?/g) ?? []).length, args.length);
    assert.match(sql, /device_type = VALUES\(device_type\)/);
    assert.match(sql, /transport_mode = 'reverse-ws'/);
  }
});

test('WS gateway passes the authenticated device type into registration and never trusts a caller type', async () => {
  for (const deviceType of ['local', 'devbox']) for (const authorized of [true, false]) {
    const registered = [];
    const route = load('app/api/agents/ws-gateway/route.ts', {
      'node:crypto': crypto,
      '@/module/devbox/desktop-link': { registerDesktopWsLink: async () => false, DesktopLinkError: class extends Error {} },
      '@/module/devbox/keys': { resolveOwnerForWsReport: async () => ({ ok: authorized, ownerSsoId: 'owner', deviceType }) },
      '@/module/agents/restart': { resumeAgentRestarts() {} },
      '@/module/agents/ws-channel': {
        registerWsAgent: async (agent) => registered.push(agent), connectWsAgent() {}, WS_PROTOCOL_VERSION: 1,
      },
    }, { process: { env: { WEACON_AGENT_WS_GATEWAY_SECRET: 'secret' } } });
    const req = new Request('https://example.test/weacon/api/agents/ws-gateway', {
      method: 'POST', headers: { authorization: 'Bearer secret' },
      body: JSON.stringify({ operation: 'authenticate', agentId: 'agent', instanceId: 'instance', auth: 'key', deviceType: 'spoofed' }),
    });
    assert.equal((await route.POST(req)).status, authorized ? 200 : 401);
    assert.equal(registered.length, authorized ? 1 : 0);
    if (authorized) assert.equal(registered[0].deviceType, deviceType);
  }
});

test('device lists do not apply the SSE lease to local WS machines', () => {
  for (const file of ['module/agents/status-sql.ts', 'module/agents/registry.ts']) {
    const source = readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
    const cases = source.match(/WHEN (?:a\.)?device_type = 'local'[^\n]*/g);
    assert.ok(cases?.length);
    for (const expression of cases) assert.match(expression, /AND (?:a\.)?transport_mode <> 'reverse-ws'/);
  }
});
