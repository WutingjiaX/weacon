// Linux/macOS PTY acceptance with real native CLIs, isolated Provider Homes,
// a deterministic local model endpoint and an in-process Platform fixture.
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { trustWeacon } from '../../weacon-mac/runtime/codex-trust.mjs';
import { setTimeout as delay } from 'node:timers/promises';
import * as pty from 'node-pty';
import { getAgentId } from '../dist/identity.js';
import { publishLocalControl } from '../dist/local-control.js';
import { assertNoDesktopTerminal, desktopTerminalOperation } from '../dist/desktop/terminal.js';
import { handleLocalChatsBroker } from '../dist/local-chats/broker.js';
import { wakeLocalChats } from '../dist/local-chats/runtime.js';
import { allLocalLocators, fingerprint, findTaskLocator, findLocator } from '../dist/local-chats/store.js';
import { runPlugin } from '../dist/plugin-core/plugin-engine.js';
import { writeTaskWorktreeRepos } from '../dist/task-worktree-layout.js';

const providers = process.argv.slice(2).length ? process.argv.slice(2) : ['codex', 'claude-code'];
assert.ok(providers.every(provider => ['codex', 'claude-code'].includes(provider)));
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'weacon-desktop-pty-')));
let current;
let output = '';
const unrelated = [];
const servers = [];
const approvals = new Map();
const observations = [];
const chats = new Map();
const platform = 'https://desktop-pty.fixture';
const originalFetch = globalThis.fetch;
const wait = async (label, condition, timeout = 60_000) => {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = await condition();
    if (value) return value;
    await delay(100);
  }
  throw new Error(label + ': ' + output.slice(-2500));
};
const listen = async (listener) => {
  const server = http.createServer(listener).listen(0, '127.0.0.1');
  await once(server, 'listening');
  servers.push(server);
  return 'http://127.0.0.1:' + server.address().port;
};
const readBody = async (req) => Buffer.concat(await Array.fromAsync(req)).toString();

