import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { admitChatCreationTurn, CHAT_CREATION_TOKEN_ENV, revokeChatCreationTurn, withChatCreationTurn } from '../dist/chat-creation-context.js';
import { tasksRoot } from '../dist/identity.js';
import { createSubagentContext } from '../dist/subagent-runtime.js';
import { dispatchSubagent, resumeSubagent } from '../dist/subagent-tool.js';
import { acknowledgeSubagentInjection, dispatchSubagentInjection } from '../dist/subagent-injection.js';
import registerPiSubagent from '../dist/pi-subagent-extension.js';

async function broker(t) {
  const requests = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks));
    requests.push({ path: req.url, auth: req.headers.authorization, body });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, subagentId: body.subagentId, runId: body.requestId, status: 'dispatched' }));
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => { server.close(); server.closeAllConnections(); });
  const env = { WEACON_AGENT_LOCAL_URL: `http://127.0.0.1:${server.address().port}`, WEACON_TASK_CONTEXT_TOKEN: 'scoped-token' };
  return { env, requests };
}
function setContext(t, env) {
  const prior = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
  Object.assign(process.env, env);
  t.after(() => { for (const [key, value] of Object.entries(prior)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } });
}

test('stdio MCP lists both tools and resumes with a scoped, filtered request and structured receipt', async (t) => {
  const { env, requests } = await broker(t);
  const child = spawn(process.execPath, ['dist/mcp/subagent-server.js'], { cwd: new URL('..', import.meta.url), env: { ...process.env, ...env }, stdio: ['pipe', 'pipe', 'pipe'] });
  t.after(() => child.kill());
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) + '\n');
  const [listed] = await once(child.stdout, 'data');
  const definitions = JSON.parse(String(listed)).result.tools;
  assert.deepEqual(definitions.map((d) => d.name), ['dispatch_subagent', 'resume_subagent']);
  assert.deepEqual(definitions[1].inputSchema.required, ['subagentId', 'prompt']);
  const requestId = crypto.randomUUID();
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'resume_subagent', arguments: { subagentId: 'child', prompt: 'continue', requestId, mainChatId: 'forged', fullAccess: true } } }) + '\n');
  const [called] = await once(child.stdout, 'data');
  const result = JSON.parse(String(called)).result;
  assert.equal(result.isError, false);
  assert.equal(result.structuredContent.runId, requestId);
  assert.equal(requests[0].path, '/internal/subagents/resume');
  assert.equal(requests[0].auth, 'Bearer scoped-token');
  assert.deepEqual(requests[0].body, { subagentId: 'child', prompt: 'continue', requestId });
});

test('Pi extension exposes resume using the same implementation, including in restricted tool lists', async (t) => {
  const { env, requests } = await broker(t); setContext(t, env);
  const tools = [];
  registerPiSubagent({ registerTool: (tool) => tools.push(tool) });
  await tools.find((tool) => tool.name === 'resume_subagent').execute('tool-call', { subagentId: 'child', prompt: 'follow up' });
  assert.equal(requests[0].path, '/internal/subagents/resume');
  assert.match(requests[0].body.requestId, /^[a-f0-9-]{36}$/);
});

test('resume validates required fields and UUID before contacting the broker', async (t) => {
  const { env, requests } = await broker(t); setContext(t, env);
  assert.equal((await resumeSubagent({ prompt: 'missing child' })).isError, true);
  assert.equal((await resumeSubagent({ subagentId: 'child', prompt: 'hi', requestId: '../unsafe' })).isError, true);
  assert.equal(requests.length, 0);
});

test('different resume rounds of the same child execute once each across ledger reload', async (t) => {
  const taskId = `resume-test-${crypto.randomUUID()}`;
  t.after(() => fs.rmSync(path.join(tasksRoot(), taskId), { recursive: true, force: true }));
  let calls = 0;
  const accepted = { ok: true, type: 'task-chat-send-pi', result: { started: true, sessionId: 'native' } };
  const execute = async () => { calls++; return accepted; };
  const payload = { taskId, chatId: 'child', sessionId: 'native', text: 'first followup', subagentRequestId: crypto.randomUUID() };
  assert.deepEqual(await dispatchSubagentInjection(accepted.type, payload, execute), accepted);
  const fresh = await import(`../dist/subagent-injection.js?test=${crypto.randomUUID()}`);
  assert.deepEqual(await fresh.dispatchSubagentInjection(accepted.type, payload, execute), accepted);
  const conflict = await fresh.dispatchSubagentInjection(accepted.type, { ...payload, text: 'changed' }, execute);
  assert.equal(conflict.ok, false);
  await fresh.dispatchSubagentInjection(accepted.type, { ...payload, text: 'second followup', subagentRequestId: crypto.randomUUID() }, execute);
  assert.equal(calls, 2);
});

