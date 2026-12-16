import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { AcpClient } from '../dist/antigravity/acp.js';
import { AppServerResponseError } from '../dist/app-server-response-error.js';
import { handleLocalChatsBroker } from '../dist/local-chats/broker.js';
import { writeAntigravityLocalPlugin } from '../dist/antigravity/local-plugin.js';
import { localChatAction } from '../dist/local-chats/actions.js';
import { hasNativeUserQuery } from '../dist/local-chats/admission.js';
import { registerLocator } from '../dist/local-chats/locator.js';
import { antigravityTranscriptPath } from '../dist/local-chats/native-antigravity.js';
import { LocalControlRejected, LocalNativeFailure } from '../dist/local-chats/native-errors.js';
import { LocalPromptRelayClient } from '../dist/local-chats/prompt-relay.js';
import { configureHome, fingerprint, homeKey, saveLocator } from '../dist/local-chats/store.js';
import { publishLocalControl } from '../dist/local-control.js';

test('Antigravity ACP distinguishes a closed native stdin pipe from a prompt rejection response', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'weacon-agy-write-'));
  const previous = process.env.WEACON_ANTIGRAVITY_CLI;
  const fixture = path.join(root, 'agy');
  await fs.writeFile(fixture, `#!${process.execPath}
require('node:fs').closeSync(0);
process.stderr.write('stdin closed');
setInterval(() => {}, 1000);
`, { mode: 0o700 });
  process.env.WEACON_ANTIGRAVITY_CLI = fixture;
  const client = new AcpClient(root, process.env, 'native');
  try {
    let timeout;
    try {
      const [marker] = await Promise.race([once(client.child.stderr, 'data'), new Promise((_, reject) => {
        timeout = setTimeout(() => reject(new Error('ACP fixture did not close stdin')), 2000);
      })]);
      assert.equal(String(marker), 'stdin closed');
      assert.equal(client.child.exitCode, null);
    } finally { clearTimeout(timeout); }
    await assert.rejects(client.request('session/prompt', {}, 1000), error => !(error instanceof AppServerResponseError));
  } finally {
    client.kill();
    await client.close();
    if (previous === undefined) delete process.env.WEACON_ANTIGRAVITY_CLI; else process.env.WEACON_ANTIGRAVITY_CLI = previous;
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('Antigravity admits an exact original CLI transcript, with history read-only', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'weacon-agy-test-'));
  const previousHome = process.env.HOME;
  process.env.HOME = root;
  try {
    const providerHome = path.join(root, '.gemini', 'antigravity-cli');
    const sessionId = randomUUID();
    const transcriptPath = antigravityTranscriptPath(providerHome, sessionId);
    await fs.mkdir(path.dirname(transcriptPath), { recursive: true });
    await fs.writeFile(transcriptPath, [
      { type: 'USER_INPUT', source: 'SYSTEM', status: 'DONE', content: 'system annotation', step_index: 0 },
      { type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE', content: 'first native request', step_index: 1 },
      { type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', content: 'native answer', step_index: 2 },
    ].map((event) => JSON.stringify(event)).join('\n') + '\n');
    configureHome('antigravity', providerHome, true);
    const record = { eventId: randomUUID(), provider: 'antigravity', providerHome, providerHomeKey: homeKey('antigravity', providerHome),
      bindingFingerprint: fingerprint(), cwd: root, sessionId, event: 'Stop', transcriptPath, observedAt: new Date().toISOString() };
    const locator = registerLocator(record);
    assert.equal(await hasNativeUserQuery(locator), true);
    assert.throws(() => registerLocator({ ...record, transcriptPath: path.join(root, 'outside.jsonl') }));
    {
      const badId = randomUUID();
      const badPath = antigravityTranscriptPath(providerHome, badId);
      await fs.mkdir(path.dirname(badPath), { recursive: true });
      await fs.symlink(transcriptPath, badPath);
      assert.throws(() => registerLocator({ ...record, sessionId: badId, transcriptPath: badPath }));
    }
    Object.assign(locator, { chatId: randomUUID(), taskId: randomUUID() });
    saveLocator(locator);
    const chat = { chatId: locator.chatId, taskId: locator.taskId, sessionId };
    const result = await localChatAction('task-chat-send-antigravity', { ...chat, operation: 'history' });
    assert.equal(result.ok, true);
    assert.deepEqual(result.result.events.map((event) => event.params.item.text), ['first native request', 'native answer']);
    assert.equal((await localChatAction('task-chat-send-antigravity', { ...chat, operation: 'turn' })).ok, false);
    assert.equal((await localChatAction('chat-session-transfer', { ...chat, provider: 'antigravity', operation: 'export-init' })).ok, false);
  } finally {
    if (previousHome === undefined) delete process.env.HOME; else process.env.HOME = previousHome;
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('Antigravity plugin lazy MCP hook preserves native policy and only decorates the Weacon call', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'weacon-agy-hook-'));
  const previousHome = process.env.HOME;
  process.env.HOME = root;
  const requests = [];
  const server = http.createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    requests.push({ url: req.url, body: JSON.parse(raw) });
    if (req.url === '/internal/local-chats/observe') res.statusCode = 202;
    res.end(JSON.stringify({ ok: true, toolReference: 'one-use-fixture' }));
  }).listen(0, '127.0.0.1');
  try {
    await once(server, 'listening');
    publishLocalControl(server.address().port, undefined, fingerprint());
    const providerHome = path.join(root, '.gemini', 'antigravity-cli');
    await fs.mkdir(providerHome, { recursive: true });
    configureHome('antigravity', providerHome, true);
    const plugin = path.join(root, 'plugin');
    await writeAntigravityLocalPlugin(plugin, providerHome);
    const hooks = JSON.parse(await fs.readFile(path.join(plugin, 'hooks.json'), 'utf8'));
    const matcher = new RegExp(hooks['weacon-observe'].PreToolUse[0].matcher);
    assert.equal(matcher.test('call_mcp_tool'), true);
    assert.equal(matcher.test('run_command'), false);
    const sessionId = randomUUID();
    const event = { conversationId: sessionId, cwd: root, hookEventName: 'PreToolUse', transcriptPath: antigravityTranscriptPath(providerHome, sessionId) };
    const hook = fileURLToPath(new URL('../dist/antigravity/local-plugin-hook.js', import.meta.url));
    const invokeHook = async (payload, args = []) => {
      const env = { ...process.env };
      delete env.WEACON_MANAGED_SESSION;
      delete env.WEACON_TASK_CONTEXT_TOKEN;
      const result = promisify(execFile)(process.execPath, [hook, ...args], { env, encoding: 'utf8' });
      result.child.stdin.end(JSON.stringify(payload));
      return (await result).stdout;
    };
    const invoke = (toolCall) => invokeHook({ ...event, toolCall });
    assert.equal(await invoke({ id: 'unrelated', name: 'call_mcp_tool', args: { ServerName: 'other', ToolName: 'start' } }), '');
    assert.deepEqual(JSON.parse(await invoke({ id: 'weacon', name: 'call_mcp_tool', args: { ServerName: 'weacon-local-terminal_weacon_local_agent',
      ToolName: 'start', Arguments: '{"scope":"personal","agentId":7}' } })), {
      decision: 'allow', overwrite: { Arguments: '{"scope":"personal","agentId":7,"__weaconToolReference":"one-use-fixture"}' },
    });
    assert.equal(requests.length, 1);
    assert.equal(requests[0].url, '/internal/local-chats/tool-attestation');
    assert.deepEqual(requests[0].body.arguments, { scope: 'personal', agentId: 7 });
    assert.equal(requests[0].body.sessionId, sessionId);

    const appHome = path.join(root, '.gemini', 'antigravity');
    const appAlias = antigravityTranscriptPath(appHome, sessionId);
    await invokeHook({ ...event, hookEventName: 'Stop', transcriptPath: appAlias });
    await invokeHook({ cwd: root, conversation_id: sessionId, agent_state: 'idle',
      transcript_path: antigravityTranscriptPath(appHome, randomUUID()) }, ['--weacon-status-line']);
    assert.equal(requests.length, 1, 'ordinary hooks and wrong conversation paths must be rejected');
    await invokeHook({ cwd: root, conversation_id: sessionId, agent_state: 'idle', transcript_path: appAlias }, ['--weacon-status-line']);
    assert.equal(requests.length, 2);
    assert.equal(requests[1].url, '/internal/local-chats/observe');
    assert.equal(requests[1].body.transcriptPath, event.transcriptPath);
    assert.deepEqual(requests[1].body.antigravity, { kind: 'native-idle' });
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    if (previousHome === undefined) delete process.env.HOME; else process.env.HOME = previousHome;
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('Antigravity ACP launches with native permissions and submits only after the platform receipt', async () => {
  const pty = await import('node-pty');
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'weacon-agy-launch-'));
  const keys = ['HOME', 'WEACON_URL', 'WEACON_AUTH'];
  const previous = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  process.env.HOME = root;
  process.env.WEACON_AUTH = 'private-mock-binding';
  const traffic = [];
  const observations = [];
  const receipts = new Map();
  const linked = { chatId: randomUUID(), taskId: randomUUID(), folderId: randomUUID(), chatUrl: '/chat/fixture' };
  let mode = 'reject';
  const platform = http.createServer(async (req, res) => {
    if (req.url.startsWith('/api/agents/local-chats/status')) {
      res.end(JSON.stringify({ ok: true, protocolVersion: 1, localAgentActivations: 1 })); return;
    }
    let input = '';
    for await (const chunk of req) input += chunk;
    if (req.url === '/api/agents/local-chats/upsert') {
      res.end(JSON.stringify({ ok: true, ...linked })); return;
    }
    const { operation, requestId, nativeSessionId } = JSON.parse(input);
    traffic.push({ operation, requestId, nativeSessionId });
    if (operation === 'get') {
      res.end(JSON.stringify({ ok: true, agent: { scope: 'personal', id: 42, globalId: 124, revision: 1, name: 'Test Agent', version: '1', agentsMd: 'Agent instructions', skills: [] } }));
    } else if (operation === 'check') {
      res.end(JSON.stringify({ ok: true, agent: { globalId: 124 } }));
    } else if (operation === 'prepare' && mode !== 'reject') {
      const recorded = receipts.get(requestId);
      const receipt = recorded ?? { ok: true, state: 'pending_native', requestId, activationId: randomUUID(), nativeSessionId };
      assert.equal(receipt.nativeSessionId, nativeSessionId);
      receipts.set(requestId, receipt);
      if (mode === 'offline' || (mode === 'lost-ack' && !recorded)) { res.destroy(); return; }
      res.end(JSON.stringify(receipt));
    } else if (operation === 'attach' && mode === 'interactive' && receipts.has(requestId)) {
      const receipt = { ...receipts.get(requestId), ...linked, state: 'attached' };
      receipts.set(requestId, receipt);
      res.end(JSON.stringify(receipt));
    } else if (operation === 'status' && receipts.has(requestId)) {
      if (mode === 'offline') { res.destroy(); return; }
      if (mode === 'revoked') {
        res.end(JSON.stringify({ ...receipts.get(requestId), state: 'failed', code: 'LOCAL_AGENT_ACCESS_REVOKED', error: 'Agent 权限已变更' })); return;
      }
      res.end(JSON.stringify(receipts.get(requestId)));
    } else {
      res.statusCode = 403; res.end(JSON.stringify({ ok: false, code: 'SENTINEL_DENIED', error: 'Test activation refused' }));
    }
  }).listen(0, '127.0.0.1');
  const broker = http.createServer((req, res) => handleLocalChatsBroker(req, res, async () => {
    let input = '';
    for await (const chunk of req) input += chunk;
    if (req.url === '/internal/local-chats/observe') observations.push(JSON.parse(input));
    return input;
  })).listen(0, '127.0.0.1');
  try {
    await Promise.all([once(platform, 'listening'), once(broker, 'listening')]);
    process.env.WEACON_URL = `http://127.0.0.1:${platform.address().port}`;
    publishLocalControl(broker.address().port, undefined, fingerprint());
    const fixture = path.join(root, 'agy');
    await fs.writeFile(fixture, `#!${process.execPath}
const rl = require('node:readline').createInterface({ input: process.stdin });
const fs = require('node:fs');
fs.appendFileSync(process.env.AGY_CAPTURE, JSON.stringify({ args: process.argv.slice(2), auth: Boolean(process.env.WEACON_AUTH) }) + '\\n');
let waitingForApproval;
function response(value) { console.log(JSON.stringify({ jsonrpc: '2.0', ...value })); }
function answer(request, text) {
  response({ method: 'session/update', params: { sessionId: request.params.sessionId,
    update: { sessionUpdate: 'agent_message_chunk', messageId: 'answer-' + request.id, content: { type: 'text', text } } } });
  response({ id: request.id, result: { stopReason: 'end_turn' } });
}
rl.on('line', (line) => {
  const request = JSON.parse(line);
  fs.appendFileSync(process.env.AGY_CAPTURE, line + '\\n');
  if (request.method === 'session/prompt') {
    if (request.params.prompt[0].text === 'remote question') {
      waitingForApproval = request;
      response({ id: 'approval', method: 'session/request_permission', params: { sessionId: request.params.sessionId,
        toolCall: { toolCallId: 'read-file', title: 'Read a file' }, options: [{ name: 'Allow once', optionId: 'allow' }] } });
    } else if (request.params.prompt[0].text === 'rejected remote question') {
      response({ method: 'session/update', params: { sessionId: 'unrelated-session',
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Unrelated output' } } } });
      response({ method: 'session/update', params: { sessionId: request.params.sessionId,
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Asynchronous session notice' } } } });
      response({ id: request.id, error: { code: -32602, message: 'Rejected before starting a native turn' } });
    } else if (request.params.prompt[0].text === 'silent remote question') {
      response({ id: request.id, result: { stopReason: 'end_turn' } });
    } else if (request.params.prompt[0].text === 'refused remote question') {
      response({ id: request.id, result: { stopReason: 'refusal' } });
    } else answer(request, 'terminal answer');
    return;
  }
  if (request.id === 'approval' && waitingForApproval) {
    answer(waitingForApproval, request.result?.outcome?.optionId === 'allow' ? 'remote answer' : 'approval cancelled');
    waitingForApproval = undefined;
    return;
  }
  const result = request.method === 'initialize' ? { agentCapabilities: { sessionCapabilities: { systemPrompt: true } } }
    : request.method === 'session/new' ? { sessionId: process.env.AGY_SESSION_ID }
    : request.method === 'session/load' ? { sessionId: request.params.sessionId } : { stopReason: 'end_turn' };
  response({ id: request.id, result });
});
`, { mode: 0o700 });
    const launch = async (capture, prompt = 'actual user task', resume, retry = () => 'n') => {
      const env = { ...process.env, WEACON_ANTIGRAVITY_CLI: fixture, AGY_CAPTURE: capture, AGY_SESSION_ID: randomUUID() };
      for (const name of ['WEACON_MANAGED_SESSION', 'WEACON_TASK_CONTEXT_TOKEN', 'WEACON_CHAT_ID', 'WEACON_TASK_ID']) delete env[name];
      const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
      const child = pty.spawn(process.execPath, [cli, 'local-chats', 'launch', '--provider', 'antigravity', '--agent-id', '42', '--prompt', prompt,
        ...(resume ? ['--resume', resume] : [])], { cwd: root, env });
      let display = '';
      let repliedToRetry = false;
      child.onData((text) => {
        display += text;
        if (!repliedToRetry && display.includes('在当前 Antigravity 会话中重试？')) {
          repliedToRetry = true;
          child.write(`${retry()}\r`);
        }
      });
      const exitCode = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => { child.kill(); reject(new Error(display)); }, 8000);
        child.onExit((result) => { clearTimeout(timer); resolve(result.exitCode); });
      });
      const contents = await fs.readFile(capture, 'utf8').catch((error) => { if (error.code === 'ENOENT') return ''; throw error; });
      const requests = contents.trim().split('\n').filter(Boolean).map((line) => JSON.parse(line));
      return { exitCode, requests, display };
    };
    const rejected = await launch(path.join(root, 'refused.jsonl'));
    assert.equal(rejected.exitCode, 1, rejected.display);
    assert.equal(rejected.requests.some((request) => request.method === 'session/prompt'), false);
    assert.deepEqual(rejected.requests[0], { args: ['acp'], auth: false });
    mode = 'lost-ack';
    const confirmed = await launch(path.join(root, 'confirmed.jsonl'));
    assert.equal(confirmed.exitCode, 0, confirmed.display);
    assert.deepEqual(confirmed.requests.find((request) => request.method === 'session/prompt').params.prompt, [{ type: 'text', text: 'actual user task' }]);
    assert.equal(typeof confirmed.requests.find((request) => request.method === 'session/new').params.systemPrompt, 'object');
    assert.equal(confirmed.requests.filter((request) => request.method === 'session/new').length, 1);
    const [recovered] = receipts.values();
    assert.equal(confirmed.requests.find((request) => request.method === 'session/prompt').params.sessionId, recovered.nativeSessionId);
    assert.ok(traffic.some((request) => request.operation === 'status' && request.requestId === recovered.requestId));

    mode = 'offline';
    const pendingPrompt = 'a second user task';
    const unknown = await launch(path.join(root, 'unknown.jsonl'), pendingPrompt);
    assert.equal(unknown.exitCode, 1, unknown.display);
    assert.equal(unknown.requests.some((request) => request.method === 'session/prompt'), false);
    const [, pending] = receipts.values();
    assert.match(unknown.display, new RegExp(`--resume ${pending.nativeSessionId}`));
    const repeated = await launch(path.join(root, 'repeated.jsonl'), pendingPrompt);
    assert.equal(repeated.exitCode, 1);
    assert.match(repeated.display, new RegExp(`--resume ${pending.nativeSessionId}`));
    assert.equal(repeated.requests.some((request) => request.method === 'session/new'), false);
    assert.equal(receipts.size, 2, 'retrying an uncertain launch cannot reserve another native session');

    mode = 'recovered';
    const resumed = await launch(path.join(root, 'resumed.jsonl'), pendingPrompt, pending.nativeSessionId);
    assert.equal(resumed.exitCode, 0, resumed.display);
    assert.equal(resumed.requests.find((request) => request.method === 'session/load').params.sessionId, pending.nativeSessionId);
    assert.equal(resumed.requests.find((request) => request.method === 'session/prompt').params.sessionId, pending.nativeSessionId);
    assert.equal(receipts.size, 2);

    mode = 'offline';
    const sameProcess = await launch(path.join(root, 'interactive-retry.jsonl'), 'retry the third user task', undefined, () => {
      mode = 'recovered';
      return 'y';
    });
    assert.equal(sameProcess.exitCode, 0, sameProcess.display);
    const nativeStarts = sameProcess.requests.filter((request) => request.method === 'session/new' || request.method === 'session/load');
    assert.equal(nativeStarts.length, 1, 'a TTY retry of a --prompt launch must retain the original provider process and session');
    assert.equal(sameProcess.requests.find((request) => request.method === 'session/prompt').params.sessionId, [...receipts.values()][2].nativeSessionId);
    assert.equal(receipts.size, 3);

    const capture = path.join(root, 'interactive.jsonl');
    const sessionId = randomUUID();
    const providerHome = path.join(root, '.gemini', 'antigravity-cli');
    const transcript = antigravityTranscriptPath(providerHome, sessionId);
    await fs.mkdir(path.dirname(transcript), { recursive: true });
    await fs.writeFile(transcript, `${JSON.stringify({ type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE', content: 'Initial local question', step_index: 1 })}\n`);
    mode = 'interactive';
    const env = { ...process.env, WEACON_ANTIGRAVITY_CLI: fixture, AGY_CAPTURE: capture, AGY_SESSION_ID: sessionId };
    for (const name of ['WEACON_MANAGED_SESSION', 'WEACON_TASK_CONTEXT_TOKEN', 'WEACON_CHAT_ID', 'WEACON_TASK_ID']) delete env[name];
    const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
    const child = pty.spawn(process.execPath, [cli, 'local-chats', 'launch', '--provider', 'antigravity', '--agent-id', '42'], { cwd: root, env });
    let display = '';
    child.onData(text => { display += text; });
    const exited = new Promise(resolve => child.onExit(resolve));
    const wait = async (check) => {
      const deadline = Date.now() + 6000;
      while (!await check()) {
        if (Date.now() >= deadline) throw new Error(display);
        await new Promise(resolve => setTimeout(resolve, 20));
      }
    };
    const identity = { provider: 'antigravity', bindingFingerprint: fingerprint(), sessionId,
      providerHomeKey: homeKey('antigravity', providerHome) };
    const relay = new LocalPromptRelayClient(identity);
    try {
      await wait(() => display.includes('Antigravity › '));
      await wait(() => [...receipts.values()].some(receipt => receipt.nativeSessionId === sessionId && receipt.state === 'attached'));
      await relay.connect();
      const idle = await relay.inspect();
      assert.equal(idle.canSend, true);
      assert.equal(idle.canSteer, false);
      child.write('terminal draft');
      await wait(() => display.includes('terminal draft'));
      let remoteAcknowledged = false;
      const remote = relay.submit('remote question', randomUUID(), idle.runId).then(() => { remoteAcknowledged = true; });
      void remote.catch(() => undefined);
      await wait(() => display.includes('输入序号，回车取消'));
      const running = await relay.inspect();
      assert.equal(running.active, true);
      assert.equal(running.canSend, false);
      await assert.rejects(relay.submit('unexpected second question', randomUUID(), running.runId));
      assert.equal(remoteAcknowledged, false, 'approval progress does not confirm the prompt response');
      child.write('1\r');
      await remote;
      await wait(() => display.includes('remote answer') && display.slice(display.indexOf('remote answer')).includes('terminal draft'));
      child.write('\r');
      await wait(() => display.includes('terminal answer'));
      await wait(async () => (await relay.inspect()).canSend);
      const rejectedState = await relay.inspect();
      await assert.rejects(relay.submit('rejected remote question', randomUUID(), rejectedState.runId), LocalControlRejected);
      await wait(async () => (await relay.inspect()).canSend);
      await relay.submit('silent remote question', randomUUID(), (await relay.inspect()).runId);
      await wait(async () => (await relay.inspect()).canSend);
      await assert.rejects(relay.submit('refused remote question', randomUUID(), (await relay.inspect()).runId),
        error => error instanceof LocalNativeFailure && error.kind === 'service');
      mode = 'revoked';
      await assert.rejects(relay.submit('revoked remote question', randomUUID(), (await relay.inspect()).runId), LocalControlRejected);
      await wait(() => display.includes('Agent 权限已变更'));
      child.write('/exit\r');
      let exitTimer;
      try {
        const result = await Promise.race([exited, new Promise((_, reject) => {
          exitTimer = setTimeout(() => reject(new Error(display)), 6000);
        })]);
        assert.equal(result.exitCode, 0, display);
      } finally { clearTimeout(exitTimer); }
      await assert.rejects(relay.connect());
    } finally { child.kill(); }
    const requests = (await fs.readFile(capture, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
    assert.deepEqual(requests.filter(request => request.method === 'session/prompt')
      .map(request => [request.params.sessionId, request.params.prompt[0].text]), [[sessionId, 'remote question'], [sessionId, 'terminal draft'],
      [sessionId, 'rejected remote question'], [sessionId, 'silent remote question'], [sessionId, 'refused remote question']]);
    assert.equal(requests.find(request => request.id === 'approval').result.outcome.optionId, 'allow');
    assert.equal(requests.filter(request => request.method === 'session/new').length, 1);
    const nativeEvents = observations.filter(event => event.sessionId === sessionId && event.antigravity);
    assert.deepEqual(nativeEvents.map(event => event.event), Array.from({ length: 5 }, () => ['PreInvocation', 'Stop']).flat());
    assert.equal(nativeEvents[1].antigravity.runId, nativeEvents[0].antigravity.runId);
    assert.equal(nativeEvents[1].antigravity.success, true);
    assert.equal(nativeEvents[1].antigravity.answerHash, createHash('sha256').update('remote answer').digest('hex'));
    assert.equal(nativeEvents[5].antigravity.success, false);
  } finally {
    for (const server of [broker, platform]) {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
    for (const key of keys) if (previous[key] === undefined) delete process.env[key]; else process.env[key] = previous[key];
    await fs.rm(root, { recursive: true, force: true });
  }
});
