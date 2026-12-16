// Run against the existing isolated, lockfile-verified DSH 0.2.2-alpha.2 runtime.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { publishLocalControl } from '../dist/local-control.js';
import { configureHome, fingerprint, homeRegistrations, saveLocator } from '../dist/local-chats/store.js';
import { verifyLocalSessionProof } from '../dist/local-chats/session-proof.js';
import { nativeFirstQuery, nativeRuntimeState, registerLocator } from '../dist/local-chats/locator.js';
import { hasNativeUserQuery } from '../dist/local-chats/admission.js';
import { nativeCompletion } from '../dist/local-chats/completion.js';
import { localChatAction } from '../dist/local-chats/actions.js';
import { LocalPromptRelayClient } from '../dist/local-chats/prompt-relay.js';
import { DSH_RUNTIME_REVISION, DSH_VERSION } from '../dist/dsh/types.js';
import { dshRuntime } from '../dist/dsh/runtime.js';

const runtime = path.resolve(process.argv[2] ?? dshRuntime().root);
const pty = createRequire(import.meta.url)('node-pty');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'weacon-native-local-dsh-'));
const dshHome = path.join(root, '.dsh');
const cwd = path.join(root, 'workspace');
const sessionId = randomUUID();
const originalHome = process.env.HOME;
process.env.HOME = root;
fs.mkdirSync(dshHome); fs.mkdirSync(cwd);
const expectedCwd = fs.realpathSync(cwd);
fs.writeFileSync(path.join(root, 'AGENTS.md'), 'Fixture instructions');
let control, confirmed = false, requestError, child, terminal;
let launching = false, launchedSessionId, prematureToolSent = false, prematureToolDenied = false;
let activationRequests = 0;
let followupVerified = false;
let rejectFollowup = false;
let stallFollowupRead = false;
let stalledReadClosed = false;
const stalledPrompt = 'This stalled DeepSeek Harness follow-up must not be delivered';
const missingWorkspacePrompt = 'This DeepSeek Harness follow-up cannot start without its workspace';
const longFollowupAnswer = `Native DSH resumed answer${'界'.repeat(3_000)}-final-tail`;
const server = http.createServer(async (req, res) => {
  try {
    let raw = ''; for await (const chunk of req) raw += chunk;
    if (req.url === '/internal/local-chats/observe') { res.statusCode = 404; res.end('{}'); return; }
    const input = JSON.parse(raw);
    if (req.url === '/internal/local-chats/plugin/config') {
      assert.equal(req.headers.authorization, `Bearer ${control.token}`);
      assert.deepEqual(input, { provider: 'dsh', providerHome: dshHome, enabled: true });
      res.end('{"ok":true}'); return;
    }
    if (req.url === '/internal/local-chats/agent') {
      assert.equal(req.headers.authorization, `Bearer ${control.token}`);
      const proof = verifyLocalSessionProof(input.sessionProof);
      assert.equal(proof.provider, 'dsh');
      assert.equal(proof.cwd, expectedCwd);
      if (input.operation === 'status' || input.operation === 'read') {
        assert.equal(proof.sessionId, launchedSessionId);
        assert.ok(proof.transcriptPath?.endsWith('session.v4.jsonl'));
        if (input.operation === 'read') {
          assert.deepEqual(input.resource, { path: 'AGENTS.md' });
          if (rejectFollowup) { res.statusCode = 403; res.end('{"ok":false}'); return; }
          if (stallFollowupRead) {
            res.once('close', () => { stalledReadClosed = true; });
            return;
          }
        }
        res.end(JSON.stringify({ ok: true, state: 'attached', activationId: 'fixture-activation' })); return;
      }
      assert.equal(input.operation, 'start');
      assert.deepEqual(input.agentRef, { scope: 'personal', agentId: 17 });
      if (launching) { assert.notEqual(proof.sessionId, sessionId); launchedSessionId = proof.sessionId; }
      else assert.equal(proof.sessionId, sessionId);
      activationRequests++;
      res.end(JSON.stringify({ ok: true, state: 'pending_native', activationId: 'fixture-activation', entrypoint: path.join(root, 'AGENTS.md') }));
      return;
    }
    assert.equal(req.url, '/v1/chat/completions');
    assert.ok(!raw.includes(control.token));
    assert.ok(!raw.includes('<session-proof>'));
    assert.ok(!raw.includes(stalledPrompt));
    assert.ok(!raw.includes(missingWorkspacePrompt));
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const chunk = (delta, finish_reason = null) => res.write(`data: ${JSON.stringify({ id: 'local-fixture', object: 'chat.completion.chunk',
      created: 1, model: 'fixture', choices: [{ index: 0, delta, finish_reason }] })}\n\n`);
    if (raw.includes('Read the same native conversation from Weacon')) {
      assert.ok(raw.includes('Continue using the Weacon Agent already selected for this native session'));
      assert.ok(raw.includes('Local DSH fixture answer'));
      followupVerified = true;
      chunk({ role: 'assistant', content: longFollowupAnswer }); chunk({}, 'stop');
    } else if (!input.tools?.some(tool => tool.function?.name === 'weacon_agent_start')) {
      chunk({ role: 'assistant', content: 'Local DSH fixture title' }); chunk({}, 'stop');
    } else if (activationRequests === 0) {
      if (launching && !prematureToolSent) {
        assert.ok(input.tools.some(tool => tool.function.name === 'bash'));
        prematureToolSent = true;
        chunk({ role: 'assistant', tool_calls: [{ index: 0, id: 'premature-call', type: 'function', function: { name: 'bash',
          arguments: '{"description":"Fixture writes a marker","command":"printf premature > pre-activation.txt"}' } }] });
        chunk({}, 'tool_calls'); res.end('data: [DONE]\n\n'); return;
      }
      if (launching) {
        const denial = input.messages.find(message => message.role === 'tool' && message.tool_call_id === 'premature-call');
        assert.match(JSON.stringify(denial), /Activate and register the confirmed Weacon Agent/);
        prematureToolDenied = true;
      }
      const prior = input.messages.find(message => message.role === 'tool' && message.tool_call_id === 'fixture-call');
      assert.equal(prior, undefined, JSON.stringify(prior));
      assert.ok(input.tools.some(tool => tool.function.name === 'weacon_agent_start'));
      chunk({ role: 'assistant', tool_calls: [{ index: 0, id: 'fixture-call', type: 'function', function: { name: 'weacon_agent_start',
        arguments: '{"scope":"personal","agentId":17}' } }] });
      chunk({}, 'tool_calls');
    } else {
      const result = input.messages.find(message => message.role === 'tool' && message.tool_call_id === 'fixture-call');
      assert.ok(JSON.stringify(result).includes('fixture-activation'));
      confirmed = true;
      chunk({ role: 'assistant', content: 'Local DSH fixture answer' });
      chunk({}, 'stop');
    }
    res.end('data: [DONE]\n\n');
  } catch (error) { requestError ??= error; res.destroy(error); }
});
try {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  control = publishLocalControl(server.address().port, undefined, fingerprint());
  configureHome('dsh', dshHome, true);
  const patch = path.join(root, 'patch.json');
  const controlSocket = path.join(root, 'native.sock');
  fs.writeFileSync(patch, JSON.stringify([
    { insert: [{ id: 'weacon-local-agent', name: path.resolve(import.meta.dirname, '../dist/dsh/local-weacon-plugin.js'), inject: ['tools', 'systemPrompt'], config: { providerHome: dshHome } },
      { id: 'weacon-control', name: path.resolve(import.meta.dirname, '../dist/dsh/native-plugin.js'), inject: ['agents', 'permissionPresets', 'planMode', 'commands', 'systemPrompt'], config: { socketPath: controlSocket, sessionId } }] },
    { id: 'llm-pi-ai', config: { providers: { fixture: { api: 'openai-completions', apiKeyEnv: 'FIXTURE_API_KEY',
      baseURL: `http://127.0.0.1:${server.address().port}/v1`, models: [{ id: 'fixture', input: ['text'], contextWindow: 16384, maxTokens: 1024 }] } } } },
    { id: 'session-persistence-jsonl', config: { root: path.join(dshHome, 'sessions'), compression: 'none' } },
    ...['schedule', 'tool-schedule', 'tool-plugin-manager', 'session-log-deepseek', 'session-telemetry-otel'].map(id => ({ id, disabled: true })),
  ]));
  child = spawn(path.join(runtime, 'node_modules/node/bin/node'), [path.resolve(import.meta.dirname, '../dist/dsh/worker.js'), runtime], {
    cwd, env: { HOME: root, DSH_HOME: dshHome, PATH: process.env.PATH, FIXTURE_API_KEY: 'fixture-only' }, stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
  });
  let reason, stderr = ''; const evidence = [];
  child.stderr.on('data', bytes => { stderr = (stderr + bytes).slice(-3000); });
  child.on('message', message => {
    if (evidence.length < 18) evidence.push([message.type, message.payload?.type ?? message.payload?.kind]);
    if (message.type === 'error') reason = message.payload.error;
    if (message.type === 'interaction') child.send({ type: 'answer', requestId: message.payload.requestId, answer: { outcome: 'allowed-once' } });
  });
  child.send({ type: 'start', payload: { operation: 'turn', home: dshHome, cwd, sessionId, resume: false, patch, controlSocket,
    provider: 'fixture', model: 'fixture', permission: 'workspace-write', plan: false, content: [{ type: 'text', text: 'Start the selected Weacon Agent' }] } });
  const timer = setTimeout(() => child.kill('SIGKILL'), 30_000);
  const [exit] = await once(child, 'close'); clearTimeout(timer);
  assert.ifError(requestError);
  assert.equal(exit, 0, reason ?? `${stderr}\nObserved: ${JSON.stringify({ evidence, activationRequests })}`);
  assert.equal(activationRequests, 1);
  assert.equal(confirmed, true);
  const queue = path.join(root, '.weacon', 'local-chats', 'queue');
  const queueEvents = fs.readdirSync(queue).map(file => JSON.parse(fs.readFileSync(path.join(queue, file), 'utf8')));
  assert.ok(queueEvents.some(event => event.sessionId === sessionId && event.event === 'UserPromptSubmit'));
  assert.ok(queueEvents.some(event => event.sessionId === sessionId && event.event === 'Stop'));
  assert.ok(!JSON.stringify(queueEvents).includes('selected Weacon Agent'));
  const hook = { ...homeRegistrations()[0], eventId: randomUUID(), sessionId, cwd, event: 'Stop', observedAt: new Date().toISOString() };
  const locator = registerLocator(hook);
  locator.taskId = 'local-task'; locator.chatId = 'local-chat'; saveLocator(locator);
  assert.equal(await hasNativeUserQuery(locator), true);
  assert.equal(nativeFirstQuery(locator), 'Start the selected Weacon Agent');
  assert.equal(nativeRuntimeState(locator, 'Stop'), 'idle');
  assert.equal((await nativeCompletion(locator, hook)).answer, 'Local DSH fixture answer');
  const history = await localChatAction('task-chat-send-dsh', { operation: 'history', taskId: locator.taskId, chatId: locator.chatId, sessionId });
  assert.equal(history.ok, true, JSON.stringify(history));
  assert.match(JSON.stringify(history.result), /Local DSH fixture answer/);
  assert.equal((await localChatAction('task-chat-send-dsh', { operation: 'turn', taskId: locator.taskId, chatId: locator.chatId, sessionId })).ok, false);

  const installedRuntime = path.join(root, '.weacon', 'runtime', 'dsh', DSH_RUNTIME_REVISION);
  fs.mkdirSync(installedRuntime, { recursive: true });
  fs.symlinkSync(path.join(runtime, 'node_modules'), path.join(installedRuntime, 'node_modules'));
  const lock = fs.readFileSync(path.join(runtime, 'package-lock.json'));
  fs.writeFileSync(path.join(installedRuntime, 'package-lock.json'), lock);
  fs.writeFileSync(path.join(installedRuntime, 'manifest.json'), JSON.stringify({ version: 1, revision: DSH_RUNTIME_REVISION, dshVersion: DSH_VERSION,
    root: installedRuntime, node: path.join(installedRuntime, 'node_modules', 'node', 'bin', 'node'), lockSha256: createHash('sha256').update(lock).digest('hex') }));
  const nativeModel = JSON.parse(fs.readFileSync(patch, 'utf8')).find(row => row.id === 'llm-pi-ai');
  fs.writeFileSync(path.join(dshHome, 'cordis.patch.yml'), JSON.stringify([nativeModel,
    { id: 'agent-default-model', config: { provider: 'fixture', model: 'fixture' } },
    ...['schedule', 'tool-schedule', 'tool-plugin-manager', 'session-log-deepseek', 'session-telemetry-otel'].map(id => ({ id, disabled: true })),
  ]));
  launching = true; confirmed = false; activationRequests = 0;
  terminal = pty.spawn(process.execPath, [path.resolve(import.meta.dirname, '../dist/cli.js'), 'local-chats', 'launch', '--provider', 'dsh', '--cwd', cwd], {
    name: 'xterm-256color', cols: 120, rows: 30, cwd, env: { HOME: root, DSH_HOME: dshHome, PATH: process.env.PATH,
      FIXTURE_API_KEY: 'fixture-only', WEACON_AUTH: 'fixture-only-platform-credential' },
  });
  let output = '', sent = false;
  terminal.onData(text => {
    output += text;
    if (!sent && output.includes('Ctrl+D')) { sent = true; terminal.write('Use the confirmed Weacon Agent for launcher verification\r\x04'); }
  });
  const ended = await new Promise(resolve => {
    const limit = setTimeout(() => { terminal.kill(); resolve(-1); }, 25_000);
    terminal.onExit(({ exitCode }) => { clearTimeout(limit); resolve(exitCode); });
  });
  terminal = undefined;
  assert.ifError(requestError);
  assert.equal(ended, 0, output.slice(-3000));
  assert.equal(activationRequests, 1);
  assert.equal(confirmed, true);
  assert.ok(launchedSessionId);
  assert.equal(prematureToolDenied, true);
  assert.equal(fs.existsSync(path.join(cwd, 'pre-activation.txt')), false);
  assert.match(output, /Local DSH fixture answer/);

  const oneShotSessionId = launchedSessionId;
  launching = true; confirmed = false; activationRequests = 0; prematureToolSent = false; prematureToolDenied = false;
  terminal = pty.spawn(process.execPath, [path.resolve(import.meta.dirname, '../dist/cli.js'), 'local-chats', 'launch', '--provider', 'dsh',
    '--cwd', cwd, '--stay-open', '--prompt', 'Use the confirmed Weacon Agent for opt-in launcher verification'], {
    name: 'xterm-256color', cols: 120, rows: 30, cwd, env: { HOME: root, DSH_HOME: dshHome, PATH: process.env.PATH,
      FIXTURE_API_KEY: 'fixture-only', WEACON_AUTH: 'fixture-only-platform-credential' },
  });
  const optedInTerminal = terminal;
  let standaloneExit;
  const optedInExit = new Promise(resolve => optedInTerminal.onExit(({ exitCode }) => { standaloneExit = exitCode; resolve(exitCode); }));
  let optedInOutput = '';
  optedInTerminal.onData(text => { optedInOutput += text; });
  async function waitForOutput(pattern) {
    for (let step = 0; step < 250 && !pattern.test(optedInOutput); step++) {
      assert.ifError(requestError);
      const exited = await Promise.race([optedInExit.then(() => true), new Promise(resolve => setTimeout(() => resolve(false), 100))]);
      if (exited) break;
    }
    assert.ifError(requestError);
    assert.match(optedInOutput, pattern, `opt-in launcher status: ${JSON.stringify({ standaloneExit, activationRequests, confirmed, optedInOutput })}`);
  }
  await waitForOutput(/已启用原生会话/);
  assert.notEqual(launchedSessionId, oneShotSessionId);
  const relayIdentity = { provider: 'dsh', bindingFingerprint: control.bindingFingerprint,
    providerHomeKey: homeRegistrations()[0].providerHomeKey, sessionId: launchedSessionId };
  const relay = new LocalPromptRelayClient(relayIdentity);
  await relay.connect();
  let before = await relay.inspect();
  assert.equal(before.canSend, true);
  assert.equal(before.canSteer, false);
  rejectFollowup = true;
  await assert.rejects(relay.submit('Read the same native conversation from Weacon', randomUUID(), before.runId));
  assert.equal(followupVerified, false);
  rejectFollowup = false;

  const resumedLocator = registerLocator({ ...homeRegistrations()[0], eventId: randomUUID(), sessionId: launchedSessionId,
    cwd, event: 'Stop', observedAt: new Date().toISOString() });
  resumedLocator.taskId = 'local-resumed-task'; resumedLocator.chatId = 'local-resumed-chat'; saveLocator(resumedLocator);
  const actionBase = { taskId: resumedLocator.taskId, chatId: resumedLocator.chatId, sessionId: launchedSessionId };
  const movedWorkspace = path.join(root, 'workspace-moved');
  fs.renameSync(cwd, movedWorkspace);
  try {
    before = await relay.inspect();
    const messageId = randomUUID();
    const denied = await localChatAction('task-chat-send-dsh', { ...actionBase, operation: 'local-send', messageId,
      text: missingWorkspacePrompt, expectedRunId: before.runId, intent: 'send' });
    assert.ifError(requestError);
    assert.equal(denied.result.delivery.status, 'rejected');
    const saved = await localChatAction('task-chat-send-dsh', { ...actionBase, operation: 'local-receipt', messageId });
    assert.deepEqual(saved.result.delivery, denied.result.delivery);
  } finally { fs.renameSync(movedWorkspace, cwd); }

  stallFollowupRead = true;
  before = await relay.inspect();
  const stalledMessageId = randomUUID();
  const timedOut = await localChatAction('task-chat-send-dsh', { ...actionBase, operation: 'local-send', messageId: stalledMessageId,
    text: stalledPrompt, expectedRunId: before.runId, intent: 'send' });
  assert.equal(timedOut.result.delivery.status, 'rejected');
  const persisted = await localChatAction('task-chat-send-dsh', { ...actionBase, operation: 'local-receipt', messageId: stalledMessageId });
  assert.deepEqual(persisted.result.delivery, timedOut.result.delivery);
  for (let step = 0; step < 20 && !stalledReadClosed; step++) await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(stalledReadClosed, true);
  stallFollowupRead = false;

  before = await relay.inspect();
  await relay.submit('Read the same native conversation from Weacon', randomUUID(), before.runId);
  await waitForOutput(/-final-tail/);
  // Wait for the native write handle to flush and close before checking history.
  for (let step = 0; step < 100 && !(await relay.inspect()).canSend; step++) await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal((await relay.inspect()).canSend, true);
  assert.equal(followupVerified, true);
  assert.equal(activationRequests, 1);
  const continued = fs.readFileSync(resumedLocator.nativeFile, 'utf8');
  assert.match(continued, /Use the confirmed Weacon Agent for opt-in launcher verification/);
  assert.ok(!continued.includes(missingWorkspacePrompt));
  assert.ok(!continued.includes(stalledPrompt));
  assert.match(continued, /Read the same native conversation from Weacon/);
  assert.ok(continued.includes(longFollowupAnswer));
  assert.equal(optedInOutput.split('Local DSH fixture answer').length - 1, 1);
  assert.equal(optedInOutput.split('Native DSH resumed answer').length - 1, 1);
  assert.ok(optedInOutput.includes(longFollowupAnswer));
  optedInTerminal.write('/exit\r');
  const optExit = await Promise.race([optedInExit, new Promise(resolve => { const timer = setTimeout(() => resolve(-1), 3000); timer.unref(); })]);
  assert.equal(optExit, 0, optedInOutput.slice(-3000));
  terminal = undefined;
  await assert.rejects(new LocalPromptRelayClient(relayIdentity).connect());
  console.log('Verified native DeepSeek Harness tool, history, successful completion, and opt-in continuation using a local model fixture.');
} finally {
  terminal?.kill(); child?.kill(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
  if (originalHome === undefined) delete process.env.HOME; else process.env.HOME = originalHome;
  fs.rmSync(root, { recursive: true, force: true });
}
