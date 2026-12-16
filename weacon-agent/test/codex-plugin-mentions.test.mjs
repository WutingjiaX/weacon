import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { buildCodexPlugin } from '../codex-plugin/build.mjs';

test('Codex searches only Chat and Agent targets and rechecks references with the CLI', { skip: process.platform === 'win32' }, (context) => {
  const output = mkdtempSync(path.join(os.tmpdir(), 'weacon-codex-test-'));
  context.after(() => rmSync(output, { recursive: true, force: true }));
  const plugin = path.join(buildCodexPlugin(output), 'plugins', 'weacon-cli');
  const skill = path.join(plugin, 'skills/weacon-cli');
  const entry = readFileSync(path.join(skill, 'SKILL.md'), 'utf8');
  assert.match(entry, /references\/weacon-chat\.md/);
  assert.match(entry, /references\/agent-config\.md/);
  assert.deepEqual(readdirSync(path.join(skill, 'references')).sort(), ['agent-config.md', 'weacon-chat.md']);
  const chatUri = 'weacon-cli://chat/box-1/task-1/chat-1';
  const agentUri = 'weacon-cli://agent/team/6/2';
  const chatUrl = 'https://weacon.example/weacon/tasks?task=task-1&chat=chat-1';
  writeFileSync(path.join(output, 'weacon-agent'), `#!/usr/bin/env node
const [command, operation, flag, input] = process.argv.slice(2);
if (command === 'chat' && operation === 'agent-task-dispatch') {
  const request = JSON.parse(require('node:fs').readFileSync(0, 'utf8'));
  console.log(JSON.stringify({ ok: true, requestId: request.requestId, receivedText: request.text, target: request.target, ...(request.command === 'list' ? { items: [{ requestId: 'known-request' }] } : {}) }));
  process.exit(0);
}
if (command !== 'chat' || operation !== 'directory' || flag !== '--selector') process.exit(1);
const { kind, search, devboxId, taskId, chatId, configId, teamId } = JSON.parse(input);
const chat = { chatId: 'chat-1', name: '修复对话', taskId: 'task-1', taskName: '支付任务', devboxId: 'box-1', devboxName: '研发机', provider: 'codex', chatUrl: '${chatUrl}' };
const personalAgent = { configId: 1, scope: 'personal', name: '修复顾问', teamName: '个人' };
const agent = { configId: 2, teamId: 6, scope: 'team', name: '修复评审员', teamName: '平台组' };
const secondAgent = { configId: 3, teamId: 8, scope: 'team', name: '外团队 Agent', teamName: '协作组', canDispatch: true };
let items = [];
if (kind === 'devboxes') items = [{ devboxId: 'box-1', name: '研发机' }];
if (kind === 'tasks' && devboxId === chat.devboxId) items = [{ taskId: 'task-1', name: chat.taskName }];
if (kind === 'chats' && (!search || search === '修复') && (!chatId || devboxId === chat.devboxId && taskId === chat.taskId && chatId === chat.chatId)) items = [chat];
if (kind === 'agents') items = [personalAgent, agent, secondAgent].filter((item) =>
  (!search || item.name.includes(search) || item.teamName.includes(search)) &&
  (!configId || teamId === item.teamId && configId === item.configId));
console.log(JSON.stringify({ ok: true, items, nextCursor: null }));
`, { mode: 0o700 });
  const search = (query) => ['tools/call', { name: 'search_targets', arguments: { query } }];
  const browse = (selector) => ['tools/call', { name: 'browse_targets', arguments: { selector } }];
  const resource = (uri) => ['resources/read', { uri }];
  const requests = [
    ['initialize', { protocolVersion: '2025-11-25' }],
    ['tools/list', {}],
    search(''),
    search('修复'),
    search('定时任务'),
    browse({ kind: 'devboxes' }),
    browse({ kind: 'tasks', devboxId: 'box-1' }),
    resource(chatUri),
    resource(agentUri),
    resource('weacon-cli://chat/box-1/task-1/chat-revoked'),
    resource('weacon-cli://capabilities/lark-bot-notify'),
    resource('ui://weacon-cli/picker.html'),
    ['tools/call', { name: 'dispatch_agent_task', arguments: { command: 'start', requestId: 'request-1', text: 'line one\nline two' } }],
    ['tools/call', { name: 'dispatch_mentioned_agent', arguments: { uri: 'weacon-cli://agent/team/8/3', requestId: 'request-2', text: '原文\n$FOO \u0060abc\u0060' } }],
    ['tools/call', { name: 'list_agent_task_dispatches', arguments: {} }],
    ['tools/call', { name: 'send_agent_dispatch_input', arguments: { command: 'append', requestId: 'request-2', partId: 'part-1', text: '补充原文' } }],
  ];
  const input = requests.map(([method, params], id) => JSON.stringify({ jsonrpc: '2.0', id, method, params })).join('\n');
  const server = spawnSync(process.execPath, [path.join(plugin, 'mentions.mjs')], {
    cwd: output, env: { ...process.env, PATH: [output, process.env.PATH].join(path.delimiter) }, input, encoding: 'utf8', timeout: 5000,
  });
  assert.equal(server.status, 0, server.stderr || server.error?.message);
  const replies = server.stdout.trim().split('\n').map((line) => JSON.parse(line)).sort((a, b) => a.id - b.id);
  const [init, tools, all, match, empty, devboxes, tasks, chat, agent, missing, removed, picker, dispatch, mentioned, history, appended] = replies;
  assert.equal(init.result.capabilities.extensions['openai/mentions'].searchTool, 'search_targets');
  assert.deepEqual(tools.result.tools.find(({ name }) => name === 'weacon_picker')._meta['openai/ui'].entrypoints, [{ type: 'thread' }]);
  const candidates = (reply) => reply.result.structuredContent.items.map(({ uri, name }) => ({ uri, name }));
  const personalCandidate = { uri: 'weacon-cli://agent/personal/1', name: '【个人 Agent】 修复顾问' };
  const teamCandidate = { uri: agentUri, name: '【团队 Agent】 平台组 / 修复评审员' };
  const otherTeamCandidate = { uri: 'weacon-cli://agent/team/8/3', name: '【团队 Agent】 协作组 / 外团队 Agent' };
  const chatCandidate = { uri: chatUri, name: '【Chat】 研发机 / 支付任务 / 修复对话' };
  assert.deepEqual(candidates(all), [personalCandidate, teamCandidate, otherTeamCandidate, chatCandidate]);
  assert.deepEqual(candidates(match), [personalCandidate, teamCandidate, chatCandidate]);
  assert.deepEqual(empty.result.structuredContent.items, []);
  assert.deepEqual(devboxes.result.structuredContent.items.map(({ devboxId }) => devboxId), ['box-1']);
  assert.deepEqual(tasks.result.structuredContent.items.map(({ taskId }) => taskId), ['task-1']);
  assert.ok(chat.result.contents[0].text.includes(chatUrl));
  assert.match(chat.result.contents[0].text, /weacon-cli Skill/);
  assert.match(agent.result.contents[0].text, /"scope":"team","agentId":2,"teamId":6/);
  assert.equal(missing.error.code, -32002);
  assert.equal(removed.error.code, -32002);
  assert.equal(picker.result.contents[0].mimeType, 'text/html;profile=mcp-app');
  const dispatchTool = tools.result.tools.find(({ name }) => name === 'dispatch_agent_task');
  assert.deepEqual(dispatchTool._meta.ui.visibility, ['app']);
  assert.equal(dispatchTool.annotations.readOnlyHint, false);
  assert.deepEqual(dispatch.result.structuredContent, { ok: true, requestId: 'request-1', receivedText: 'line one\nline two' });
  assert.deepEqual(mentioned.result.structuredContent, { ok: true, requestId: 'request-2', receivedText: '原文\n$FOO `abc`', target: { scope: 'team', teamId: 8, agentId: 3 } });
  assert.equal(mentioned.result.content[0].type, 'text');
  assert.deepEqual(history.result.structuredContent.items, [{ requestId: 'known-request' }]);
  assert.deepEqual(appended.result.structuredContent, { ok: true, requestId: 'request-2', receivedText: '补充原文' });
});
