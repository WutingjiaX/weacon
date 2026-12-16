import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { getAgentId } from '../dist/identity.js';
import { publishLocalControl } from '../dist/local-control.js';
import { startServer } from '../dist/server.js';
import { taskContextEnv } from '../dist/task-context.js';

const run = promisify(execFile);
const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
const meego = 'https://meego.feishu.cn/project/story/detail/42';

test('requirement and task CLI authenticate through a resident broker and keep the Platform base path', async t => {
  const home = mkdtempSync(path.join(os.tmpdir(), 'weacon-workspace-cli-'));
  const requests = [];
  const platform = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks));
    requests.push({ url: req.url, authorization: req.headers.authorization, body });
    const input = body.input ?? body;
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ ok: true, requirementId: 12, requirementUrl: '/requirements?requirement=12',
      ...(input.operation === 'task-create' && { taskUrl: '/tasks?task=t', status: 'accepted' }) }));
  });
  await new Promise(resolve => platform.listen(0, '127.0.0.1', resolve));
  const base = 'http://127.0.0.1:' + platform.address().port + '/custom';
  const original = { ...process.env };
  Object.assign(process.env, { HOME: home, WEACON_URL: base + '/', WEACON_AUTH: 'resident-only' });
  const agent = await startServer(0);
  const control = publishLocalControl(agent.port);
  process.env.WEACON_AGENT_LOCAL_URL = control.url;
  t.after(async () => {
    await agent.close();
    await new Promise(resolve => platform.close(resolve));
    for (const key of ['HOME', 'WEACON_AGENT_LOCAL_URL', 'WEACON_URL', 'WEACON_AUTH']) {
      if (original[key] === undefined) delete process.env[key];
      else process.env[key] = original[key];
    }
    rmSync(home, { recursive: true, force: true });
  });
  const env = { HOME: home, PATH: process.env.PATH };
  const invoke = (args, overrides = {}) => run(process.execPath, [cli, ...args, '--json'], { env: { ...env, ...overrides } })
    .then(({ stdout }) => JSON.parse(stdout));
  const task = taskContextEnv('source', 'codex', 'chat');
  const team = ['--team-id', '55'];
  await invoke(['requirement', 'list', ...team], task);
  assert.deepEqual(requests[0], { url: '/custom/api/agents/workspace', authorization: 'Bearer resident-only',
    body: { operation: 'requirement-list', agentId: getAgentId(), teamId: 55,
      sourceContext: { kind: 'task', taskId: 'source', chatId: 'chat', provider: 'codex' } } });
  const id = randomUUID();
  const imported = await invoke(['requirement', 'create', ...team, '--meego-url', meego, '--request-id', id]);
  assert.equal(imported.requestId, id);
  assert.equal(imported.requirementUrl, base + '/requirements?requirement=12');
  assert.deepEqual(requests.at(-1).body, { operation: 'requirement-create-from-url', teamId: 55, meegoUrl: meego,
    sourceContext: { kind: 'local' }, agentId: getAgentId(), requestId: id });
  await invoke(['requirement', 'link-meego', ...team, '--requirement-id', '12', '--meego-url', meego]);
  assert.equal(requests.at(-1).body.operation, 'requirement-link-url');
  await invoke(['requirement', 'create', ...team, '--name', 'Cache', '--associations-json', '{"project":"xy"}']);
  assert.deepEqual(requests.at(-1).body.associationValues, { project: 'xy' });
  const create = ['task', 'create', ...team, '--name', 'Cache', '--devbox', 'shared', '--requirement-id', '12'];
  const result = await invoke([...create, '--repo', 'b:release/one', '--repo', 'a:main']);
  assert.equal(result.taskUrl, base + '/tasks?task=t');
  assert.equal(result.status, 'accepted');
  assert.deepEqual(requests.at(-1).body.repos, [{ name: 'b', branch: 'release/one' }, { name: 'a', branch: 'main' }]);
  assert.equal(requests.at(-1).body.requirementId, 12);
  assert.equal(requests.at(-1).body.devboxId, 'shared');
  await invoke(['task', 'create', ...team, '--name', 'From Meego', '--meego-url', meego,
    '--requirement-name', 'Cache requirement', '--requirement-description', 'Cause', '--associations-json', '{"project":"xy"}']);
  assert.equal(requests.at(-1).body.meegoUrl, meego);
  assert.equal(requests.at(-1).body.operation, 'task-create-from-url');
  assert.equal(requests.at(-1).body.requirementName, 'Cache requirement');
  assert.equal(requests.at(-1).body.requirementDescription, 'Cause');
  assert.deepEqual(requests.at(-1).body.associationValues, { project: 'xy' });
  await invoke(['requirement', 'create', ...team, '--name', 'Cache requirement', '--description', 'Cause',
    '--meego-url', meego, '--associations-json', '{"project":"xy"}']);
  assert.deepEqual(requests.at(-1).body.associationValues, { project: 'xy' });
  assert.equal(requests.at(-1).body.operation, 'requirement-create-from-url');
  assert.equal(requests.at(-1).body.name, 'Cache requirement');
  assert.equal(requests.at(-1).body.description, 'Cause');
  await invoke(['requirement', 'create', ...team, '--meego-url', meego, '--orchestrator']);
  assert.equal(requests.at(-1).body.sourceKind, 'host');
  assert.equal(requests.at(-1).body.input.operation, 'requirement-create-from-url');
  await invoke(['orchestrator', 'dispatch-agent', ...team, '--agent', '8', '--requirement-id', '12',
    '--parent-chat', 'root', '--devbox', 'shared', '--target-version', 'f'.repeat(64), '--text', 'Check']);
  const request = requests.at(-1).body.input;
  assert.equal(request.operation, 'dispatch-agent-requirement');
  assert.equal(request.requirementId, 12);
  assert.equal(request.parentChatId, 'root');
  assert.equal(request.targetVersion, 'f'.repeat(64));
  const count = requests.length;
  await assert.rejects(invoke([...create, '--meego-url', meego]));
  await assert.rejects(invoke([...create, '--requirement-name', 'x']));
  await assert.rejects(invoke(['requirement', 'create', ...team, '--name', 'x', '--orchestrator'], task));
  await assert.rejects(invoke(create, { ...task, WEACON_TASK_CONTEXT_TOKEN: 'expired' }));
  await assert.rejects(invoke(['orchestrator', 'dispatch-agent', ...team, '--agent', '8', '--text', 'Check', '--requirement-id', '0']));
  for (const fake of [{ agentId: 'another' }, { actor: 'other' }, { sourceContext: { kind: 'local' } }, { managedConfigs: [] }]) {
    const response = await fetch(control.url + '/internal/workspace', { method: 'POST', headers: {
      authorization: 'Bearer ' + task.WEACON_TASK_CONTEXT_TOKEN }, body: JSON.stringify({ ...fake, operation: 'task-create' }) });
    assert.equal(response.status, 400);
  }
  assert.equal(requests.length, count);
});
