import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { parse, stringify } from 'smol-toml';
import { publishLocalControl } from '../dist/local-control.js';
import { fingerprint } from '../dist/local-chats/store.js';
import { handleLocalChatsBroker } from '../dist/local-chats/broker.js';
import { wakeLocalChats } from '../dist/local-chats/runtime.js';
import { drainLocalAgentRuns } from '../dist/local-chats/agent-run.js';
import { drainLocalCompletions } from '../dist/local-chats/completion-queue.js';
import { localAgentToolContext } from '../dist/local-chats/tool-context.js';
import { runPlugin } from '../dist/plugin-core/plugin-engine.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'weacon-local-agent-codex-'));
const home = path.join(root, '.codex');
const workspace = path.join(root, 'workspace');
const file = path.join(home, 'config.toml');
fs.mkdirSync(home);
fs.mkdirSync(workspace);
const keys = ['HOME', 'CODEX_HOME', 'WEACON_MANAGED_SESSION', 'WEACON_TASK_CONTEXT_TOKEN', 'WEACON_CHAT_ID', 'WEACON_TASK_ID', 'WEACON_AUTH', 'WEACON_URL'];
const before = new Map(keys.map(key => [key, process.env[key]]));
for (const key of keys) delete process.env[key];
process.env.HOME = root;
process.env.CODEX_HOME = home;
process.env.WEACON_AUTH = 'fixture-private-authorization';
const activations = new Map();
const attached = new Set();
const chats = new Map();
const checkedTasks = new Set();
const threadsByTask = new Map();
const attestations = new Map();
const servers = [];
const listen = async (handler) => {
  const instance = http.createServer(handler).listen(0, '127.0.0.1');
  await once(instance, 'listening');
  servers.push(instance);
  return instance;
};
const readBody = async (req) => {
  const parts = [];
  for await (const chunk of req) parts.push(chunk);
  return Buffer.concat(parts).toString();
};
const sessionChat = (sessionId) => {
  if (!chats.has(sessionId)) chats.set(sessionId, { taskId: randomUUID(), chatId: randomUUID(), folderId: randomUUID() });
  return chats.get(sessionId);
};
let native, lines;
const errors = [];
try {
  const platform = await listen(async (req, res) => {
    const raw = await readBody(req);
    res.setHeader('content-type', 'application/json');
    if (req.url.startsWith('/api/agents/local-chats/status')) {
      res.end(JSON.stringify({ ok: true, protocolVersion: 1, supportedProviders: ['codex'], localAgentActivations: 1 }));
      return;
    }
    const body = JSON.parse(raw);
    if (req.url.endsWith('/upsert')) {
      res.end(JSON.stringify({ ok: true, ...sessionChat(body.sessionId) }));
    } else if (req.url.endsWith('/agent-configs')) {
      res.end(JSON.stringify({ ok: true, agent: { scope: 'personal', id: 17, globalId: 26, revision: 1, name: 'Codex test Agent',
        version: 'snapshot:1', agentsMd: 'Test instruction', skills: [] } }));
    } else if (req.url.endsWith('/activations')) {
      if (body.operation === 'prepare') {
        assert.ok(body.nativeSessionId);
        const receipt = { ok: true, requestId: body.requestId, activationId: randomUUID(), state: 'pending_native' };
        activations.set(body.requestId, { sessionId: body.nativeSessionId, receipt });
      }
      const registered = activations.get(body.requestId);
      assert.ok(registered);
      if (body.operation === 'attach') {
        if (body.event) assert.equal(body.event.sessionId, registered.sessionId);
        Object.assign(registered.receipt, sessionChat(registered.sessionId), { state: 'attached', chatUrl: '/tasks?view=history' });
        attached.add(registered.sessionId);
      }
      res.end(JSON.stringify(registered.receipt));
    } else { res.statusCode = 404; res.end('{}'); }
  });
  process.env.WEACON_URL = `http://127.0.0.1:${platform.address().port}`;
  const broker = await listen((req, res) => handleLocalChatsBroker(req, res, async () => {
    const raw = await readBody(req);
    if (req.url === '/internal/local-chats/tool-attestation') {
      const evidence = JSON.parse(raw);
      if (evidence.provider === 'codex') attestations.set(evidence.sessionId, evidence);
    }
    return raw;
  }));
  const control = publishLocalControl(broker.address().port, undefined, fingerprint());
  const model = await listen(async (req, res) => {
    const raw = await readBody(req);
    const { input, tools = [] } = JSON.parse(raw);
    const task = /codex-task-[ab]/.exec(JSON.stringify(input))?.[0];
    assert.ok(task, 'a real isolated Codex request includes the original user task');
    assert.equal(raw.includes(control.token), false);
    assert.equal(raw.includes(process.env.WEACON_AUTH), false);
    assert.equal(raw.includes('<session-proof>'), false);
    const result = input.find(value => value.type === 'function_call_output');
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const send = (type, payload) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...payload })}\n\n`);
    const id = randomUUID();
    send('response.created', { response: { id, status: 'in_progress', output: [] } });
    let item;
    if (!result) {
      const group = tools.find(tool => tool.name === 'mcp__weacon_local_agent' || tool.name === 'mcp__weacon_local_agent__start');
      assert.ok(group, 'native Codex exposed the Weacon MCP after installation');
      const evidence = attestations.get(threadsByTask.get(task));
      assert.ok(evidence, 'the first hook admitted this exact native thread');
      // Expire the original observation without delaying the native turn. The
      // real PreToolUse hook must refresh it in the same ongoing turn.
      const realNow = Date.now;
      const expiredAt = realNow() - 16 * 60_000;
      try {
        Date.now = () => expiredAt;
        localAgentToolContext('attest', { ...evidence, observedAt: expiredAt });
      } finally { Date.now = realNow; }
      item = { type: 'function_call', id: 'tool-item-' + task, call_id: 'tool-' + task,
        name: group.type === 'namespace' ? 'start' : group.name, ...(group.type === 'namespace' ? { namespace: group.name } : {}),
        status: 'completed', arguments: JSON.stringify({ scope: 'personal', agentId: 17 }) };
      send('response.output_item.added', { output_index: 0, item: { ...item, arguments: '', status: 'in_progress' } });
      send('response.function_call_arguments.delta', { item_id: item.id, output_index: 0, delta: item.arguments });
    } else {
      const text = typeof result.output === 'string' ? result.output : result.output.map(part => part.text).join('');
      // Codex can prepend timing metadata to the stdio tool's JSON text.
      const start = text.indexOf('{'), end = text.lastIndexOf('}');
      assert.ok(start >= 0 && end > start, text);
      const response = JSON.parse(text.slice(start, end + 1));
      assert.equal(response.ok, true, text);
      assert.equal(fs.readFileSync(response.entrypoint, 'utf8'), 'Test instruction');
      assert.ok([...activations.values()].some(activation => activation.receipt.activationId === response.activationId));
      checkedTasks.add(task);
      item = { type: 'message', id: 'answer-' + task, role: 'assistant', status: 'completed',
        content: [{ type: 'output_text', text: 'Weacon tool activation accepted' }] };
      send('response.output_item.added', { output_index: 0, item: { ...item, content: [], status: 'in_progress' } });
      send('response.output_text.delta', { item_id: item.id, output_index: 0, content_index: 0, delta: item.content[0].text });
    }
    send('response.output_item.done', { output_index: 0, item });
    send('response.completed', { response: { id, status: 'completed', output: [], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } });
    res.end();
  });
  fs.writeFileSync(file, `model="gpt-5.4"\nmodel_provider="fixture"\nsandbox_mode="workspace-write"\n[sandbox_workspace_write]\nnetwork_access=false\n[model_providers.fixture]\nname="Fixture"\nbase_url="http://127.0.0.1:${model.address().port}/v1"\nwire_api="responses"\nrequires_openai_auth=false\nrequest_max_retries=0\nstream_max_retries=0\n`);
  const [installed] = await runPlugin('install', { provider: ['codex'] });
  assert.equal(installed.status, 'needs-trust');
  const config = parse(fs.readFileSync(file, 'utf8'));
  // This disposable HOME approves only its fixture MCP. Production installation
  // leaves the user's policy untouched.
  config.mcp_servers.weacon_local_agent.default_tools_approval_mode = 'approve';
  fs.writeFileSync(file, stringify(config));
  const env = { ...process.env };
  delete env.WEACON_AUTH;
  delete env.WEACON_URL;
  native = spawn('codex', ['app-server', '--stdio'], { cwd: workspace, env, stdio: ['pipe', 'pipe', 'pipe'] });
  native.stderr.on('data', chunk => errors.push(chunk.toString()));
  const pending = new Map();
  const complete = new Map();
  let id = 0;
  lines = createInterface({ input: native.stdout });
  lines.on('line', line => {
    const value = JSON.parse(line);
    if (value.method === 'turn/completed') complete.set(value.params.threadId, value.params.turn);
    if (!pending.has(value.id)) return;
    const resolve = pending.get(value.id);
    pending.delete(value.id);
    resolve(value);
  });
  const rpc = async (method, params) => {
    const msgId = ++id;
    let timer;
    const response = await new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(new Error(`Native Codex timed out at ${method}: ${errors.join('').slice(-800)}`)), 12_000);
      pending.set(msgId, resolve);
      native.stdin.write(JSON.stringify({ method, params, id: msgId }) + '\n');
    }).finally(() => clearTimeout(timer));
    assert.equal(response.error, undefined, JSON.stringify(response.error));
    return response.result;
  };
  await rpc('initialize', { clientInfo: { name: 'weacon_local_agent_fixture', version: '1' }, capabilities: { experimentalApi: true } });
  native.stdin.write(JSON.stringify({ method: 'initialized', params: {} }) + '\n');
  const hookList = await rpc('hooks/list', { cwds: [workspace] });
  const hookHashes = hookList.data.flatMap(row => row.hooks);
  assert.ok(hookHashes.some(hook => hook.command?.includes('PreToolUse')), 'native Codex recognized the Weacon tool hook');
  const loaded = await rpc('config/read', { cwd: workspace, includeLayers: true });
  const layer = loaded.layers.find(candidate => candidate.name.type === 'user');
  await rpc('config/batchWrite', { filePath: file, expectedVersion: layer.version, reloadUserConfig: true,
    edits: hookHashes.map(hook => ({ keyPath: 'hooks.state.' + JSON.stringify(hook.key) + '.trusted_hash', value: hook.currentHash, mergeStrategy: 'upsert' })) });
  const sessions = [];
  for (const task of ['codex-task-a', 'codex-task-b']) {
    const { thread } = await rpc('thread/start', { cwd: workspace, approvalPolicy: 'never', sandbox: 'workspace-write', persistExtendedHistory: true });
    sessions.push(thread.id);
    threadsByTask.set(task, thread.id);
    await rpc('turn/start', { threadId: thread.id, input: [{ type: 'text', text: task }] });
  }
  const deadline = Date.now() + 30_000;
  while ((complete.size < 2 || attached.size < 2) && Date.now() < deadline) {
    await wakeLocalChats();
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  assert.deepEqual([...checkedTasks].sort(), ['codex-task-a', 'codex-task-b'], errors.join(''));
  assert.deepEqual([...attached].sort(), sessions.sort(), errors.join(''));
  assert.equal(activations.size, 2);
  assert.ok([...complete.values()].every(turn => turn.status === 'completed'));
  console.log('Two native Codex sessions refreshed expired observations before approved MCP calls and kept their own exact native IDs');
} finally {
  lines?.close();
  if (native?.exitCode === null && native.signalCode === null) {
    const exited = once(native, 'close');
    native.kill('SIGTERM');
    await exited;
  }
  await wakeLocalChats();
  await Promise.all([drainLocalAgentRuns(), drainLocalCompletions()]);
  for (const server of servers) { server.closeAllConnections(); server.close(); }
  for (const [key, value] of before) {
    if (value !== undefined) process.env[key] = value;
    else delete process.env[key];
  }
  fs.rmSync(root, { recursive: true, force: true });
}
