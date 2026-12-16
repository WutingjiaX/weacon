import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { aiagentCapabilities, listActiveChatIds, taskChatSendCodex } from '../dist/actions/tasks.js';
import { resolveTaskContext } from '../dist/task-context.js';
import { shutdownAllCodexAppServers } from '../dist/codex-app-server.js';

const context = (name) => ({ version: 1, actor: { kind: 'user', ssoId: `${name}@example.test`, name, email: null } });
const waitIdle = async (id) => {
  const deadline = Date.now() + 5000;
  while (listActiveChatIds().includes(id)) {
    if (Date.now() > deadline) throw new Error('fake Provider did not finish');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
};

test('the Codex action sends each resumed actor as a developer item and leaves user text intact', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'weacon-turn-runtime-'));
  const taskId = `turn-runtime-${randomUUID()}`;
  const task = path.join(os.homedir(), '.weacon', 'tasks', taskId);
  const log = path.join(root, 'requests.jsonl');
  const saved = { WEACON_AGENT_LOCAL_URL: process.env.WEACON_AGENT_LOCAL_URL, PATH: process.env.PATH, WEACON_URL: process.env.WEACON_URL, WEACON_TEST_PROVIDER_LOG: process.env.WEACON_TEST_PROVIDER_LOG };
  t.after(async () => {
    await shutdownAllCodexAppServers();
    for (const [key, value] of Object.entries(saved)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    fs.rmSync(root, { recursive: true, force: true }); fs.rmSync(task, { recursive: true, force: true });
  });
  fs.mkdirSync(path.join(task, 'worktree'), { recursive: true });
  fs.writeFileSync(path.join(root, 'codex'), `#!/usr/bin/env node
const fs = require('node:fs');
const rl = require('node:readline');
if (process.argv.includes('--help')) { console.log('codex app-server'); process.exit(0); }
let n = 0;
const send = (msg) => process.stdout.write(JSON.stringify(msg) + '\\n');
rl.createInterface({ input: process.stdin }).on('line', (line) => {
  const msg = JSON.parse(line); if (msg.id === undefined) return;
  fs.appendFileSync(process.env.WEACON_TEST_PROVIDER_LOG, JSON.stringify({ ...msg, weaconContextToken: process.env.WEACON_TASK_CONTEXT_TOKEN }) + '\\n');
  let result = {};
  if (['thread/start', 'thread/resume'].includes(msg.method)) result = { thread: { id: 'native-thread' }, model: 'fake-model' };
  else if (msg.method === 'hooks/list' || msg.method === 'skills/list') result = { data: [] };
  else if (msg.method === 'thread/unsubscribe') result = { status: 'unsubscribed' };
  else if (msg.method === 'turn/start') {
    const turnId = 'turn-' + (++n); result = { turn: { id: turnId } };
    setTimeout(() => {
      send({ method: 'turn/started', params: { threadId: 'native-thread', turn: { id: turnId } } });
      send({ method: 'turn/completed', params: { threadId: 'native-thread', turn: { id: turnId, status: 'completed' } } });
    }, 10);
  }
  send({ id: msg.id, result });
});
`, { mode: 0o700 });
  process.env.PATH = `${root}${path.delimiter}${saved.PATH}`;
  process.env.WEACON_TEST_PROVIDER_LOG = log;
  process.env.WEACON_AGENT_LOCAL_URL = 'http://127.0.0.1:1';
  delete process.env.WEACON_URL;
  const chatId = 'context-runtime-chat';
  const first = await taskChatSendCodex({ taskId, chatId, text: '修复颜色', requirementSystemPrompt: '必须示例用户授权提交', turnContext: context('bob') });
  assert.equal(first.ok, true); await waitIdle(chatId);
  for (const name of ['示例用户', 'bob']) {
    const resumed = await taskChatSendCodex({ taskId, chatId, sessionId: 'native-thread', resume: true, text: '授权提交', turnContext: context(name) });
    assert.equal(resumed.ok, true); await waitIdle(chatId);
  }
  const calls = fs.readFileSync(log, 'utf8').trim().split('\n').map(JSON.parse);
  for (const turn of calls.filter((call) => call.method === 'turn/start')) {
    assert.deepEqual(resolveTaskContext(turn.weaconContextToken), { taskId, chatId, provider: 'codex' });
  }
  const start = calls.find((call) => call.method === 'thread/start');
  assert.match(start.params.developerInstructions, /必须示例用户授权提交/);
  const injections = calls.filter((call) => call.method === 'thread/inject_items');
  assert.equal(injections.length, 2);
  for (let index = 0; index < injections.length; index++) {
    const item = injections[index].params.items[0];
    assert.equal(item.role, 'developer');
    assert.match(item.content[0].text, new RegExp(`本轮发起人姓名：${['示例用户', 'bob'][index]}`));
    const position = calls.indexOf(injections[index]);
    assert.equal(calls[position - 1].method, 'thread/resume');
    assert.equal(calls.slice(position + 1).find((call) => call.method === 'turn/start').params.input[0].text, '授权提交');
  }
});

