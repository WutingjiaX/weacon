import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import test from 'node:test';
import ts from 'typescript';
import * as mentions from '../app/lib/chatMentions.mjs';
import * as devboxPrompt from '../app/lib/chatDevboxTarget.mjs';
import * as completion from '../app/lib/composerCompletion.mjs';

const identity = { ssoId: 'owner', username: '', email: '' };
const noOp = async () => {};
const selected = { kind: 'devbox', devboxId: 'target', taskId: 'payment', label: 'caller-supplied label', token: '@devbox:target:task:payment' };
const second = { ...selected, taskId: 'billing', token: '@devbox:target:task:billing' };

function load(file, modules = {}) {
  const source = fs.readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
  const code = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  const exports = {};
  new Function('exports', 'require', code)(exports, name => {
    if (name.endsWith('/chatMentions.mjs')) return mentions;
    if (name.endsWith('/chatDevboxTarget.mjs')) return devboxPrompt;
    if (name === 'node:crypto') return crypto;
    return modules[name] ?? {};
  });
  return exports;
}

function fixture() {
  const chat = { chat_id: crypto.randomUUID(), task_id: 'source-task', owner_sso_id: 'owner', provider: 'claude-code', chat_kind: 'task-chat', viewer_access: 'owner', session_id: 'session', title: 'Existing' };
  const source = { agent_id: 'source', owner_sso_id: 'owner', name: '当前机器', status: 'online' };
  const devbox = { agent_id: 'target', owner_sso_id: 'shared-owner', name: '预发机', status: 'offline', ip: '192.0.2.1' };
  const sourceTask = { task_id: 'source-task', agent_id: 'source', workspace_kind: 'task', worktree_status: 'ready', name: '当前任务' };
  const task = { task_id: 'payment', agent_id: 'target', workspace_kind: 'task', worktree_status: 'ready', name: '支付任务' };
  const tasks = [sourceTask, task, { ...task, task_id: 'archived', archived_at: '2012-01-01' }, { ...task, task_id: 'feature', workspace_kind: 'feature' }];
  let accessible = true;
  let taskLists = 0;
  const registry = {
    getChatForOperator: async () => chat, getChatById: async () => chat, getTaskForChatOwner: async () => sourceTask,
    getTaskForViewer: async (_actor, id) => tasks.find(item => item.task_id === id),
    listTasks: async (_actor, ids) => { taskLists++; return tasks.filter(item => ids.includes(item.agent_id)); },
    touchChatUserMessage: noOp, markResourcesUsed: noOp, updateChatSettings: noOp,
  };
  class DevboxAccessError extends Error { status = 403; }
  const access = {
    DevboxAccessError,
    listAccessibleAgents: async () => accessible ? [source, devbox] : [source],
    requireDevboxUse: async id => {
      if (id === source.agent_id) return source;
      if (id === devbox.agent_id && accessible) return devbox;
      throw new DevboxAccessError('目标 DevBox 无权使用');
    },
  };
  const creation = load('module/tasks/create-task-chat.ts');
  const targets = load('module/tasks/chat-creation-targets.ts', { '../agents/access': access, './registry': registry, './create-task-chat': creation });
  const dispatches = [], queued = [];
  const agents = {
    getAgent: async () => source,
    dispatchAction: async (agentId, action, options) => { dispatches.push({ agentId, action, options }); return { ok: true, actionId: options.actionId }; },
  };
  const service = load('module/tasks/devbox-target-mentions.ts', {
    '../agents/access': access, '../agents/registry': agents, './registry': registry, './chat-creation-targets': targets, './create-task-chat': creation,
  });
  const injection = { captureSubagentInjectionPause: () => null, dispatchUserTurn: (_id, fn) => fn() };
  const settings = { chatSettings: () => ({}) };
  const providers = { isAppServerProvider: () => false, providerAction: () => 'task-chat-send' };
  const resources = { resolveReadyResources: async () => [], markResourcesUsed: noOp };
  const modules = {
    'next/server': { NextResponse: { json: (body, init) => Response.json(body, init) } },
    'next/headers': { cookies: () => ({ get: () => ({ value: 'session' }) }) },
    '@/module/auth': { parseSession: () => identity },
    '@/module/tasks/chat-request-identity': load('module/tasks/chat-request-identity.ts'),
    '@/module/tasks/registry': registry, '@/module/agents/registry': agents, '@/module/agents/access': access,
    '@/module/tasks/devbox-target-mentions': service, '@/module/tasks/create-task-chat': creation,
    '@/module/tasks/chat-steering': load('module/tasks/chat-steering.ts'),
    '@/module/tasks/subagent-injection-control': injection, '@/module/tasks/app-server': settings, '@/module/tasks/providers': providers,
    '@/module/tasks/chat-session-transfer': { inspectNativeChatSession: async () => ({ supported: false }) },
    '@/module/tasks/linked-chat-sessions': { prepareLinkedChatMentions: async input => input.targetChatIds.map(chatId => ({ kind: 'chat', chatId })) },
    '@/module/tasks/user-session-references': { resolveUserSessionReferences: async input => input.mentions.filter(item => item.kind === 'user'), holdUserSessionReferences: noOp },
    '@/module/tasks/subagent-policy': { prepareSubagentTurn: async () => false },
    '@/module/tasks/resources': resources, '@/module/tasks/chat-message-attributions': { recordMessageAttribution: noOp },
    '@/module/analytics/events': { analyticsEventId: () => 'event', recordAnalyticsBestEffort: noOp, markAnalyticsEventSucceededBestEffort: noOp },
    '@/module/tasks/chat-message-queue': { enqueueChatMessage: async item => queued.push(item), drainChatMessageQueue: noOp },
  };
  const params = { chatId: chat.chat_id };
  const directory = load('app/api/tasks/chat/[chatId]/mentions/route.ts', modules);
  const send = load('app/api/tasks/chat/send/route.ts', modules);
  const queue = load('app/api/tasks/chat/[chatId]/queue/route.ts', modules);
  const post = (route, body) => route.POST(new Request('http://weacon.local', {
    method: 'POST', body: JSON.stringify({ chatId: chat.chat_id, text: selected.token, mentions: [selected], ...body }),
  }), { params });

  async function drain() {
    const accepted = queued[0];
    const row = { id: 1, status: 'queued', chat_id: chat.chat_id, action_id: crypto.randomUUID(), message_id: accepted.messageId, payload_json: accepted.payload };
    const save = async (sql, args = []) => {
      if (sql.includes("SET status = 'dispatching'")) row.status = 'dispatching';
      if (sql.includes("SET status = 'running'")) row.status = 'running';
      if (sql.includes('SET status = ?')) { row.status = args[0]; row.last_error = args[1]; }
      if (sql.includes("JSON_SET(payload_json, '$.inputNotDelivered', true)")) row.payload_json.inputNotDelivered = true;
      return { affectedRows: 1 };
    };
    const tx = { execute: save, queryOne: async sql => sql.includes("status = 'queued'") ? row : null };
    const drainer = load('module/tasks/chat-message-queue.ts', {
      '../rds': { withWeaconTransaction: fn => fn(tx), executeWeacon: save }, '../rds/schema': { ensureChatMessageQueueSchema: noOp },
      './registry': registry, '../agents/registry': agents, './providers': providers, './resources': resources, './app-server': settings,
      './subagent-injection-control': injection, './subagent-policy': { prepareSubagentTurn: async () => false }, './turn-context': { queuedTurnContext: noOp },
      './devbox-target-mentions': service, '../auth/users': { getUserBySsoId: async () => ({ sso_id: 'owner' }) },
    });
    await drainer.drainChatMessageQueue(chat.chat_id);
    return row;
  }
  return { chat, source, devbox, task, tasks, dispatches, queued, drain, revoke: () => { accessible = false; }, taskListCount: () => taskLists,
    send: body => post(send, body), queue: body => post(queue, body), directory: params => directory.GET(new Request(`http://weacon.local?scope=devbox-targets&${new URLSearchParams(params)}`), { params: { chatId: chat.chat_id } }) };
}