test('lost resume acknowledgement stays unknown until its durable callback proves acceptance', async (t) => {
  const taskId = `resume-test-${crypto.randomUUID()}`;
  t.after(() => fs.rmSync(path.join(tasksRoot(), taskId), { recursive: true, force: true }));
  const requestId = crypto.randomUUID();
  const payload = { taskId, chatId: 'child', sessionId: 'native', text: 'follow up', subagentRequestId: requestId };
  const first = await dispatchSubagentInjection('task-chat-send', payload, async () => { throw new Error('lost acknowledgement'); });
  assert.equal(first.result.acceptance, 'unknown');
  const fresh = await import(`../dist/subagent-injection.js?test=${crypto.randomUUID()}`);
  const again = await fresh.dispatchSubagentInjection('task-chat-send', payload, async () => assert.fail('unknown receipt must never replay'));
  assert.equal(again.result.acceptance, 'unknown');
  acknowledgeSubagentInjection({ actionId: `subagent-resume-${requestId}`, actionType: 'task-chat-send', stage: 'started', payload: { taskId, chatId: 'child', sessionId: 'native' } });
  const recovered = await fresh.dispatchSubagentInjection('task-chat-send', payload, async () => assert.fail('accepted callback must prevent replay'));
  assert.equal(recovered.ok, true);
  assert.equal(recovered.result.sessionId, 'native');
});

test('concurrent resume requests with a reused ID and changed text are rejected', async (t) => {
  const taskId = `resume-test-${crypto.randomUUID()}`;
  t.after(() => fs.rmSync(path.join(tasksRoot(), taskId), { recursive: true, force: true }));
  const payload = { taskId, chatId: 'child', text: 'same', subagentRequestId: crypto.randomUUID() };
  let release;
  const first = dispatchSubagentInjection('task-chat-send', payload, () => new Promise((resolve) => { release = resolve; }));
  const conflict = await dispatchSubagentInjection('task-chat-send', { ...payload, text: 'different' }, async () => assert.fail('must not dispatch'));
  assert.equal(conflict.ok, false);
  release({ ok: true, type: 'task-chat-send' });
  await first;
});

test('resident Agent derives main identity and permissions from its opaque token and rejects ordinary scopes', async (t) => {
  const { startServer } = await import('../dist/server.js');
  const { taskContextEnv, setSubagentPermissions, revokeTaskContext } = await import('../dist/task-context.js');
  const { env, requests } = await broker(t);
  setContext(t, { ...env, WEACON_URL: env.WEACON_AGENT_LOCAL_URL, WEACON_AUTH: 'resident-binding-key' });
  const agent = await startServer(0);
  t.after(async () => { agent.server.closeAllConnections(); await agent.close(); });
  const scope = taskContextEnv('task', 'codex', 'real-main', true);
  const ordinary = taskContextEnv('task', 'codex', 'ordinary', true);
  t.after(() => { revokeTaskContext(scope.WEACON_TASK_CONTEXT_TOKEN); revokeTaskContext(ordinary.WEACON_TASK_CONTEXT_TOKEN); });
  const permissions = { fullAccess: false, settings: { collaborationMode: 'plan', model: 'real-model' } };
  setSubagentPermissions(scope.WEACON_TASK_CONTEXT_TOKEN, permissions);
  const send = (token) => fetch(`http://127.0.0.1:${agent.port}/internal/subagents/resume`, {
    method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ subagentId: 'child', prompt: 'continue', requestId: crypto.randomUUID(), mainChatId: 'forged-main', permissions: { fullAccess: true } }),
  });
  assert.equal((await send(ordinary.WEACON_TASK_CONTEXT_TOKEN)).status, 401);
  assert.equal((await send('invalid')).status, 401);
  assert.equal((await send(scope.WEACON_TASK_CONTEXT_TOKEN)).status, 200);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].path, '/api/subagent/resume');
  assert.equal(requests[0].auth, 'Bearer resident-binding-key');
  assert.equal(requests[0].body.mainChatId, 'real-main');
  assert.deepEqual(requests[0].body.permissions, permissions);
});

