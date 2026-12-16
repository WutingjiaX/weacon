import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn, execFile } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { publishLocalControl } from '../dist/local-control.js';
import { configureHome, fingerprint } from '../dist/local-chats/store.js';
import { hookSource } from '../dist/local-chats/hook-resource.js';
import { localAgentToolContext } from '../dist/local-chats/tool-context.js';
import { verifyLocalSessionProof } from '../dist/local-chats/session-proof.js';

const execute = promisify(execFile);
const server = fileURLToPath(new URL('../dist/mcp/local-agent-server.js', import.meta.url));
const forbiddenEnvironment = ['WEACON_MANAGED_SESSION', 'WEACON_TASK_CONTEXT_TOKEN', 'WEACON_CHAT_ID', 'WEACON_TASK_ID'];

async function toolClient(t, provider, home, env) {
  const child = spawn(process.execPath, [server, provider, home], { env, stdio: ['pipe', 'pipe', 'inherit'] });
  t.after(async () => { child.stdin.end(); if (child.exitCode === null) await once(child, 'exit'); });
  const lines = createInterface({ input: child.stdout });
  const pending = new Map();
  lines.on('line', (line) => {
    const { id, result } = JSON.parse(line);
    const complete = pending.get(id);
    if (complete) { pending.delete(id); complete(result); }
  });
  let lastId = 0;
  return (method, params) => new Promise((resolve) => {
    const id = ++lastId;
    pending.set(id, resolve);
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });
}