const { insertDevboxTarget, restoreDevboxTargetDraft } = load('app/lib/composerDevboxTarget.ts', {
  './composerCompletion.mjs': completion,
});

test('selecting another Task only replaces the active query, including before an existing tag', () => {
  const linked = { kind: 'chat', chatId: 'linked', token: '@chat:linked' };
  for (const [prefix, suffix] of [
    [`${selected.token} `, ''],
    [`${selected.token} 和 `, '有什么区别？'],
    ['比较 ', `与 ${selected.token} 的区别`],
  ]) {
    const input = prefix + '@账单' + suffix;
    const trigger = completion.composerTrigger(input, prefix.length + '@账单'.length);
    const result = insertDevboxTarget(input, trigger, second, [selected, linked]);
    assert.equal(result.text, `${prefix}${second.token} ${suffix}`);
    assert.equal(result.caret, prefix.length + second.token.length + 1);
    assert.deepEqual(result.mentions, [selected, linked, second]);
    assert.equal(mentions.richChatMentionRanges(result.text, result.mentions).length, 2);
    assert.equal(mentions.isDevboxCreateDraft(result.text, result.mentions), false);
  }
  const repeat = selected.token + ' @';
  const result = insertDevboxTarget(repeat, completion.composerTrigger(repeat, repeat.length), selected, [selected]);
  assert.deepEqual(mentions.pruneChatMentions(result.text, result.mentions), [selected]);
});