test('dispatch forwards the target provider while deriving identity and permissions from the main scope', async (t) => {
  const { startServer } = await import('../dist/server.js');
  const { env, requests } = await broker(t);
  setContext(t, { WEACON_URL: env.WEACON_AGENT_LOCAL_URL, WEACON_AUTH: 'resident-binding-key' });
  const agent = await startServer(0);
  t.after(async () => { agent.server.closeAllConnections(); await agent.close(); });
  setContext(t, { WEACON_AGENT_LOCAL_URL: `http://127.0.0.1:${agent.port}` });
  const permissions = { fullAccess: false, settings: { claudePermissionMode: 'plan', model: 'claude-model' } };
  const sourceTurn = { taskId: 'task', chatId: 'real-main', provider: 'claude-code', actionId: 'source-action', messageId: 'source-message' };
  const action = { type: 'task-chat-send', actionId: sourceTurn.actionId, payload: { ...sourceTurn, chatCreationContext: 1 } };
  await withChatCreationTurn(action, async () => {
    // Some Provider paths allocate the Subchat scope before admitting the turn.
    const scope = createSubagentContext(sourceTurn.taskId, sourceTurn.chatId, sourceTurn.provider, permissions);
    t.after(scope.dispose);
    setContext(t, scope.server.env);
    const send = (body, token = scope.token) => fetch(`${scope.env.WEACON_AGENT_LOCAL_URL}/internal/subagents`, {
      method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ prompt: 'inspect', ...body }),
    });
    for (const provider of ['claude', '', null, {}, 42]) {
      assert.equal((await dispatchSubagent({ prompt: 'inspect', provider })).isError, true);
      assert.equal((await send({ provider })).status, 400);
    }
    assert.equal(requests.length, 0);
    assert.equal((await send({})).status, 200);
    assert.equal(requests.at(-1).body.sourceTurn, undefined);

    admitChatCreationTurn(sourceTurn.chatId, sourceTurn.actionId);
    const activeScope = createSubagentContext(sourceTurn.taskId, sourceTurn.chatId, sourceTurn.provider, permissions);
    t.after(activeScope.dispose);
    assert.ok(activeScope.env[CHAT_CREATION_TOKEN_ENV]);
    assert.equal(activeScope.server.env[CHAT_CREATION_TOKEN_ENV], undefined);
    assert.equal((await send({ provider: 'codex', mainChatId: 'forged', permissions: { fullAccess: true }, sourceTurn: { messageId: 'forged' } })).status, 200);
    assert.deepEqual(requests.at(-1).body.sourceTurn, sourceTurn);
    assert.equal((await send({}, activeScope.token)).status, 200);
    assert.deepEqual(requests.at(-1).body.sourceTurn, sourceTurn);

    revokeChatCreationTurn(sourceTurn.chatId, sourceTurn.actionId);
    assert.equal((await send({}, activeScope.token)).status, 200);
    assert.equal(requests.at(-1).body.sourceTurn, undefined);
    return { ok: true, type: action.type };
  });
  assert.deepEqual(requests.map((request) => request.body.provider), [undefined, 'codex', undefined, undefined]);
  for (const request of requests) {
    assert.equal(request.path, '/api/subagent/dispatch');
    assert.equal(request.auth, 'Bearer resident-binding-key');
    assert.equal(request.body.mainChatId, 'real-main');
    assert.deepEqual(request.body.permissions, permissions);
  }
});

test('Pi resume rejects a missing native session instead of creating a replacement history', async (t) => {
  const { taskChatSendPi } = await import('../dist/actions/pi-chat.js');
  const taskId = `resume-test-${crypto.randomUUID()}`;
  const root = path.join(tasksRoot(), taskId);
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const result = await taskChatSendPi({ taskId, chatId: 'child', sessionId: crypto.randomUUID(), text: 'continue', resume: true, subagentRequestId: crypto.randomUUID(), subagentEnabled: false });
  assert.equal(result.ok, false);
  assert.equal(result.error, 'subagent_session_missing');
  assert.equal(fs.readdirSync(path.join(root, 'sessions/pi/sessions')).length, 0);
});
