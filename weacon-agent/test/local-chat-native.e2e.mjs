// Explicit real-CLI acceptance test. Uses isolated homes and local deterministic model APIs.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import { runPlugin } from '../dist/plugin-core/plugin-engine.js';
import { publishLocalControl } from '../dist/local-control.js';
import { handleLocalChatsBroker } from '../dist/local-chats/broker.js';
import { wakeLocalChats } from '../dist/local-chats/runtime.js';
import { allLocalLocators, fingerprint } from '../dist/local-chats/store.js';
import { localChatAction } from '../dist/local-chats/actions.js';
import { readNativeSessionHistory } from '../dist/actions/session-history-reader.js';
const require = createRequire(import.meta.url); const pty = require('node-pty');
const previous = { ...process.env };
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'weacon-cli-acceptance-'));
const delay = ms => new Promise(r => setTimeout(r, ms));
const wait = async (fn, label) => { for (let i = 0; i < 600; i++) { const result = await fn(); if (result) return result; await delay(100); } throw new Error('timeout: ' + label); };
let terminal; const servers = []; const completions = []; const events = []; const attached = []; const results = [];
const activations = new Map();
const heldResponses = [];
try {
  for (const key of Object.keys(process.env)) if (key.startsWith('WEACON_') || key.startsWith('ANTHROPIC_') || key.startsWith('OPENAI_') || ['CLAUDECODE', 'CLAUDE_CODE_SESSION_ID'].includes(key)) delete process.env[key];
  process.env.HOME = root; process.env.TMPDIR = root;
  process.env.CLAUDE_CONFIG_DIR = path.join(root, 'claude'); process.env.PI_CODING_AGENT_DIR = path.join(root, 'pi');
  for (const home of [process.env.CLAUDE_CONFIG_DIR, process.env.PI_CODING_AGENT_DIR]) fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  const platform = http.createServer(async (req, res) => {
    let raw = ''; for await (const chunk of req) raw += chunk;
    res.setHeader('content-type', 'application/json');
    if (req.url.startsWith('/api/agents/local-chats/status')) res.end(JSON.stringify({ ok: true, protocolVersion: 1, supportedProviders: ['claude-code', 'pi', 'codex', 'traex'], completionNotifications: 1, localAgentActivations: 1 }));
    else if (req.url === '/api/agents/local-chats/upsert') {
      const event = JSON.parse(raw); events.push(event); if (event.completion) completions.push(event);
      res.end(JSON.stringify({ ok: true, taskId: 'task-' + event.provider, chatId: 'chat-' + event.provider, folderId: 'folder-' + event.provider }));
    } else if (req.url === '/api/agents/local-chats/agent-configs') {
      const { operation, agentRef } = JSON.parse(raw);
      assert.deepEqual(agentRef, { scope: 'personal', agentId: 17 });
      const agent = { scope: 'personal', id: 17, globalId: 26, revision: 1, name: 'Native Agent', version: 'snapshot:1' };
      res.end(JSON.stringify({ ok: true, agent: operation === 'check' ? agent : { ...agent, agentsMd: 'Native Agent instructions', skills: [] } }));
    } else if (req.url === '/api/agents/local-chats/activations') {
      const request = JSON.parse(raw);
      if (request.operation === 'prepare') {
        assert.equal(request.configId, 26);
        assert.ok(request.provider === 'pi' || request.provider === 'claude-code');
        const receipt = { ok: true, state: 'pending_native', requestId: request.requestId, activationId: randomUUID() };
        activations.set(request.requestId, { ...request, receipt });
        res.end(JSON.stringify(receipt)); return;
      }
      const activation = activations.get(request.requestId);
      assert.ok(activation);
      if (request.operation === 'attach') {
        const native = request.event ?? events.find(e => e.locatorId === request.locatorId);
        assert.equal(native.sessionId, activation.nativeSessionId);
        if (request.event) events.push(request.event);
        const chatId = 'chat-' + activation.provider;
        activation.receipt = { ...activation.receipt, state: 'attached', chatId, taskId: 'task-' + activation.provider,
          folderId: 'folder-' + activation.provider, chatUrl: `/tasks?chat=${chatId}` };
        attached.push(activation);
      }
      res.end(JSON.stringify(activation.receipt));
    } else { res.statusCode = 404; res.end('{}'); }
  });
  await new Promise(r => platform.listen(0, '127.0.0.1', r)); servers.push(platform);
  process.env.WEACON_URL = `http://127.0.0.1:${platform.address().port}`; process.env.WEACON_AUTH = 'isolated-test-only';
  const broker = http.createServer((req, res) => handleLocalChatsBroker(req, res, async () => { let raw = ''; for await (const chunk of req) raw += chunk; return raw; }));
  await new Promise(r => broker.listen(0, '127.0.0.1', r)); servers.push(broker);
  const localControl = publishLocalControl(broker.address().port, undefined, fingerprint());
  let piStarted = false;
  let claudeStarted = false;
  let apiCalls = 0;
  const model = http.createServer(async (req, res) => {
    let raw = ''; for await (const chunk of req) raw += chunk;
    if (req.url.includes('count_tokens')) { res.setHeader('content-type', 'application/json'); res.end('{"input_tokens":10}'); return; }
    if (!req.url.includes('messages') && !req.url.includes('chat/completions')) { res.setHeader('content-type', 'application/json'); res.end('{}'); return; }
    const body = JSON.parse(raw); const last = [...body.messages].reverse().find(m => m.role === 'user');
    const text = typeof last?.content === 'string' ? last.content : (last?.content || []).filter(p => p.type === 'text').map(p => p.text).join('\n');
    const marker = text.match(/weacon-(?:native-initial|slow-turn|native-second|after-uninstall)/)?.[0];
    const answer = 'NATIVE_ACK:' + (marker || text); const n = ++apiCalls;
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    if (req.url.includes('chat/completions')) {
      const chunk = (delta, finish_reason = null) => res.write('data: ' + JSON.stringify({ id: 'completion-' + n, object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000), model: 'mock', choices: [{ index: 0, delta, finish_reason }] }) + '\n\n');
      assert.equal(raw.includes(localControl.token), false);
      assert.equal(raw.includes('<session-proof>'), false, 'Pi must not inject its session authorization into ordinary model messages');
      if (marker === 'weacon-native-initial' && !piStarted) {
        const toolResult = [...body.messages].reverse().find(message => message.role === 'tool' && message.tool_call_id === 'call_weacon_initial');
        if (!toolResult) {
          assert.ok(body.tools.some(tool => tool.function?.name === 'weacon_agent_start'), 'real Pi exposes the native Weacon tool');
          chunk({ role: 'assistant', tool_calls: [{ index: 0, id: 'call_weacon_initial', type: 'function',
            function: { name: 'weacon_agent_start', arguments: JSON.stringify({ scope: 'personal', agentId: 17 }) } }] });
          chunk({}, 'tool_calls'); res.end('data: [DONE]\n\n'); return;
        }
        const output = JSON.parse(toolResult.content);
        assert.equal(output.ok, true, JSON.stringify(output));
        assert.equal([...activations.values()].filter(activation => activation.provider === 'pi').length, 1,
          'platform confirmed the Pi activation before the model sees assets');
        assert.equal(fs.readFileSync(output.entrypoint, 'utf8'), 'Native Agent instructions');
        piStarted = true;
      }
      chunk({ role: 'assistant', content: answer }); const finish = () => { chunk({}, 'stop'); res.end('data: [DONE]\n\n'); };
      if (text.includes('slow-turn')) heldResponses.push(finish); else setTimeout(finish, 50);
    } else {
      const event = (type, value) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...value })}\n\n`);
      event('message_start', { message: { id: 'msg-' + n, type: 'message', role: 'assistant', content: [], model: 'claude-test', stop_reason: null, usage: { input_tokens: 10, output_tokens: 1 } } });
      assert.equal(raw.includes(localControl.token), false);
      assert.equal(raw.includes('<session-proof>'), false, 'Claude tools must not rely on a proof in the model context');
      if (raw.includes('weacon-native-initial') && !claudeStarted) {
        const useId = 'toolu_weacon_initial';
        const toolResult = body.messages.flatMap(message => Array.isArray(message.content) ? message.content : [])
          .find(part => part.type === 'tool_result' && part.tool_use_id === useId);
        if (!toolResult) {
          const name = 'mcp__weacon_local_agent__start';
          assert.ok(body.tools.some((tool) => tool.name === name), `real Claude exposes the approved Weacon MCP tool: ${body.tools.map(tool => tool.name).join(', ')}`);
          event('content_block_start', { index: 0, content_block: { type: 'tool_use', id: useId, name, input: {} } });
          event('content_block_delta', { index: 0, delta: { type: 'input_json_delta',
            partial_json: JSON.stringify({ scope: 'personal', agentId: 17 }) } });
          event('content_block_stop', { index: 0 });
          event('message_delta', { delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 10 } });
          event('message_stop', {}); res.end(); return;
        }
        assert.notEqual(toolResult.is_error, true, JSON.stringify(toolResult));
        const resultText = typeof toolResult.content === 'string' ? toolResult.content : toolResult.content.map((part) => part.text).join('');
        const output = JSON.parse(resultText);
        assert.equal(output.ok, true, JSON.stringify(output));
        assert.equal([...activations.values()].filter(activation => activation.provider === 'claude-code').length, 1,
          'platform confirmed the Claude activation before the model sees assets');
        assert.equal(fs.readFileSync(output.entrypoint, 'utf8'), 'Native Agent instructions');
        claudeStarted = true;
      }
      event('content_block_start', { index: 0, content_block: { type: 'text', text: '' } }); event('content_block_delta', { index: 0, delta: { type: 'text_delta', text: answer } });
      const finish = () => { event('content_block_stop', { index: 0 }); event('message_delta', { delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 10 } }); event('message_stop', {}); res.end(); };
      if (text.includes('slow-turn')) heldResponses.push(finish); else setTimeout(finish, 50);
    }
  });
  await new Promise(r => model.listen(0, '127.0.0.1', r)); servers.push(model);
  const apiUrl = `http://127.0.0.1:${model.address().port}`;
  process.env.ANTHROPIC_BASE_URL = apiUrl; process.env.ANTHROPIC_API_KEY = 'local-test-only'; process.env.ANTHROPIC_MODEL = 'claude-test';
  fs.writeFileSync(path.join(process.env.PI_CODING_AGENT_DIR, 'models.json'), JSON.stringify({ providers: { weacon_test: { baseUrl: apiUrl + '/v1', api: 'openai-completions', apiKey: 'local-test-only', models: [{ id: 'mock', contextWindow: 64000, maxTokens: 1024 }] } } }));
  const installed = await runPlugin('install', { provider: ['claude-code', 'pi'] }); assert.ok(installed.every(r => r.status === 'ready'), JSON.stringify(installed));
  for (const provider of ['claude-code', 'pi']) {
    let display = ''; let exited = false; let send;
    const childEnv = { ...process.env, ENABLE_TOOL_SEARCH: 'false' }; delete childEnv.WEACON_URL; delete childEnv.WEACON_AUTH;
    if (provider === 'pi') {
      terminal = pty.spawn('pi', ['--offline', '--no-approve', '--provider', 'weacon_test', '--model', 'mock'],
        { cwd: root, env: childEnv, name: 'xterm-256color', cols: 120, rows: 36 });
      terminal.onData(chunk => { display += chunk; }); terminal.onExit(() => { exited = true; });
      send = text => terminal.write(text + '\r'); await delay(2000);
    } else {
      const id = randomUUID();
      terminal = spawn('claude', ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json',
        '--verbose', '--replay-user-messages', '--session-id', id, '--permission-prompt-tool', 'stdio',
        '--allowedTools', 'mcp__weacon_local_agent__start'],
        { cwd: root, env: childEnv, stdio: ['pipe', 'pipe', 'pipe'] });
      terminal.stdout.on('data', chunk => { display += chunk; }); terminal.stderr.on('data', chunk => { display += chunk; });
      terminal.on('close', () => { exited = true; });
      send = text => terminal.stdin.write(JSON.stringify({ type: 'user', uuid: randomUUID(), session_id: id,
        message: { role: 'user', content: [{ type: 'text', text }] } }) + '\n');
    }
    send('weacon-native-initial');
    try {
      await wait(async () => { await wakeLocalChats(); return completions.find(e => e.provider === provider); }, provider + ' initial native persistence');
    } catch (error) { throw new Error(`${error.message}; model calls: ${apiCalls}; activations: ${activations.size}; native display: ${display.slice(-3000)}`, { cause: error }); }
    const activation = await wait(async () => { await wakeLocalChats(); return attached.find(item => item.provider === provider); },
      provider + ' Agent registration');
    const native = allLocalLocators().find(locator => locator.provider === provider);
    assert.equal(activation.locatorId, native?.locatorId);
    assert.equal(provider === 'pi' ? piStarted : claudeStarted, true);
    await wait(() => provider === 'pi' || (display.match(/"type":"result"/g) || []).length >= 1, provider + ' initial CLI idle');
    send('weacon-slow-turn');
    const locator = await wait(async () => { await wakeLocalChats(); return allLocalLocators().find(l => l.provider === provider && l.chatId); }, provider + ' registration while running');
    await wait(async () => { await wakeLocalChats(); return events.some(e => e.provider === provider && e.runtimeState === 'running' && e.firstQuery); }, provider + ' running progress');
    const action = provider === 'pi' ? 'task-chat-send-pi' : 'task-chat-send';
    const call = (operation, extra = {}) => localChatAction(action, { taskId: locator.taskId, chatId: locator.chatId, sessionId: locator.sessionId, operation, ...extra });
    const runningHistory = await wait(async () => { await wakeLocalChats(); const result = await call('history'); return result.ok && JSON.stringify(result.result).includes('weacon-slow-turn') && events.filter(e => e.provider === provider && e.runtimeState === 'running').length >= 1 ? result : null; }, provider + ' persisted running history');
    assert.equal(runningHistory.ok, true);
    assert.equal(completions.filter(e => e.provider === provider).length, 1, 'must not notify the next round before native completion');
    for (const operation of ['local-control', 'local-send', 'local-receipt', 'turn', 'steer', 'stop']) {
      assert.equal((await call(operation, { messageId: randomUUID(), text: 'forbidden-platform-prompt', intent: 'send', expectedRunId: 'a'.repeat(64) })).ok, false, operation);
    }
    await wait(() => heldResponses.length > 0, provider + ' slow model request');
    while (heldResponses.length) heldResponses.shift()();
    await wait(async () => { await wakeLocalChats(); return completions.find(e => e.provider === provider && e.completion.answer.includes('NATIVE_ACK:weacon-slow-turn')); }, provider + ' completion notification');
    await wait(() => provider === 'pi' || (display.match(/"type":"result"/g) || []).length >= 2, provider + ' slow CLI idle');
    send('weacon-native-second');
    await wait(async () => { await wakeLocalChats(); return completions.some(e => e.provider === provider && e.completion.answer.includes('NATIVE_ACK:weacon-native-second')); }, provider + ' second native turn notification');
    const history = await readNativeSessionHistory({ provider, home: locator.realHome, sessionId: locator.sessionId, chatId: locator.chatId });
    assert.ok(JSON.stringify(history).includes('NATIVE_ACK:weacon-native-second'));
    assert.ok(display.includes('weacon-native-second'));
    assert.ok(!fs.readFileSync(locator.nativeFile, 'utf8').includes('forbidden-platform-prompt'));
    const notifications = completions.filter(e => e.provider === provider);
    assert.equal(new Set(notifications.map(e => e.completion.id)).size, 3);
    assert.equal(allLocalLocators().filter(l => l.provider === provider).length, 1, 'native rounds must remain in the same mapped session');
    assert.equal(fs.existsSync(path.join(root, '.weacon', 'local-chats', 'runtimes')), false, 'observation must not create control sockets');
    const uninstalled = await runPlugin('uninstall', { provider: [provider] }); assert.equal(uninstalled[0].status, 'uninstalled');
    const before = events.filter(e => e.provider === provider).length;
    send('weacon-after-uninstall');
    await wait(() => display.includes('NATIVE_ACK:weacon-after-uninstall'), provider + ' native CLI remains usable');
    await delay(200); await wakeLocalChats();
    assert.equal(events.filter(e => e.provider === provider).length, before, 'uninstalled observers must stop reporting');
    results.push({ provider, version: execFileSync(provider === 'pi' ? 'pi' : 'claude', ['--version'], { encoding: 'utf8' }).trim(),
      nativeProcess: true, firstTurnAgentActivation: true, progressVisibleBeforeCompletion: true, nativeHistory: true, completionEvents: notifications.length,
      platformControlRejected: true, revokedImmediately: true, nativeCliUnaffected: true });
    terminal.kill(); await wait(() => exited, provider + ' shutdown'); terminal = undefined;
  }
  console.log(JSON.stringify({ ok: true, results, modelCalls: apiCalls, completionEvents: completions.length }, null, 2));
} finally {
  terminal?.kill(); for (const server of servers.reverse()) { server.closeAllConnections(); await new Promise(r => server.close(r)); }
  process.env = previous; fs.rmSync(root, { recursive: true, force: true });
}