test('only a bound owner can browse DevBox targets, with lazy ready Tasks and stable pagination', async () => {
  const f = fixture();
  const root = await (await f.directory()).json();
  assert.deepEqual(root.items, [{ devboxId: 'source', name: '当前机器', status: 'online' }, { devboxId: 'target', name: '预发机', status: 'offline' }]);
  assert.equal(f.taskListCount(), 0);
  assert.deepEqual((await (await f.directory({ devboxId: 'target' })).json()).items, [{ taskId: 'payment', name: '支付任务' }]);
  assert.deepEqual((await (await f.directory({ q: '支付' })).json()).items, [{ ...root.items[1], tasks: [{ taskId: 'payment', name: '支付任务' }] }]);
  for (let number = 0; number < 55; number++) f.tasks.push({ ...f.task, task_id: `task-${String(number).padStart(2, '0')}` });
  const page = await (await f.directory({ devboxId: 'target' })).json();
  const remainder = await (await f.directory({ devboxId: 'target', after: page.nextCursor })).json();
  assert.equal(page.items.length, 50);
  assert.equal(remainder.items.length, 6);
  assert.equal(new Set([...page.items, ...remainder.items].map(item => item.taskId)).size, 56);
  f.revoke();
  assert.equal((await f.directory({ devboxId: 'target' })).status, 404);
  f.source.owner_sso_id = 'different-owner';
  assert.equal((await f.directory()).status, 403);
});

test('direct send projects an authorized target into the existing action and rejects invalid or delegated targets', async () => {
  const f = fixture();
  const id = crypto.randomUUID();
  assert.equal((await f.send({ requestId: id })).status, 200);
  const { agentId, action, options } = f.dispatches[0];
  assert.equal(agentId, 'source');
  assert.equal(options.chatCreationActorSsoId, 'owner');
  assert.deepEqual(action.payload.mentions, []);
  assert.equal(devboxPrompt.parseLeadingDevboxTargetPrompt(action.payload.text)?.mode, 'create');
  assert.equal(devboxPrompt.parseLeadingDevboxTargetPrompt(action.payload.text)?.mention.label, '预发机 / 支付任务');
  assert.equal((await f.send({ steer: true })).status, 409);
  assert.equal((await f.send({ mentions: [{ ...selected, taskId: 'mismatch' }] })).status, 400);
  const agent = { kind: 'agent', agentScope: 'personal', agentConfigId: 1, token: '@agent:personal:1' };
  assert.equal((await f.send({ mentions: [selected, agent], text: `${selected.token} ${agent.token}` })).status, 409);
  f.task.agent_id = 'other-target';
  assert.equal((await f.send()).status, 409);
  assert.equal(f.dispatches.length, 1);
});

test('queue keeps the original draft and snapshot, then reauthorizes at dispatch using the same creation request', async () => {
  const f = fixture();
  const id = crypto.randomUUID();
  const text = `列一下 ${selected.token} 的资料`;
  assert.equal((await f.send({ text, requestId: id })).status, 200);
  assert.equal((await f.queue({ text, id })).status, 202);
  assert.equal(f.queued[0].payload.text, text);
  assert.equal(f.queued[0].payload.mentions[0].label, '预发机 / 支付任务');
  f.task.name = 'renamed after submit';
  assert.equal((await f.drain()).status, 'running');
  assert.equal(f.dispatches[0].action.payload.text, f.dispatches[1].action.payload.text);
  assert.equal(devboxPrompt.parseLeadingDevboxTargetPrompt(f.dispatches[1].action.payload.text)?.mode, 'reference');
  f.revoke();
  const rejected = await f.drain();
  assert.equal(rejected.status, 'failed');
  assert.equal(rejected.payload_json.inputNotDelivered, true);
  assert.equal(rejected.payload_json.text, text);
  assert.equal(f.dispatches.length, 2);
});

