import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (file) => fs.readFileSync(path.join(root, file), 'utf8');

test('WS transport has isolated queues, gateway and explicit no-fallback routing', () => {
  const migration = read('module/rds/migrations/048_agent_ws_transport.sql');
  assert.match(migration, /weacon_ws_connections/);
  assert.match(migration, /weacon_ws_actions/);
  assert.match(migration, /weacon_ws_events/);
  assert.doesNotMatch(migration, /weacon_reverse_actions/);

  const dispatch = read('module/agents/registry.ts');
  const wsBranch = dispatch.indexOf("agent.transport_mode === 'reverse-ws'");
  const sseBranch = dispatch.indexOf("agent.device_type === 'local'");
  assert.ok(wsBranch > 0 && sseBranch > wsBranch);
  assert.match(dispatch.slice(wsBranch, sseBranch), /return dispatchWsAction/);
  assert.doesNotMatch(dispatch.slice(wsBranch, sseBranch), /proxyAwareFetch|dispatchReverseAction/);

  const gateway = read('bin/agent-channel-gateway.mjs');
  assert.match(gateway, /agent-channel-ws/);
  assert.match(gateway, /api\/agents\/ws-callback/);
  assert.doesNotMatch(gateway, /`\$\{platformUrl\}\/api\/callback`/);
  assert.doesNotMatch(gateway, /terminal-ws/);

  const deploy = read('bin/weacon-platform.js');
  assert.match(deploy, /WEACON_AGENT_WS_ENABLED === '1'/);
  assert.match(deploy, /rows\.find\(\(row\) => row\.version === AGENT_WS_VERSION\)/);
  assert.match(deploy, /agentWsMigration\.checksum !== AGENT_WS_CHECKSUM/);
  const server = read('bin/server.mjs');
  assert.match(server, /agent-channel-gateway.mjs/);
  assert.match(server, /agent-channel-ws/);
});
