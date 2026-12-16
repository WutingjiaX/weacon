import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import os from 'node:os';
import { once } from 'node:events';
import { tasksRoot } from '../dist/identity.js';
import { codexSubagentConfigArgs, createSubagentContext, prepareSubagentThread } from '../dist/subagent-runtime.js';
import { resolveTaskContext } from '../dist/task-context.js';
import { acknowledgeSubagentInjection, dispatchSubagentInjection } from '../dist/subagent-injection.js';
import { piFinalAnswer } from '../dist/actions/chat-answer.js';
import registerPiSubagent from '../dist/pi-subagent-extension.js';

test('chat contexts isolate provider/permissions and disposal cannot revoke the next turn', () => {
  const previous = process.env.WEACON_AGENT_LOCAL_URL;
  process.env.WEACON_AGENT_LOCAL_URL = 'http://127.0.0.1:12345';
  try {
    for (const provider of ['claude-code', 'codex', 'traex', 'pi', 'dsh']) {
      const first = createSubagentContext('task', 'chat', provider, { fullAccess: false, settings: { collaborationMode: 'plan' } });
      const second = createSubagentContext('task', 'chat', provider);
      assert.notEqual(first.token, second.token);
      assert.deepEqual(resolveTaskContext(first.token), { taskId: 'task', chatId: 'chat', provider, subagentPermissions: { fullAccess: false, settings: { collaborationMode: 'plan' } } });
      assert.equal(first.env.WEACON_AUTH, undefined);
      first.dispose();
      assert.equal(resolveTaskContext(first.token), null);
      assert.equal(resolveTaskContext(second.token).chatId, 'chat');
      second.dispose();
    }
  } finally { if (previous === undefined) delete process.env.WEACON_AGENT_LOCAL_URL; else process.env.WEACON_AGENT_LOCAL_URL = previous; }
});

test('thread adapter unloads only the target before resume and disables its MCP after switching off', async () => {
  const previous = process.env.WEACON_AGENT_LOCAL_URL;
  process.env.WEACON_AGENT_LOCAL_URL = 'http://127.0.0.1:12345';
  try {
    for (const provider of ['codex', 'traex']) {
      const calls = [];
      const server = { async request(method, params) { calls.push([method, params]); return { status: 'unsubscribed' }; } };
      const a = await prepareSubagentThread(server, 'thread-A', 'task', 'chat-A', provider, true);
      const b = await prepareSubagentThread(server, '', 'task', 'chat-B', provider, true);
      const disabled = await prepareSubagentThread(server, 'thread-A', 'task', 'chat-A', provider, false);
      assert.deepEqual(calls, [['thread/unsubscribe', { threadId: 'thread-A' }], ['thread/unsubscribe', { threadId: 'thread-A' }]]);
      assert.equal(disabled.config['mcp_servers.weacon-subagent'].enabled, false);
      assert.notEqual(a.config['mcp_servers.weacon-subagent'].env.WEACON_TASK_CONTEXT_TOKEN, b.config['mcp_servers.weacon-subagent'].env.WEACON_TASK_CONTEXT_TOKEN);
      a.dispose(); b.dispose(); disabled.dispose();
    }
  } finally { if (previous === undefined) delete process.env.WEACON_AGENT_LOCAL_URL; else process.env.WEACON_AGENT_LOCAL_URL = previous; }
});

test('packaged MCP and Pi extension call the same scoped local broker and return immediately', async (t) => {
  const requests = [];
  const broker = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    requests.push({ url: req.url, auth: req.headers.authorization, body: JSON.parse(Buffer.concat(chunks)) });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, subagentId: 'child-chat' }));
  });
  broker.listen(0, '127.0.0.1'); await once(broker, 'listening');
  t.after(() => broker.close());
  const previous = { url: process.env.WEACON_AGENT_LOCAL_URL, token: process.env.WEACON_TASK_CONTEXT_TOKEN };
  process.env.WEACON_AGENT_LOCAL_URL = `http://127.0.0.1:${broker.address().port}`;
  process.env.WEACON_TASK_CONTEXT_TOKEN = 'opaque-chat-token';
  t.after(() => {
    for (const [key, value] of [['WEACON_AGENT_LOCAL_URL', previous.url], ['WEACON_TASK_CONTEXT_TOKEN', previous.token]]) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  });
  const piTools = [];
  registerPiSubagent({ registerTool(tool) { piTools.push(tool); } });
  const piTool = piTools.find((tool) => tool.name === 'dispatch_subagent');
  assert.ok(piTools.some((tool) => tool.name === 'resume_subagent'));
  assert.deepEqual(piTool.parameters.properties.provider.enum, ['claude-code', 'codex', 'traex', 'pi', 'dsh']);
  const piResult = await piTool.execute('call-1', { prompt: 'inspect module', label: 'Pi', provider: 'claude-code' });
  assert.match(piResult.content[0].text, /child-chat/);
  const child = spawn(process.execPath, ['dist/mcp/subagent-server.js'], { cwd: new URL('..', import.meta.url), env: process.env, stdio: ['pipe', 'pipe', 'pipe'] });
  t.after(() => child.kill());
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'dispatch_subagent', arguments: { prompt: 'inspect module', label: 'MCP', provider: 'codex', mainChatId: 'forged' } } }) + '\n');
  const [chunk] = await once(child.stdout, 'data');
  const reply = JSON.parse(String(chunk));
  assert.match(reply.result.content[0].text, /child-chat/);
  assert.equal(requests.length, 2);
  assert.deepEqual(requests.map((request) => request.body.provider), ['claude-code', 'codex']);
  for (const request of requests) {
    assert.equal(request.url, '/internal/subagents');
    assert.equal(request.auth, 'Bearer opaque-chat-token');
    assert.equal(request.body.mainChatId, undefined);
    assert.equal(request.body.prompt, 'inspect module');
  }
});