test('DevBox targets preserve Chat and User reference transport and remain a reference after their tokens are stripped', async () => {
  const f = fixture();
  const linkedChat = { kind: 'chat', chatId: 'existing-chat', token: '@chat:existing-chat' };
  const linkedUser = { kind: 'user', userId: 'reviewer', token: '@user:reviewer' };
  assert.equal((await f.send({ text: `${linkedChat.token} ${selected.token} ${linkedUser.token}`, mentions: [linkedChat, selected, linkedUser] })).status, 200);
  const { text, mentions: delivered } = f.dispatches[0].action.payload;
  assert.deepEqual(delivered, [{ kind: 'chat', chatId: 'existing-chat' }, linkedUser]);
  const nativeText = text.replaceAll(linkedChat.token, '').replaceAll(linkedUser.token, '').trim();
  const projected = devboxPrompt.parseLeadingDevboxTargetPrompt(nativeText);
  assert.equal(projected?.mode, 'reference');
  assert.equal(projected.mention.taskId, 'payment');
});

test('two Tasks retain their positions, labels and distinct receipts through send, queue and history recall', async () => {
  const f = fixture();
  const billing = { ...f.task, task_id: 'billing', name: '账单核对' };
  f.tasks.push(billing);
  const id = crypto.randomUUID();
  const text = `比较 ${second.token} 与 ${selected.token} 的实现`;
  const draft = { text, mentions: [selected, second] };
  assert.equal((await f.send({ ...draft, requestId: id })).status, 200);
  assert.equal((await f.queue({ ...draft, id })).status, 202);
  const queued = f.queued[0].payload;
  assert.equal(queued.text, text);
  assert.deepEqual(queued.mentions.map(item => item.label), ['预发机 / 支付任务', '预发机 / 账单核对']);
  billing.name = '改名后的任务';
  assert.equal((await f.drain()).status, 'running');
  const sent = f.dispatches[0].action.payload;
  assert.deepEqual(sent.mentions, []);
  assert.equal(f.dispatches[1].action.payload.text, sent.text);
  const header = JSON.parse(sent.text.split('\n')[1]);
  assert.deepEqual(header.targets.map(item => item.taskId), ['billing', 'payment']);
  assert.equal(new Set(header.targets.map(item => item.createRequestId)).size, 2);
  const recalled = restoreDevboxTargetDraft(sent.text);
  assert.equal(recalled.text, text);
  assert.equal(mentions.chatMentionDisplayText(recalled.text, recalled.mentions), '比较 @预发机 / 账单核对 与 @预发机 / 支付任务 的实现');
  billing.archived_at = '2026-01-01';
  const rejected = await f.drain();
  assert.equal(rejected.status, 'failed');
  assert.equal(rejected.payload_json.inputNotDelivered, true);
  assert.deepEqual(rejected.payload_json.mentions, queued.mentions);
  assert.equal((await f.send(draft)).status, 409);
  assert.equal((await f.queue(draft)).status, 409);
  assert.equal(f.dispatches.length, 2);
  assert.equal(f.queued.length, 1);
});

test('cross-DevBox drafts reject the entire message when any target loses access or is invalid', async () => {
  const f = fixture();
  const local = { kind: 'devbox', devboxId: 'source', taskId: 'source-task', token: '@devbox:source:task:source-task' };
  const draft = { text: local.token + ' ' + selected.token, mentions: [local, selected] };
  assert.equal((await f.queue(draft)).status, 202);
  assert.equal((await f.send({ ...draft, mentions: [local, local] })).status, 400);
  assert.equal((await f.send({ ...draft, text: local.token })).status, 400);
  assert.equal((await f.send({ ...draft, steer: true })).status, 409);
  f.revoke();
  assert.equal((await f.send(draft)).status, 403);
  assert.equal((await f.queue(draft)).status, 403);
  assert.equal((await f.drain()).status, 'failed');
  assert.equal(f.dispatches.length, 0);
  assert.equal(f.queued.length, 1);
});
