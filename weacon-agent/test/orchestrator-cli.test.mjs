import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import test from 'node:test';
import { getAgentId } from '../dist/identity.js';
import { publishLocalControl } from '../dist/local-control.js';
import { startServer } from '../dist/server.js';

const run = promisify(execFile);
const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
const requestId = '12345678-1234-1234-1234-123456789abc';

test('Orchestrator CLI selects a team and uses Task and turn credentials only through the local broker', async (t) => {
  const requests = [];
  const broker = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    requests.push({ url: req.url, headers: req.headers, body: JSON.parse(Buffer.concat(chunks).toString()) });
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ ok: true, status: 'queued' }));
  });
  await new Promise(resolve => broker.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => broker.close(resolve)));
  const env = {
    ...process.env, WEACON_AGENT_LOCAL_URL: `http://127.0.0.1:${broker.address().port}`,
    WEACON_TASK_CONTEXT_TOKEN: 'test-task-token', WEACON_CHAT_CREATION_TOKEN: 'test-turn-token',
  };
  const command = [cli, 'orchestrator', 'send', '--team-id', '12', '--chat', 'worker-chat',
    '--text', 'start checking', '--request-id', requestId, '--json'];
  const { stdout } = await run(process.execPath, command, { env });
  assert.deepEqual(JSON.parse(stdout), { ok: true, status: 'queued', requestId });
  assert.equal(requests[0].url, '/internal/orchestrator');
  assert.equal(requests[0].headers.authorization, 'Bearer test-task-token');
  assert.equal(requests[0].headers['x-weacon-chat-turn-token'], 'test-turn-token');
  assert.deepEqual(requests[0].body, { teamId: 12, input: { operation: 'send', chatId: 'worker-chat', text: 'start checking', requestId } });

  const untrustedTurn = { ...env };
  delete untrustedTurn.WEACON_CHAT_CREATION_TOKEN;
  await assert.rejects(run(process.execPath, command, { env: untrustedTurn }), (error) => {
    assert.equal(JSON.parse(error.stdout).status, 'rejected');
    return true;
  });
  assert.equal(requests.length, 1);

  await run(process.execPath, [cli, 'orchestrator', 'agents', '--team-id', '12', '--cursor', '19', '--json'], { env });
  assert.deepEqual(requests[1].body, { teamId: 12, input: { operation: 'agents', cursor: 19 } });
  await run(process.execPath, [cli, 'orchestrator', 'dispatch-agent', '--team-id', '12', '--agent', '21',
    '--text', 'Check the build', '--request-id', requestId, '--json'], { env });
  assert.deepEqual(requests[2].body, { teamId: 12, input: {
    operation: 'dispatch-agent', agentConfigId: 21, text: 'Check the build', requestId,
  } });
  const botId = 'b'.repeat(64);
  const orca = [cli, 'orchestrator', 'dispatch-orca', '--team-id', '12', '--bot', botId,
    '--requirement-id', '8', '--text', '实现搜索', '--request-id', requestId, '--json'];
  await run(process.execPath, orca, { env });
  assert.deepEqual(requests.pop().body, { teamId: 12, input: {
    operation: 'dispatch-orca', botId, requirementId: 8, text: '实现搜索', requestId,
  } });
  await assert.rejects(run(process.execPath, [...orca, '--bot', 'name'], { env }));
  await assert.rejects(run(process.execPath, [...orca, '--from-request', 'other'], { env }));
  await assert.rejects(run(process.execPath, [...orca, '--stdin'], { env }));
  const targeted = [cli, 'orchestrator', 'dispatch-agent', '--team-id', '55', '--agent', '21',
    '--text', 'Review', '--request-id', requestId, '--json', '--parent-chat', 'root', '--devbox', 'box'];
  await assert.rejects(run(process.execPath, targeted, { env }), error => JSON.parse(error.stdout).status === 'rejected');
  assert.equal(requests.length, 3);
  await run(process.execPath, [...targeted, '--target-version', 'a'.repeat(64)], { env });
  assert.deepEqual(requests[3].body, { teamId: 55, input: {
    operation: 'dispatch-agent-targeted', agentConfigId: 21, text: 'Review', requestId,
    parentChatId: 'root', devboxId: 'box', targetVersion: 'a'.repeat(64),
  } });
  const existing = [cli, 'orchestrator', 'dispatch-agent', '--team-id', '55', '--agent', '77',
    '--task', 'frontend', '--parent-chat', 'root', '--text', 'warning', '--request-id', requestId, '--json'];
  await assert.rejects(run(process.execPath, existing, { env }));
  await assert.rejects(run(process.execPath, [...existing, '--requirement-id', '288', '--from-request', 'short'], { env }));
  assert.equal(requests.length, 4);
  await run(process.execPath, [...existing, '--requirement-id', '288'], { env });
  assert.deepEqual(requests.at(-1).body.input, { operation: 'dispatch-agent-task', agentConfigId: 77, taskId: 'frontend',
    parentChatId: 'root', requirementId: 288, text: 'warning', requestId });
  const plan = [cli, 'orchestrator', 'plan-agent', '--team-id', '55', '--agent', '77', '--task', 'frontend',
    '--parent-chat', 'root', '--requirement-id', '288'];
  await run(process.execPath, plan, { env });
  assert.deepEqual(requests.at(-1).body.input, { operation: 'plan-agent', agentConfigId: 77, taskId: 'frontend',
    parentChatId: 'root', requirementId: 288 });
  await assert.rejects(run(process.execPath, [...plan, '--devbox', 'box'], { env }));
  const approvalVersion = 'b'.repeat(64);
  await run(process.execPath, [...existing, '--requirement-id', '288', '--approval-version', approvalVersion], { env });
  assert.deepEqual(requests.at(-1).body.input, { operation: 'dispatch-agent-planned', agentConfigId: 77, taskId: 'frontend',
    parentChatId: 'root', requirementId: 288, text: 'warning', requestId, approvalVersion });
});