test('native hooks and stdio tools prove the same local session without prompt credentials', { timeout: 20_000 }, async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'weacon-mcp-local-agent-'));
  const oldHome = process.env.HOME;
  process.env.HOME = root;
  const env = { ...process.env };
  for (const key of forbiddenEnvironment) delete env[key];
  t.after(async () => {
    if (oldHome === undefined) delete process.env.HOME;
    else process.env.HOME = oldHome;
    await fs.rm(root, { recursive: true, force: true });
  });
  const observations = [];
  const calls = [];
  let acknowledgeObservations = true;
  const broker = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    try {
      assert.equal(req.headers.authorization, `Bearer ${control.token}`);
      const input = JSON.parse(Buffer.concat(chunks).toString());
      let value;
      if (req.url.endsWith('/tool-attestation')) value = localAgentToolContext('attest', input);
      else if (req.url.endsWith('/tool-context')) value = localAgentToolContext('resolve', input);
      else if (req.url.endsWith('/observe')) {
        observations.push(input);
        if (!acknowledgeObservations) { req.socket.destroy(); return; }
        value = { ok: true };
      } else if (req.url.endsWith('/agent')) {
        const session = verifyLocalSessionProof(input.sessionProof);
        calls.push({ session, operation: input.operation, agentRef: input.agentRef, resource: input.resource });
        value = { ok: true, activationId: 'test-activation', operation: input.operation };
      } else value = { ok: true };
      res.end(JSON.stringify(value));
    } catch (error) {
      res.writeHead(400);
      res.end(JSON.stringify({ ok: false, error: error.message }));
    }
  }).listen(0, '127.0.0.1');
  await once(broker, 'listening');
  t.after(() => broker.close());
  const control = publishLocalControl(broker.address().port, undefined, fingerprint());
  const hook = path.join(root, 'hook.cjs');
  await fs.writeFile(hook, hookSource);
  async function nativeHook(provider, providerHome, event, body) {
    const child = spawn(process.execPath, [hook, '--provider', provider, '--provider-home', providerHome, '--event', event, '--agent-tools'],
      { env, stdio: ['pipe', 'pipe', 'inherit'] });
    const parts = [];
    child.stdout.on('data', (chunk) => parts.push(chunk));
    child.stdin.end(JSON.stringify({ cwd: root, ...body }));
    const [code] = await once(child, 'close');
    assert.equal(code, 0);
    return Buffer.concat(parts).toString();
  }
  const registration = async (name) => {
    const home = path.join(root, name);
    await fs.mkdir(home);
    configureHome(name, home, true);
    return home;
  };

  await t.test('Codex accepts only a Hook-observed thread from native metadata', async (t) => {
    const home = await registration('codex');
    const sessionId = randomUUID();
    const invoke = await toolClient(t, 'codex', home, env);
    const listed = await invoke('tools/list');
    assert.deepEqual(listed.tools.map((tool) => tool.name), ['list', 'start', 'status', 'read']);
    const output = await nativeHook('codex', home, 'UserPromptSubmit', { session_id: sessionId });
    assert.equal(output.includes('session-proof'), false);
    assert.equal(observations.at(-1).sessionId, sessionId);
    assert.equal(await fs.stat(path.join(root, '.weacon', 'local-chats', 'queue')).catch(() => null), null);
    const call = (threadId, args = {}) => invoke('tools/call', { name: 'list', arguments: args, _meta: { threadId } });
    assert.equal((await call(randomUUID())).isError, true);
    assert.equal((await call(sessionId, { sessionId })).isError, true);
    const allowed = await call(sessionId);
    assert.deepEqual(JSON.parse(allowed.content[0].text), { ok: true, activationId: 'test-activation', operation: 'list' });
    assert.equal(allowed.content[0].text.includes(control.token), false);
    assert.equal(calls.at(-1).session.sessionId, sessionId);
    const ephemeral = randomUUID();
    await nativeHook('codex', home, 'UserPromptSubmit', { session_id: ephemeral, transcript_path: null });
    assert.equal((await call(ephemeral)).isError, true);
    const observedAt = Date.now() - 16 * 60_000;
    const expired = t.mock.method(Date, 'now', () => observedAt);
    try {
      localAgentToolContext('attest', { provider: 'codex', providerHome: home, bindingFingerprint: fingerprint(), cwd: root,
        sessionId, observedAt });
    } finally { expired.mock.restore(); }
    assert.equal((await call(sessionId)).isError, true);
    const transcriptPath = path.join(home, 'sessions', `rollout-${sessionId}.jsonl`);
    await nativeHook('codex', home, 'PreToolUse', { session_id: sessionId, tool_name: 'Bash', transcript_path: transcriptPath });
    assert.equal((await call(sessionId)).isError, true, 'other native tools cannot refresh Weacon context');
    await nativeHook('codex', home, 'PreToolUse', { session_id: ephemeral, tool_name: 'mcp__weacon_local_agent__list', transcript_path: null });
    assert.equal((await call(ephemeral)).isError, true);
    assert.equal(await nativeHook('codex', home, 'PreToolUse', {
      session_id: sessionId, tool_name: 'mcp__weacon_local_agent__list', transcript_path: transcriptPath,
    }), '', 'the Hook preserves native approval and arguments');
    assert.equal((await call(sessionId)).isError, undefined);
    assert.equal(calls.at(-1).session.transcriptPath, transcriptPath);
    acknowledgeObservations = false;
    await nativeHook('codex', home, 'Stop', { session_id: sessionId });
    const fallback = path.join(root, '.weacon', 'local-chats', 'queue',
      `${Date.parse(observations.at(-1).observedAt)}-${observations.at(-1).eventId}.json`);
    assert.equal(JSON.parse(await fs.readFile(fallback, 'utf8')).eventId, observations.at(-1).eventId);
    acknowledgeObservations = true;
  });

  await t.test('Claude reads tool-use identity from the matching hook and consumes it once', async (t) => {
    const home = await registration('claude-code');
    const invoke = await toolClient(t, 'claude-code', home, env);
    const id = randomUUID();
    const callId = 'toolu_' + randomUUID();
    const args = { scope: 'team', teamId: 5, agentId: 42 };
    const output = await nativeHook('claude-code', home, 'PreToolUse',
      { session_id: id, tool_name: 'mcp__weacon_local_agent__start', tool_use_id: callId, tool_input: args });
    assert.equal(output, '', 'the hook leaves native approvals and tool arguments alone');
    const call = (input, toolUseId = callId, name = 'start') => invoke('tools/call', { name, arguments: input,
      _meta: { 'claudecode/toolUseId': toolUseId } });
    assert.equal((await call(args, randomUUID())).isError, true);
    assert.equal((await call({ ...args, teamId: 6 })).isError, true);
    assert.equal((await call({}, callId, 'status')).isError, true);
    assert.equal((await call(args)).isError, undefined);
    assert.deepEqual(calls.at(-1).agentRef, args);
    assert.equal(calls.at(-1).session.sessionId, id);
    assert.equal((await call(args)).isError, true);
  });

  await t.test('Antigravity native hook grants exactly one operation including asset offset', async (t) => {
    const home = await registration('antigravity');
    const invoke = await toolClient(t, 'antigravity', home, env);
    const sessionId = randomUUID();
    const args = { path: 'AGENTS.md', offset: 65536 };
    const { toolReference } = localAgentToolContext('attest', { provider: 'antigravity', providerHome: home, sessionId,
      bindingFingerprint: fingerprint(), cwd: root, observedAt: Date.now(), callId: 'native-tool-call',
      tool: 'read', arguments: args });
    assert.equal(typeof toolReference, 'string');
    const call = (args) => invoke('tools/call', { name: 'read', arguments: { ...args, __weaconToolReference: toolReference } });
    assert.equal((await call({ ...args, offset: 0 })).isError, true);
    assert.equal((await call(args)).isError, undefined);
    assert.deepEqual(calls.at(-1).resource, args);
    assert.equal(calls.at(-1).session.sessionId, sessionId);
    assert.equal((await call(args)).isError, true);
  });

  // Verify the maintained config's wrapper is scannable by the native command in a clean environment.
  const { stdout } = await execute(process.execPath, ['--check', hook], { env });
  assert.equal(stdout, '');
});