test('result injection replays accepted responses but retries explicit busy rejection', async (t) => {
  const taskId = `subchat-test-${crypto.randomUUID()}`;
  const root = path.join(tasksRoot(), taskId);
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const payload = { taskId, chatId: 'main', subagentInjectionId: 'child' };
  let calls = 0;
  const reject = await dispatchSubagentInjection('task-chat-send-pi', payload, async () => { calls++; return { ok: false, type: 'task-chat-send-pi', error: 'active turn' }; });
  assert.equal(reject.ok, false);
  const accepted = { ok: true, type: 'task-chat-send-pi', result: { started: true } };
  const dispatch = async () => { calls++; await new Promise((r) => setTimeout(r, 10)); return accepted; };
  assert.deepEqual(await Promise.all([dispatchSubagentInjection('task-chat-send-pi', payload, dispatch), dispatchSubagentInjection('task-chat-send-pi', payload, dispatch)]), [accepted, accepted]);
  assert.deepEqual(await dispatchSubagentInjection('task-chat-send-pi', payload, dispatch), accepted);
  assert.equal(calls, 2);
});

test('durable callback reconciles unknown injection acceptance without replaying the turn', async (t) => {
  const taskId = `subchat-test-${crypto.randomUUID()}`;
  t.after(() => fs.rmSync(path.join(tasksRoot(), taskId), { recursive: true, force: true }));
  const payload = { taskId, chatId: 'main', subagentInjectionId: 'child' };
  const first = await dispatchSubagentInjection('task-chat-send', payload, async () => { throw new Error('connection lost'); });
  assert.equal(first.ok, false);
  acknowledgeSubagentInjection({ actionId: 'subagent-result-child__attempt_0123456789abcdef', actionType: 'task-chat-send', stage: 'started', payload: { taskId, chatId: 'main', sessionId: 'native' } });
  const recovered = await dispatchSubagentInjection('task-chat-send', payload, async () => assert.fail('must not start a second turn'));
  assert.equal(recovered.ok, true);
  assert.equal(recovered.result.sessionId, 'native');
});

test('Codex exec MCP config is valid when disabled and can explicitly re-enable a stale disabled entry', (t) => {
  const probe = spawnSync('codex', ['--version'], { encoding: 'utf8', timeout: 10000 });
  if (probe.error?.code === 'ENOENT') { t.skip('Codex CLI not installed'); return; }
  assert.equal(probe.status, 0, probe.stderr);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'weacon-codex-mcp-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const enabled of [false, true]) {
    const context = enabled ? { server: { command: process.execPath, args: ['-e', ''], env: {}, enabled: true } } : null;
    const result = spawnSync('codex', [
      '-c', 'mcp_servers.weacon-subagent.enabled=false',
      ...codexSubagentConfigArgs(context), 'mcp', 'list', '--json',
    ], { encoding: 'utf8', timeout: 10000, env: { ...process.env, CODEX_HOME: root } });
    assert.equal(result.status, 0, result.stderr);
    const server = JSON.parse(result.stdout).find((entry) => entry.name === 'weacon-subagent');
    assert.equal(server.enabled, enabled);
  }
});

test('Pi completion answers use only assistant text and remain bounded', () => {
  const message = { role: 'assistant', content: [{ type: 'text', text: 'first' }, { type: 'toolCall', name: 'read' }, { type: 'text', text: 'last' }] };
  assert.equal(piFinalAnswer({ type: 'message_end', message }), 'first\n\nlast');
  assert.equal(piFinalAnswer({ type: 'message_update', message }), null);
  assert.equal(piFinalAnswer({ type: 'message_end', message: { ...message, role: 'user' } }), null);
  assert.equal(piFinalAnswer({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'x'.repeat(20000) }] } }).length, 16000);
});