test('a terminal uses the local control token, and the broker supplies the host identity', async (t) => {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'weacon-host-orchestrator-'));
  const requests = [];
  const platform = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    requests.push({ url: req.url, authorization: req.headers.authorization, body: JSON.parse(Buffer.concat(chunks).toString()) });
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ ok: true, status: 'pending_approval' }));
  });
  await new Promise(resolve => platform.listen(0, '127.0.0.1', resolve));
  const platformUrl = `http://127.0.0.1:${platform.address().port}/weacon`;
  const keys = ['HOME', 'WEACON_URL', 'WEACON_AUTH'];
  const original = Object.fromEntries(keys.map(key => [key, process.env[key]]));
  Object.assign(process.env, { HOME: directory, WEACON_URL: platformUrl, WEACON_AUTH: 'fixture-binding' });
  const agent = await startServer(0);
  t.after(async () => {
    await agent.close();
    await new Promise(resolve => platform.close(resolve));
    for (const key of keys) {
      if (original[key] === undefined) delete process.env[key];
      else process.env[key] = original[key];
    }
    rmSync(directory, { recursive: true, force: true });
  });
  const control = publishLocalControl(agent.port);
  const env = { ...process.env };
  delete env.WEACON_AUTH;
  delete env.WEACON_URL;
  delete env.WEACON_AGENT_LOCAL_URL;
  delete env.WEACON_TASK_CONTEXT_TOKEN;
  delete env.WEACON_CHAT_CREATION_TOKEN;
  const { stdout } = await run(process.execPath, [cli, 'orchestrator', 'dispatch-agent', '--team-id', '12', '--agent', '21',
    '--text', 'Check the build', '--request-id', requestId, '--json'], { env, cwd: directory });
  assert.deepEqual(JSON.parse(stdout), { ok: true, status: 'pending_approval', requestId });
  assert.deepEqual(requests, [{ url: '/weacon/api/agents/orchestrator', authorization: 'Bearer fixture-binding', body: {
    agentId: getAgentId(), teamId: 12, input: { operation: 'dispatch-agent', agentConfigId: 21, text: 'Check the build', requestId }, sourceKind: 'host',
  } }]);

  const post = (token, extra) => fetch(`${control.url}/internal/orchestrator`, { method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', ...extra },
    body: JSON.stringify({ teamId: 12, input: { operation: 'agents' }, sourceKind: 'host', sourceTurn: { chatId: 'forged' } }),
  });
  assert.equal((await post('fixture-binding')).status, 403);
  assert.equal((await post(control.token, { 'x-weacon-chat-turn-token': 'invalid' })).status, 403);
  assert.equal((await post(control.token)).status, 200);
  assert.deepEqual(requests[1].body, { agentId: getAgentId(), teamId: 12, input: { operation: 'agents' }, sourceKind: 'host' });
});