try {
  for (const key of Object.keys(process.env)) {
    if (/^(WEACON_|ANTHROPIC_|OPENAI_|CLAUDE|CODEX|OTEL_)/.test(key)) delete process.env[key];
  }
  Object.assign(process.env, {
    HOME: root, TMPDIR: root, WEACON_AUTH: 'desktop-test-binding', WEACON_URL: platform,
    CODEX_HOME: path.join(root, '.codex'), CLAUDE_CONFIG_DIR: path.join(root, '.claude'),
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_TELEMETRY: '1', DISABLE_ERROR_REPORTING: '1',
  });
  execFileSync('mkdir', ['-p', process.env.CODEX_HOME, process.env.CLAUDE_CONFIG_DIR]);
  const platformFixture = await listen(async (req, res) => {
    res.setHeader('content-type', 'application/json');
    const respond = (status, value) => { res.statusCode = status; res.end(JSON.stringify(value)); };
    if (req.headers.authorization !== 'Bearer desktop-test-binding') { respond(401, {}); return; }
    if (req.url.startsWith('/api/agents/local-chats/status')) {
      respond(200, { ok: true, protocolVersion: 1, agentId: getAgentId(), supportedProviders: providers,
        ownerSsoId: 'desktop-owner', desktopTerminal: 1 });
      return;
    }
    const input = JSON.parse(await readBody(req));
    if (req.url.endsWith('/desktop-launch')) {
      const receipt = approvals.get(input.requestId);
      if (!receipt) { respond(404, {}); return; }
      if (input.operation === 'closed') { receipt.closed = true; respond(200, { ok: true }); return; }
      if (receipt.grant !== input.grant || receipt.consumed) { respond(409, { ok: false, error: 'consumed' }); return; }
      if (input.operation === 'consume') receipt.consumed = true;
      respond(200, { ok: true, ...receipt.target }); return;
    }
    if (req.url.endsWith('/upsert')) {
      observations.push(input);
      const known = chats.get(input.sessionId);
      const receipt = known ?? approvals.get(input.desktopRequestId);
      if (!receipt?.consumed) { respond(409, { ok: false, error: 'missing native launch claim' }); return; }
      chats.set(input.sessionId, receipt);
      respond(200, { ok: true, taskId: receipt.target.taskId, chatId: receipt.chatId, folderId: null }); return;
    }
    respond(404, {});
  });
  globalThis.fetch = (input, init) => originalFetch(
    typeof input === 'string' && input.startsWith(platform + '/') ? platformFixture + input.slice(platform.length) : input, init);
  const brokerUrl = new URL(await listen((req, res) => handleLocalChatsBroker(req, res, () => readBody(req))));
  const control = publishLocalControl(Number(brokerUrl.port), { transport: 'reverse-ws', weaconUrl: platform }, fingerprint());
  const modelRequests = [];
  const model = await listen(async (req, res) => {
    const raw = await readBody(req);
    assert.ok(!raw.includes(control.token) && !raw.includes(process.env.WEACON_AUTH));
    if (req.url.includes('count_tokens')) {
      res.setHeader('content-type', 'application/json');
      res.end('{"input_tokens":10}'); return;
    }
    if (!req.url.includes('/responses') && !req.url.includes('/messages')) { res.end('{}'); return; }
    modelRequests.push({ route: req.url, resumed: raw.includes('weacon-desktop-native-resumed') });
    const answer = raw.includes('weacon-desktop-native-resumed') ? 'DESKTOP_MODEL_ACK_RESUME' : 'DESKTOP_MODEL_ACK_FIRST';
    const id = randomUUID();
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const send = (type, payload) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...payload })}\n\n`);
    if (req.url.includes('/responses')) {
      send('response.created', { response: { id, status: 'in_progress', output: [] } });
      const item = { id: 'message-' + id, type: 'message', role: 'assistant', status: 'completed',
        content: [{ type: 'output_text', text: answer, annotations: [] }] };
      send('response.output_item.added', { output_index: 0, item: { ...item, content: [] } });
      send('response.output_text.delta', { item_id: item.id, output_index: 0, content_index: 0, delta: answer });
      send('response.output_item.done', { output_index: 0, item });
      send('response.completed', { response: { id, status: 'completed', output: [item],
        usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 } } });
    } else {
      send('message_start', { message: { id, type: 'message', role: 'assistant', content: [], model: 'claude-test',
        stop_reason: null, usage: { input_tokens: 10, output_tokens: 1 } } });
      send('content_block_start', { index: 0, content_block: { type: 'text', text: '' } });
      send('content_block_delta', { index: 0, delta: { type: 'text_delta', text: answer } });
      send('content_block_stop', { index: 0 });
      send('message_delta', { delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 5 } });
      send('message_stop', {});
    }
    res.end();
  });
  Object.assign(process.env, { ANTHROPIC_BASE_URL: model, ANTHROPIC_API_KEY: 'local-fixture', ANTHROPIC_MODEL: 'claude-test' });
  const results = [];
  for (const provider of providers) {
    const taskId = randomUUID();
    const cwd = path.join(root, '.weacon', 'tasks', taskId, 'worktree');
    fs.mkdirSync(cwd, { recursive: true });
    writeTaskWorktreeRepos(taskId, []);
    if (provider === 'codex') {
      const config = path.join(process.env.CODEX_HOME, 'config.toml');
      fs.writeFileSync(config, `model="gpt-5.4"\nmodel_provider="fixture"\ncheck_for_update_on_startup=false\nweb_search="disabled"\n[model_providers.fixture]\nname="Fixture"\nbase_url="${model}/v1"\nwire_api="responses"\nrequires_openai_auth=false\n[projects."${cwd}"]\ntrust_level="trusted"\n`);
      assert.equal((await runPlugin('install', { provider: [provider] }))[0].status, 'needs-trust');
      const review = { owner: 'desktop-owner', base: platform, binding: fingerprint(), agentId: getAgentId(),
        pid: process.pid, node: process.execPath, providerHome: process.env.CODEX_HOME };
      await assert.rejects(trustWeacon({ ...review, owner: 'unrelated' }));
      await assert.rejects(trustWeacon({ ...review, binding: '0'.repeat(64) }));
      assert.equal(await trustWeacon(review), 5);
      assert.equal(await trustWeacon(review), 0);
      assert.equal((await runPlugin('doctor', { provider: [provider], requireCurrentHook: true }))[0].status, 'ready');
    } else {
      const settings = { hasCompletedOnboarding: true, theme: 'dark', customApiKeyResponses: { approved: ['local-fixture'], rejected: [] },
        projects: { [cwd]: { hasTrustDialogAccepted: true, hasCompletedProjectOnboarding: true } } };
      for (const home of [root, process.env.CLAUDE_CONFIG_DIR]) fs.writeFileSync(path.join(home, '.claude.json'), JSON.stringify(settings));
      assert.equal((await runPlugin('install', { provider: [provider] }))[0].status, 'ready');
    }
    const reserve = (locator) => {
      const requestId = randomUUID();
      const receipt = { grant: randomBytes(32).toString('base64url'), chatId: locator?.chatId ?? randomUUID(),
        target: { environment: platform, taskId, taskName: 'Desktop Test Task', kind: 'task', provider, branch: null,
          repo: null, existing: locator ? { chatId: locator.chatId, locatorId: locator.locatorId,
            providerHomeKey: locator.providerHomeKey, sessionId: locator.sessionId } : null } };
      approvals.set(requestId, receipt);
      return { requestId, grant: receipt.grant };
    };
    const launch = async (grant) => {
      const plan = await desktopTerminalOperation({ operation: 'prepare', ...grant });
      assert.equal(plan.cwd, cwd);
      output = '';
      const env = { ...process.env, TERM: 'xterm-256color', WEACON_DESKTOP_TICKET: plan.ticket };
      delete env.WEACON_AUTH;
      current = pty.spawn(plan.node, [plan.wrapper, 'local-chats', 'desktop-enter', grant.requestId],
        { cwd, env, name: 'xterm-256color', cols: 100, rows: 32 });
      current.onData(chunk => {
        output += chunk;
        const replies = [['\x1b[6n', '\x1b[1;1R'], ['\x1b[c', '\x1b[?1;2c'], ['\x1b[?u', '\x1b[?0u'],
          ['\x1b]11;?', '\x1b]11;rgb:1111/1111/1111\x1b\\']];
        for (const [query, answer] of replies) if (chunk.includes(query)) current?.write(answer);
      });
      // A native prompt is visible only after the wrapper entered and the CLI completed its setup.
      await wait(provider + ' input', () => /Tab to queue|Type a message|Try "|for shortcuts|❯|›/i.test(output));
      // Codex paints its prompt before thread/start finishes. Sending Enter in
      // that window can leave the first message in the composer indefinitely.
      // Earlier versions without the idle OSC still need a short settling time.
      if (provider === 'codex') {
        const until = Date.now() + 3000;
        while (!output.includes('state=idle:app=codex') && Date.now() < until) await delay(50);
      }
      return plan;
    };
    const callsBefore = modelRequests.length;
    const first = reserve();
    await launch(first);
    await assert.rejects(assertNoDesktopTerminal(taskId), /退出终端/);
    await assert.rejects(desktopTerminalOperation({ operation: 'prepare', ...first }), /已被消费/);
    current.write('\x1b[200~weacon-desktop-native-first\x1b[201~');
    await delay(150);
    current.write('\r');
    const locator = await wait(provider + ' first durable registration', async () => {
      await wakeLocalChats();
      return allLocalLocators().find(value => value.provider === provider && value.chatId);
    });
    assert.equal(locator.taskId, taskId);
    assert.equal(locator.desktopRequestId, first.requestId);
    assert.equal(findTaskLocator(taskId), null);
    assert.equal(findLocator(locator.chatId).sessionId, locator.sessionId);
    assert.equal(observations.find(event => event.sessionId === locator.sessionId)?.firstQuery, 'weacon-desktop-native-first');
    await wait(provider + ' response', () => output.includes('DESKTOP_MODEL_ACK_FIRST'));
    await assert.rejects(desktopTerminalOperation({ operation: 'prepare', ...reserve(locator) }), /原终端/);
    const stopped = new Promise(resolve => current.onExit(resolve));
    current.kill('SIGTERM');
    await stopped;
    current = undefined;
    await wait(provider + ' released workspace', async () => {
      await wakeLocalChats();
      return approvals.get(first.requestId).closed;
    });
    await assertNoDesktopTerminal(taskId);
    if (provider === 'codex') {
      const otherHome = path.join(root, 'other-codex-home');
      const otherTask = path.join(root, 'other-task');
      fs.mkdirSync(otherHome);
      fs.mkdirSync(otherTask);
      // Neither a same-UID daemon in another Home nor one inspecting a different
      // Task in this Home owns the selected rollout.
      unrelated.push(spawn('codex', ['app-server', '--stdio'], { cwd, env: { ...process.env, CODEX_HOME: otherHome },
        stdio: ['pipe', 'ignore', 'ignore'] }));
      unrelated.push(spawn('codex', ['app-server', '--stdio'], { cwd: otherTask, stdio: ['pipe', 'ignore', 'ignore'] }));
      await delay(150);
      assert.ok(unrelated.every(child => child.exitCode === null && child.pid));
    }
    const resume = reserve(locator);
    await launch(resume);
    current.write('\x1b[200~weacon-desktop-native-resumed\x1b[201~');
    await delay(150);
    current.write('\r');
    await wait(provider + ' resumed model response', () => output.includes('DESKTOP_MODEL_ACK_RESUME'));
    await wait(provider + ' resumed native history', () => {
      const history = fs.readFileSync(locator.nativeFile, 'utf8');
      return history.includes('weacon-desktop-native-resumed') && history.includes('DESKTOP_MODEL_ACK_RESUME');
    });
    assert.equal(allLocalLocators().filter(value => value.provider === provider).length, 1);
    assert.ok(modelRequests.slice(callsBefore).some(call => !call.resumed));
    assert.ok(modelRequests.slice(callsBefore).some(call => call.resumed));
    const exited = new Promise(resolve => current.onExit(resolve));
    current.kill('SIGTERM');
    await exited;
    current = undefined;
    results.push({ provider, nativePty: true, sameTask: true, sameSessionAfterResume: true, duplicateAndOccupancyRejected: true });
  }
  console.log(JSON.stringify(results, null, 2));
} finally {
  current?.kill();
  for (const child of unrelated) child.kill();
  globalThis.fetch = originalFetch;
  for (const server of servers) { server.closeAllConnections(); server.close(); }
  await delay(100);
  fs.rmSync(root, { recursive: true, force: true });
}
