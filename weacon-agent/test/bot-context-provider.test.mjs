import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { taskChatSendCodex, listActiveChatIds } from '../dist/actions/tasks.js';
import { taskChatSendTraex, listActiveTraexChatIds } from '../dist/actions/traex-chat.js';
import { taskChatTitleGenerate } from '../dist/actions/chat-title.js';
import { shutdownAllCodexAppServers } from '../dist/codex-app-server.js';
import { shutdownAllTraexAppServers } from '../dist/traex-app-server.js';
import { resolveTaskContext, clearTaskContexts } from '../dist/task-context.js';
import { forgetBotContext } from '../dist/bot-context-runtime.js';

for (const [provider, send, active, shutdown] of [
  ['codex', taskChatSendCodex, listActiveChatIds, shutdownAllCodexAppServers],
  ['traex', taskChatSendTraex, listActiveTraexChatIds, shutdownAllTraexAppServers],
]) test(`${provider} resumes the same native session with a new process and turn-bound token`, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'weacon-bot-provider-'));
  const saved = Object.fromEntries(['HOME', 'PATH', 'WEACON_URL', 'WEACON_AGENT_LOCAL_URL', 'WEACON_TEST_PROVIDER_LOG'].map((key) => [key, process.env[key]]));
  t.after(async () => {
    await shutdown(); clearTaskContexts(); forgetBotContext('bot-provider-task', 'bot-provider-chat');
    for (const [key, value] of Object.entries(saved)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    fs.rmSync(root, { recursive: true, force: true });
  });
  process.env.HOME = root;
  process.env.PATH = `${root}${path.delimiter}${saved.PATH}`;
  process.env.WEACON_AGENT_LOCAL_URL = 'http://127.0.0.1:1';
  delete process.env.WEACON_URL;
  const log = path.join(root, 'requests.jsonl');
  process.env.WEACON_TEST_PROVIDER_LOG = log;
  fs.mkdirSync(path.join(root, '.weacon/tasks/bot-provider-task/worktree'), { recursive: true });
  fs.writeFileSync(path.join(root, provider), `#!/usr/bin/env node
const fs = require('node:fs');
const argv = process.argv.slice(2);
if (argv.includes('--help') || argv.includes('-h')) { console.log('app-server'); process.exit(0); }
if (!argv.includes('app-server') || argv.includes('generate-ts')) process.exit(0);
const send = message => process.stdout.write(JSON.stringify(message) + '\\n');
require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
 const message = JSON.parse(line); if (message.id === undefined) return;
 fs.appendFileSync(process.env.WEACON_TEST_PROVIDER_LOG, JSON.stringify({ method: message.method, params: message.params, pid: process.pid, token: process.env.WEACON_TASK_CONTEXT_TOKEN }) + '\\n');
 let result = {};
 if (['thread/start','thread/resume'].includes(message.method)) result = { thread: { id: 'native-bot-session' }, model: 'fake-model' };
 if (['hooks/list','skills/list'].includes(message.method)) result = { data: [] };
 if (message.method === 'model/list') result = { data: [{ model: 'fake-model', modelProviderId: 'fixture' }] };
 if (message.method === 'thread/unsubscribe') result = { status: 'unsubscribed' };
 if (message.method === 'turn/start') {
  const turn = { id: 'native-turn-' + process.pid };
  result = { turn };
  setTimeout(() => {
   send({ method: 'turn/started', params: { threadId: 'native-bot-session', turn } });
   send({ method: 'item/completed', params: { threadId: 'native-bot-session', item: { type: 'agentMessage', text: 'Fixture answer' } } });
   send({ method: 'turn/completed', params: { threadId: 'native-bot-session', turn: { ...turn, status: 'completed' } } });
  }, 10);
 }
 send({ id: message.id, result });
});
`, { mode: 0o700 });
  for (const [index, turnId] of ['turn-member', 'turn-owner'].entries()) {
    const response = await send({ taskId: 'bot-provider-task', chatId: 'bot-provider-chat', text: 'recall context',
      settings: { model: 'fake-model' }, ...(index ? { sessionId: 'native-bot-session', resume: true } : {}),
      botContext: { version: 1, botId: '7', appId: 'cli_review', turnId },
    }, turnId);
    assert.equal(response.ok, true, response.error);
    const deadline = Date.now() + 5000;
    while (active().includes('bot-provider-chat')) {
      assert.ok(Date.now() < deadline, 'fake Provider did not finish');
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }
  const calls = fs.readFileSync(log, 'utf8').trim().split('\n').map(JSON.parse);
  const turns = calls.filter((call) => call.method === 'turn/start');
  assert.equal(turns.length, 2);
  assert.notEqual(turns[0].pid, turns[1].pid);
  if (provider === 'traex') assert.deepEqual(turns.map(call => call.params.modelProvider), ['fixture', 'fixture']);
  assert.notEqual(turns[0].token, turns[1].token);
  assert.equal(resolveTaskContext(turns[0].token).botContextTurnId, 'turn-member');
  assert.equal(resolveTaskContext(turns[1].token).botContextTurnId, 'turn-owner');
  assert.equal(calls.find((call) => call.method === 'thread/resume').params.threadId, 'native-bot-session');
  if (provider === 'traex') {
    const title = await taskChatTitleGenerate({ taskId: 'bot-provider-task', chatId: 'bot-provider-chat',
      provider, model: 'fake-model', modelProviderId: 'fixture', text: 'name this request' });
    assert.equal(title.ok, true, title.error);
    assert.equal(title.result.title, 'Fixture answer');
    const titleCalls = fs.readFileSync(log, 'utf8').trim().split('\n').map(JSON.parse).slice(calls.length);
    assert.equal(titleCalls.find(call => call.method === 'thread/start').params.ephemeral, true);
    assert.deepEqual(titleCalls.filter(call => ['thread/start', 'turn/start'].includes(call.method))
      .map(call => call.params.modelProvider), ['fixture', 'fixture']);
  }
});