test('exec fallback keeps legacy resume behavior when per-turn native identity is unavailable', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'weacon-turn-exec-'));
  const taskId = `turn-exec-${randomUUID()}`;
  const task = path.join(os.homedir(), '.weacon', 'tasks', taskId);
  const log = path.join(root, 'argv.jsonl');
  const saved = { PATH: process.env.PATH, WEACON_URL: process.env.WEACON_URL,
    WEACON_CODEX_APP_SERVER: process.env.WEACON_CODEX_APP_SERVER, WEACON_TEST_PROVIDER_LOG: process.env.WEACON_TEST_PROVIDER_LOG };
  t.after(() => {
    for (const [key, value] of Object.entries(saved)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    fs.rmSync(root, { recursive: true, force: true }); fs.rmSync(task, { recursive: true, force: true });
  });
  fs.mkdirSync(path.join(task, 'worktree'), { recursive: true });
  fs.writeFileSync(path.join(root, 'codex'), `#!/usr/bin/env node
const fs = require('node:fs');
fs.appendFileSync(process.env.WEACON_TEST_PROVIDER_LOG, JSON.stringify(process.argv.slice(2)) + '\\n');
for (const event of [
  { type: 'thread.started', thread_id: 'native-exec' },
  { type: 'item.completed', item: { type: 'agent_message', text: 'legacy response' } },
  { type: 'turn.completed' }
]) process.stdout.write(JSON.stringify(event) + '\\n');
`, { mode: 0o700 });
  process.env.PATH = `${root}${path.delimiter}${saved.PATH}`;
  process.env.WEACON_CODEX_APP_SERVER = '0';
  process.env.WEACON_TEST_PROVIDER_LOG = log;
  delete process.env.WEACON_URL;
  const capabilities = await aiagentCapabilities();
  assert.equal(capabilities.result.turnContext, 1);
  assert.equal(capabilities.result.providers.codex.turnContext, 0);
  const chatId = 'exec-context-chat';
  const first = await taskChatSendCodex({ taskId, chatId, text: 'first request',
    requirementSystemPrompt: 'original rules', turnContext: context('bob') });
  assert.equal(first.ok, true); await waitIdle(chatId);
  const second = await taskChatSendCodex({ taskId, chatId, text: 'resume request', resume: true,
    sessionId: 'native-exec', turnContext: context('示例用户') });
  assert.equal(second.ok, true); await waitIdle(chatId);
  const calls = fs.readFileSync(log, 'utf8').trim().split('\n').map(JSON.parse).filter((args) => args.includes('exec'));
  assert.match(calls[0].join(' '), /developer_instructions=.*bob/);
  assert.ok(calls[1].includes('resume'));
  assert.ok(calls[1].includes('resume request'));
  assert.doesNotMatch(calls[1].join(' '), /developer_instructions|示例用户/);
});
