import { botDispatcherTestModules } from './bot-dispatcher-test-modules.mjs';
import { legacyDigitalEmployeeModules } from './digital-employee-test-modules.mjs';
import * as chatMentions from '../app/lib/chatMentions.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import * as crypto from 'node:crypto';
import test from 'node:test';
import ts from 'typescript';
import { botCommandAllowsGroupCollaborators, executeBotCommand, parseBotCommand, parseBotMessageCommand, parseTasksCommand, renderCommandHelp } from '../module/user-bot-gateway/commands.ts';
import { commandNeedsGroupTarget } from '../module/user-bot-gateway/command-policy.ts';
import * as responseImageContent from '../module/lark/response-image-content.ts';
import * as attachmentPolicy from '../module/user-bot-gateway/attachment-policy.ts';

function load(file, modules = {}) {
  if (file === 'module/user-bot-gateway/dispatcher.ts') modules = botDispatcherTestModules(modules);
  modules = { ...legacyDigitalEmployeeModules, ...modules };
  const source = fs.readFileSync(new URL('../' + file, import.meta.url), 'utf8');
  const injectionControl = { captureSubagentInjectionPause: (_id, value) => value, dispatchUserTurn: (_id, dispatch) => dispatch() };
  modules['../tasks/subagent-injection-control'] ??= injectionControl;
  modules['./subagent-injection-control'] ??= injectionControl;
  modules['@/module/tasks/subagent-injection-control'] ??= injectionControl;
  const exports = {};
  const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX } }).outputText;
  new Function('exports', 'require', compiled)(exports, (name) => name.endsWith('/chatMentions.mjs') ? chatMentions : modules[name] ?? {});
  return exports;
}
const statuses = load('module/tasks/chat-status.ts');
const settings = { chatSettings: (value) => typeof value === 'string' ? JSON.parse(value) : value ?? {} };
const card = load('module/user-bot-gateway/group-tasks-card.ts', {
  './card-elements.ts': load('module/user-bot-gateway/card-elements.ts'),
  '../tasks/chat-status': statuses, './card-content': load('module/user-bot-gateway/card-content.ts', {
    '../lark/response-image-content.ts': responseImageContent,
  }),
});
const permissions = load('module/user-bot-gateway/group-task-permissions.ts');
const ownerRequester = { sender_kind: 'user', sender_open_id: 'ou_owner', sender_sso_id: 'bot-owner', sender_external_id: null };
const memberRequester = { ...ownerRequester, sender_open_id: 'ou_member', sender_sso_id: 'member' };
const appRequester = { sender_kind: 'app', sender_open_id: 'cli_source', sender_sso_id: null, sender_external_id: 'app:cli_source' };
const accessConfig = { id: 1, ownerSsoId: 'bot-owner', ownerOpenId: 'ou_owner', allowGroupMentionsFromOthers: true, allowCrossTeamGroupMentions: false };
const access = load('module/user-bot-gateway/group-tasks-access.ts');

test('/tasks is a group-only registered command with stable numeric IDs and unmodified prompt text', async () => {
  assert.equal(commandNeedsGroupTarget('tasks'), false);
  assert.equal(commandNeedsGroupTarget('archive'), true);
  assert.equal(botCommandAllowsGroupCollaborators('tasks'), true);
  assert.equal(botCommandAllowsGroupCollaborators('help'), true);
  assert.equal(botCommandAllowsGroupCollaborators('archive'), false);
  assert.equal(botCommandAllowsGroupCollaborators('connect-meego'), false);
  assert.equal(parseBotCommand('/tasks', 'p2p'), null);
  assert.deepEqual(parseTasksCommand(''), { kind: 'list', page: 1 });
  assert.deepEqual(parseTasksCommand('page 2'), { kind: 'list', page: 2 });
  assert.deepEqual(parseTasksCommand('#9007199254740993 继续任务！\n保留正文 #7'), { kind: 'resume', number: '9007199254740993', prompt: '继续任务！\n保留正文 #7' });
  assert.deepEqual(parseTasksCommand('#12'), { kind: 'resume', number: '12', prompt: '继续当前任务。' });
  for (const args of ['#0', '#-1', '#12x', '#1.5', '#9223372036854775808', 'page 0', 'page 1000001']) {
    assert.throws(() => parseTasksCommand(args), /用法/);
  }
  assert.equal(parseTasksCommand('#1 正文中的 #2').prompt, '正文中的 #2');
  assert.equal(parseBotMessageCommand('/tasks #12 检查图片', 'group', true).name, 'tasks');
  assert.equal(parseBotMessageCommand('/help', 'group', true), null, 'existing command attachment behavior stays intact');
  assert.match(renderCommandHelp('group'), /\/tasks \[#编号 你的指令\]/);
  assert.doesNotMatch(renderCommandHelp('p2p'), /\/tasks/);
  let received;
  await executeBotCommand(parseBotCommand('/tasks #12 继续任务！', 'group'), { helpText: '', tasks: async (value) => { received = value; return { message: '', platformUrl: '' }; } });
  assert.deepEqual(received, { kind: 'resume', number: '12', prompt: '继续任务！' });
});

function groupFixture(overrides = {}) {
  const state = { binding: { bot_id: 1, owner_sso_id: 'bot-owner', team_id: 3, requirement_id: 7 },
    requirement: { id: 7, team_id: 3, name: '需求', feishu_chat_id: 'oc_group' },
    chat: { chat_id: 'target', task_id: 'target-task', owner_sso_id: 'chat-owner', provider: 'traex', session_id: 'native', status: 'in_progress', chat_kind: 'task-chat' },
    task: { task_id: 'target-task', agent_id: 'target-agent', requirement_id: 7, status: 'ready', archived_at: null },
    allowed: true, botOwner: 'bot-owner', allowOthers: true, allowCrossTeam: false, memberAllowed: true, actors: [], ...overrides };
  const modules = {
    '../auth/users': { getUserBySsoId: async () => ({ sso_id: 'bot-owner', email: 'owner@example.test', username: 'owner' }) },
    '../agents/access': { requireDevboxUse: async (id, actor) => { assert.equal(id, 'target-agent'); assert.equal(actor.ssoId, 'bot-owner'); if (!state.allowed) throw new Error('无权使用 DevBox'); } },
    '../rds': { queryWeaconRows: async (_sql, args) => { assert.equal(args[0], '12'); assert.equal(args[1], 7); return [{ chat_id: 'target' }]; },
      queryOneWeaconRow: async () => ({ owner_sso_id: state.botOwner, owner_open_id: 'ou_owner', allow_group_mentions_from_others: state.allowOthers, allow_cross_team_group_mentions: state.allowCrossTeam }) },
    '../rds/schema': { ensureChatStatusSchema: async () => {} },
    '../teams': { resolveRequirementForTask: async (id, actor) => { assert.equal(id, 7); state.actors.push(actor); if (actor === 'member' && !state.memberAllowed) throw new Error('无权访问需求'); return state.requirement; } },
    '../teams/http': { teamActorIds: (actor) => [actor.ssoId, actor.email] },
    '../tasks/chat-status': statuses,
    '../tasks/app-server': settings,
    '../tasks/turn-context': { botTurnContext: async () => ({ version: 1, actor: { kind: 'unknown' } }) },
    '../tasks/registry': { getChatForOperator: async () => state.chat, getTaskForChatOwner: async () => state.task },
    './group-worktrees': { getGroupWorktreeBinding: async () => state.binding },
    './group-tasks-card': card,
  };
  modules['./group-tasks-access'] = load('module/user-bot-gateway/group-tasks-access.ts', { '../teams': modules['../teams'] });
  return { state, modules, service: load('module/user-bot-gateway/group-tasks.ts', modules) };
}

test('real list SQL scopes every status to the requirement and preserves bigint numbers', async () => {
  const f = groupFixture();
  f.modules['../tasks/registry'].getChatForOperator = async () => { throw new Error('list must not perform per-Chat lookups'); };
  const sqlQuery = async (sql, args) => JSON.parse(execFileSync('python3', ['-c', `
import sqlite3,json,sys
p=json.load(sys.stdin);c=sqlite3.connect(':memory:');c.row_factory=sqlite3.Row
c.create_function('FIELD',-1,lambda value,*order: order.index(value)+1 if value in order else 0)
c.executescript('''CREATE TABLE weacon_tasks(task_id TEXT,requirement_id INT,name TEXT,agent_id TEXT,status TEXT,archived_at TEXT);
CREATE TABLE weacon_task_chats(id INTEGER,chat_id TEXT,task_id TEXT,title TEXT,status TEXT,owner_sso_id TEXT,session_id TEXT,chat_kind TEXT DEFAULT 'task-chat');
CREATE TABLE weacon_users(sso_id TEXT,name TEXT,email TEXT);CREATE TABLE weacon_agents(agent_id TEXT,owner_sso_id TEXT);
CREATE TABLE weacon_chat_collaborations(chat_id TEXT,source_owner_sso_id TEXT);
INSERT INTO weacon_tasks VALUES('a',7,'当前需求任务','target-agent','ready',NULL),('b',8,'别的需求','other-agent','ready',NULL);
INSERT INTO weacon_task_chats(id,chat_id,task_id,title,status,owner_sso_id,session_id) VALUES(12,'marked','a','进行中的对话','in_progress','chat-owner','native'),
(13,'legacy','a','历史对话',NULL,'chat-owner','native'),(14,'other','b','不应泄漏','done','other','native'),
(9007199254740993,'big','a','大编号','blocked','chat-owner','native');''')
print(json.dumps([dict(r) for r in c.execute(p['sql'],p['args'])]))
`], { input: JSON.stringify({ sql, args }), encoding: 'utf8' }));
  f.modules['../rds'].withWeaconTransaction = async (fn) => fn({ query: sqlQuery });
  const service = load('module/user-bot-gateway/group-tasks.ts', f.modules);
  const result = await service.listGroupTasks(accessConfig, 'oc_group', 1, ownerRequester);
  assert.equal(result.total, 2);
  assert.deepEqual(result.rows.map((row) => row.number), ['12', '9007199254740993']);
  assert.deepEqual(result.counts, { in_progress: 1, blocked: 1 });
  await assert.rejects(service.listGroupTasks(accessConfig, 'oc_group', 2, ownerRequester), /页码超出/);
});

test('task card uses a table, preserves status grouping, and always ends with resume help and the fixed board URL', () => {
  const content = { requirementId: 7, requirementName: '需求', generatedAt: '2026-10-16', page: 1, total: 21,
    counts: { in_progress: 20, blocked: 1 }, rows: [{ number: '12', title: '测试', status: 'in_progress', ownerName: '开发者', taskName: 'Task', availability: '续聊时校验开发机权限' }] };
  const elements = card.buildGroupTasksCard(content).body.elements;
  assert.equal(elements.find((element) => element.tag === 'table').page_size, 10);
  assert.equal(card.buildGroupTasksCard(content).config.width_mode, 'fill');
  assert.equal(elements.find((element) => element.tag === 'table').rows[0].number, '#12');
  assert.equal(elements.find((element) => element.tag === 'table').rows[0].status, '进行中');
  assert.match(elements.at(-4).content, /\/tasks page 2/);
  assert.match(elements.at(-3).content, /@UserBot \/tasks #编号 你的指令/);
  const link = elements.at(-1).columns[0].elements[0];
  assert.equal(elements.at(-2).tag, 'hr');
  assert.equal(link.type, 'primary_text');
  assert.equal(link.text.content, '查看需求工作看板');
  assert.equal(link.behaviors[0].default_url, 'http://127.0.0.1:4600/weacon/requirements?requirement=7&view=work');
  const empty = card.buildGroupTasksCard({ ...content, total: 0, rows: [] }).body.elements;
  assert(empty.some((element) => element.content?.includes('暂无有状态')));
  assert.deepEqual(empty.at(-1), elements.at(-1));
});

test('number resolution and deferred authorization reject unavailable, moved and unauthorized targets', async () => {
  const f = groupFixture();
  const config = accessConfig;
  const target = await f.service.resolveGroupTaskResume(config, 'oc_group', '12', ownerRequester);
  assert.equal(target.chat.provider, 'traex');
  assert.equal(target.task.agent_id, 'target-agent');
  await assert.rejects(f.service.resolveGroupTaskResume(config, 'oc_group', '12', ownerRequester, 'other'), /目标已发生变化/);
  f.state.task.requirement_id = 8;
  await assert.rejects(f.service.resolveGroupTaskResume(config, 'oc_group', '12', ownerRequester), /移出当前需求/);
  f.state.task.requirement_id = 7;
  f.state.allowed = false;
  await assert.rejects(f.service.resolveGroupTaskResume(config, 'oc_group', '12', ownerRequester), /无权使用/);
  f.state.allowed = true;
  f.state.chat.session_id = null;
  await assert.rejects(f.service.resolveGroupTaskResume(config, 'oc_group', '12', ownerRequester), /尚未产生 session/);
  f.state.chat.session_id = 'native';
  f.state.task.archived_at = '2026-10-16';
  await assert.rejects(f.service.validateGroupTaskResume(f.state.chat, f.state.task, target.guard), /已归档/);
  f.state.task.archived_at = null;
  f.state.requirement.feishu_chat_id = 'another-group';
  await assert.rejects(f.service.validateGroupTaskResume(f.state.chat, f.state.task, target.guard), /群需求绑定已失效/);
  f.state.requirement.feishu_chat_id = 'oc_group';
  f.state.binding.requirement_id = 8;
  await assert.rejects(f.service.validateGroupTaskResume(f.state.chat, f.state.task, target.guard));
});

test('queued task permissions inherit restrictions and do not turn a later grant into authorization', () => {
  for (const provider of ['codex', 'traex', 'pi']) {
    assert.equal(permissions.groupTaskTurnPermissions(provider, { subagentFullAccess: true }, false).fullAccess, false);
    assert.equal(permissions.groupTaskTurnPermissions(provider, { subagentFullAccess: false }, true).fullAccess, false);
    assert.equal(permissions.groupTaskTurnPermissions(provider, { subagentFullAccess: true, collaborationMode: 'plan' }, true).settings.collaborationMode, 'plan');
  }
  assert.equal(permissions.groupTaskTurnPermissions('claude-code', {}, false).settings.claudePermissionMode, 'manual');
  assert.equal(permissions.groupTaskTurnPermissions('claude-code', { claudePermissionMode: 'fullAccess' }, false).settings.claudePermissionMode, 'manual');
  assert.equal(permissions.groupTaskTurnPermissions('claude-code', { claudePermissionMode: 'acceptEdits' }, false).settings.claudePermissionMode, 'acceptEdits');
  assert.equal(permissions.groupTaskTurnPermissions('claude-code', { claudePermissionMode: 'fullAccess', collaborationMode: 'plan' }, true).settings.claudePermissionMode, 'plan');
});

test('tasks list and numbered resume inherit every combination of the group mention gates', async () => {
  for (const allowOthers of [false, true]) for (const allowCrossTeam of [false, true]) {
    for (const requester of [ownerRequester, memberRequester, appRequester, { ...memberRequester, sender_sso_id: null }]) {
      for (const memberAllowed of [false, true]) {
        const f = groupFixture({ allowOthers, allowCrossTeam, memberAllowed });
        const config = { ...accessConfig, allowGroupMentionsFromOthers: allowOthers, allowCrossTeamGroupMentions: allowCrossTeam };
        f.modules['../rds'].withWeaconTransaction = async (fn) => fn({ query: async () => [] });
        const service = load('module/user-bot-gateway/group-tasks.ts', f.modules);
        const allowed = requester === ownerRequester || (allowOthers && (requester === appRequester
          ? allowCrossTeam : Boolean(requester.sender_sso_id) && (allowCrossTeam || memberAllowed)));
        for (const operation of [
          () => service.listGroupTasks(config, 'oc_group', 1, requester),
          () => service.resolveGroupTaskResume(config, 'oc_group', '12', requester),
        ]) {
          if (allowed) await operation();
          else await assert.rejects(operation());
        }
        if (allowed && requester !== ownerRequester && !allowCrossTeam) assert(f.state.actors.includes('member'));
      }
    }
  }
});

test('queued resumes recheck live switches and team ACL, and accept old owner-only guards', async () => {
  const f = groupFixture();
  const { guard } = await f.service.resolveGroupTaskResume(accessConfig, 'oc_group', '12', memberRequester);
  assert.deepEqual(guard.requester, memberRequester);
  await f.service.validateGroupTaskResume(f.state.chat, f.state.task, guard);
  f.state.allowOthers = false;
  f.state.allowCrossTeam = true;
  await assert.rejects(f.service.validateGroupTaskResume(f.state.chat, f.state.task, guard), /未允许/);
  f.state.allowOthers = true;
  f.state.allowCrossTeam = false;
  f.state.memberAllowed = false;
  await assert.rejects(f.service.validateGroupTaskResume(f.state.chat, f.state.task, guard), /无权访问需求/);
  f.state.allowCrossTeam = true;
  await f.service.validateGroupTaskResume(f.state.chat, f.state.task, guard);
  const app = await f.service.resolveGroupTaskResume({ ...accessConfig, allowCrossTeamGroupMentions: true }, 'oc_group', '12', appRequester);
  f.state.allowCrossTeam = false;
  await assert.rejects(f.service.validateGroupTaskResume(f.state.chat, f.state.task, app.guard), /未开放/);
  const { requester, ...legacy } = guard;
  f.state.allowOthers = false;
  await f.service.validateGroupTaskResume(f.state.chat, f.state.task, legacy);
});

function resumeFixture() {
  const target = { chat_id: 'target', task_id: 'target-task', owner_sso_id: 'other-owner', provider: 'traex', session_id: 'native', chat_kind: 'task-chat',
    settings_json: { model: 'original-model', cwdPath: 'original-path', subagentFullAccess: false } };
  const task = { task_id: 'target-task', agent_id: 'other-agent' };
  let db = { message: { status: 'processing', action_id: null, target_chat_id: null, bot_id: 1, feishu_chat_id: 'oc_group', sender_open_id: 'ou_owner' }, queue: [], cards: [] };
  const options = { loseCommit: false, failRead: false, failCard: false, full: false };
  const clearedEvents = [];
  const events = [];
  let drainCount = 0;
  const withWeaconTransaction = async (fn) => {
    const pending = structuredClone(db);
    const tx = {
      queryOne: async (sql, args) => {
        if (sql.includes('FROM weacon_user_bot_messages')) return pending.message;
        if (sql.includes('SELECT tc.chat_id')) return { chat_id: 'target' };
        if (sql.includes('COUNT(*)')) return { count: options.full ? 3 : pending.queue.length };
        return pending.queue.find((row) => row.messageId === args[0]) ?? null;
      },
      execute: async (sql, args) => {
        if (sql.includes('INSERT INTO weacon_chat_message_queue')) pending.queue.push({ messageId: args[0], actionId: args[1], chatId: args[2], taskId: args[3], owner: args[4], payload: JSON.parse(args[6]) });
        if (sql.includes('UPDATE weacon_user_bot_messages')) Object.assign(pending.message, { status: 'queued_chat', target_task_id: args[0], target_chat_id: args[1], target_provider: args[2], action_id: args[4] });
        return { affectedRows: 1 };
      },
    };
    const result = await fn(tx);
    db = pending;
    if (options.loseCommit) throw new Error('lost COMMIT response');
    return result;
  };
  const queued = load('module/tasks/chat-message-queue.ts', { './app-server': settings });
  const service = load('module/user-bot-gateway/group-tasks-resume.ts', {
    'node:crypto': crypto,
    '../rds': { withWeaconTransaction, queryOneWeaconRow: async (_sql, args) => {
      if (options.failRead && db.queue.length) throw new Error('unavailable');
      return db.queue.length && args.at(-1) === db.message.sender_open_id ? db.message : null;
    } },
    '../rds/schema': { ensureChatMessageQueueSchema: async () => {} },
    '../analytics/events': { analyticsEventId: (_type, id) => id, recordAnalyticsBestEffort: async (event) => events.push(event), deleteAnalyticsEventBestEffort: async (id) => clearedEvents.push(id) },
    '../analytics/bot-links': { createTrackedBotLink: () => ({ url: 'https://example.test/chat' }) },
    '../tasks/app-server': settings,
    '../tasks/turn-context': { botTurnContext: async () => ({ version: 1, actor: { kind: 'unknown' } }) },
    '../tasks/subagent-injection-control': { captureSubagentInjectionPause: (_id, value) => options.pendingPause ?? value },
    '../tasks/chat-message-queue': { enqueueChatMessageInTransaction: queued.enqueueChatMessageInTransaction, drainChatMessageQueue: async () => { drainCount++; } },
    '../tasks/resources': {
      markResourcesUsed: async () => { throw new Error('best-effort resource bookkeeping'); },
      uploadChatResourceBytes: async (owner, chatId, file) => {
        assert.deepEqual([owner, chatId], [target.owner_sso_id, target.chat_id]);
        return { resourceId: file.fileName };
      },
    },
    './attachments': { imageFileName: (ref) => ref.fileName },
    './attachment-policy': attachmentPolicy,
    './group-task-permissions': permissions,
    './group-tasks-access': access,
    '../tasks/collaboration-prompt': { buildObserverInquiryPrompt: (value) => `只读问询 ${value.initiator.displayId}：${value.question}` },
    '../team-collaboration-config': { getTeamCollaborationPrompt: async () => '' },
    './group-tasks': { resolveGroupTaskResume: async () => ({ chat: target, task, guard: { requirementId: 7 }, requirement: { id: 7, team_id: 3 } }) },
    './store': { queueBotQueuedCard: async (value, tx) => {
      assert.equal(typeof tx.execute, 'function');
      if (options.failCard) throw new Error('outbox write failed');
      await tx.execute('INSERT INTO outbox', []);
    } },
  });
  const input = { config: { id: 1, ownerSsoId: 'owner', ownerOpenId: 'ou_owner', worktreeProvider: 'codex' },
    row: { id: 42, bot_id: 1, feishu_chat_id: 'oc_group', chat_type: 'group', sender_kind: 'user', sender_open_id: 'ou_owner' },
    number: '12', prompt: '继续任务！', attachments: [], formatPrompt: (text) => `当前请求：${text}` };
  return { service, input, options, db: () => db, drainCount: () => drainCount, clearedEvents, events };
}

test('collaborator resumes retain the source sender for idempotency and analytics and use observer prompts', async () => {
  for (const requester of [memberRequester, appRequester]) {
    const f = resumeFixture();
    Object.assign(f.input.config, { allowGroupMentionsFromOthers: true, allowCrossTeamGroupMentions: true });
    Object.assign(f.input.row, requester);
    f.db().message.sender_open_id = requester.sender_open_id;
    f.options.loseCommit = true;
    const result = await f.service.resumeGroupTask(f.input);
    assert.equal(f.db().queue.length, 1);
    assert.match(f.db().queue[0].payload.text, /只读问询/);
    assert.equal(f.events[0].actorSsoId, requester.sender_sso_id);
    assert.equal(f.events[0].properties.trigger, requester.sender_kind === 'app' ? 'bot' : 'user');
    f.input.config.allowGroupMentionsFromOthers = false;
    assert.deepEqual(await f.service.resumeGroupTask(f.input), result, 'accepted turns still reconcile after a gate is revoked');
    assert.equal(f.db().queue.length, 1);
  }
});

test('group tasks continuation keeps its early local Stop snapshot through quoted-message preparation', async () => {
  const f = resumeFixture();
  f.options.pendingPause = 'local-pause-at-input';
  f.input.row.feishu_parent_message_id = 'quoted';
  f.input.loadReferencedMessage = async () => {
    f.options.pendingPause = 'newer-stop';
    return { text: 'quoted context', attachments: [] };
  };
  await f.service.resumeGroupTask(f.input);
  assert.equal(f.db().queue[0].payload.subagentInjectionResumeId, 'local-pause-at-input');
});

test('tasks resume queues the accessible parts of a quoted forward with the quote and a missing-file notice', async () => {
  const f = resumeFixture();
  f.input.row.feishu_parent_message_id = 'om_forward';
  f.input.loadReferencedMessage = async () => ({
    text: '原卡片正文',
    attachments: [1, 2].map((index) => ({
      messageId: 'child_' + index, type: 'image', fileKey: 'img_' + index,
      fileName: index + '.png', quotedPart: { index, botUpload: false },
    })),
  });
  f.input.downloadAttachments = async (refs, mode) => mode === 'quoted'
    ? [{ ...refs[1], bytes: Buffer.from('image'), mimeType: 'image/png' }] : [];
  await f.service.resumeGroupTask(f.input);
  const { payload } = f.db().queue[0];
  assert.deepEqual(payload.resourceIds, ['2.png']);
  assert.match(payload.text, /原卡片正文/);
  assert.match(payload.text, /#1 未能从飞书读取/);
  assert.match(payload.text, /#2 对应本轮第 1 个附件/);
  assert.doesNotMatch(payload.text, /img_|child_/);
});

test('tasks resume queues the original Chat/provider exactly once and preserves its owner and settings', async () => {
  const f = resumeFixture();
  const first = await f.service.resumeGroupTask(f.input);
  const second = await f.service.resumeGroupTask(f.input);
  assert.deepEqual(second.execution, first.execution);
  assert.equal(f.db().queue.length, 1);
  const item = f.db().queue[0];
  assert.equal(item.owner, 'other-owner');
  assert.equal(item.taskId, 'target-task');
  assert.equal(item.chatId, 'target');
  assert.equal(item.payload.cwdPath, 'original-path');
  assert.equal(item.payload.fullAccess, false);
  assert.equal(item.payload.origin, 'user-bot');
  assert.equal(item.payload.text, '当前请求：继续任务！');
  assert.equal(f.db().message.target_provider, 'traex');
  assert(f.drainCount() > 0, 'bookkeeping failure must not prevent an accepted turn from draining');
});

test('queue, Inbox target and Outbox changes roll back together on failure or full queue', async () => {
  for (const failure of ['failCard', 'full']) {
    const f = resumeFixture(); f.options[failure] = true;
    await assert.rejects(f.service.resumeGroupTask(f.input));
    assert.equal(f.db().queue.length, 0);
    assert.equal(f.db().message.status, 'processing');
    assert.equal(f.db().message.target_chat_id, null);
    assert.equal(f.clearedEvents.length, 1);
  }
});

test('lost COMMIT responses reconcile the same message without reporting a false failure', async () => {
  const f = resumeFixture(); f.options.loseCommit = true;
  assert.equal((await f.service.resumeGroupTask(f.input)).execution.chatId, 'target');
  assert.equal(f.db().queue.length, 1);
  assert.equal(f.clearedEvents.length, 0);
  const unknown = resumeFixture(); unknown.options.loseCommit = true; unknown.options.failRead = true;
  await assert.rejects(unknown.service.resumeGroupTask(unknown.input), unknown.service.GroupTasksEnqueueUnknownError);
  assert.equal(unknown.db().queue.length, 1);
  assert.equal(unknown.clearedEvents.length, 0);
});

test('tasks resume rejects collaborators when the configured mention gate is closed', async () => {
  const f = resumeFixture(); f.input.row.sender_kind = 'app';
  await assert.rejects(f.service.resumeGroupTask(f.input), /未允许其他用户/);
  assert.equal(f.db().queue.length, 0);
});

test('a permission revoked while waiting for the preference lock cancels the queued turn without Provider I/O', async () => {
  let status = 'queued', checked = 0, dispatched = 0, settled = 0;
  const chatId = crypto.randomUUID();
  const row = { id: 1, action_id: 'action', chat_id: chatId, payload_json: {
    origin: 'user-bot', text: '继续', resourceIds: [], mentions: [], groupTaskResume: {},
  } };
  const queue = load('module/tasks/chat-message-queue.ts', {
    '../rds': { withWeaconTransaction: async (fn) => fn({
      execute: async () => {},
      queryOne: async (sql) => sql.includes("status = 'queued'") && status === 'queued' ? row : null,
    }), executeWeacon: async (_sql, args) => { status = args[0]; } },
    '../rds/schema': { ensureChatMessageQueueSchema: async () => {} },
    './registry': { getChatById: async () => ({ chat_id: chatId, task_id: 'task', owner_sso_id: 'owner', session_id: 'native', provider: 'codex' }),
      getTaskForChatOwner: async () => ({ task_id: 'task', agent_id: 'agent' }) },
    '../agents/registry': { getAgent: async () => ({ agent_id: 'agent' }), dispatchAction: async () => { dispatched++; } },
    './app-server': settings,
    './resources': { resolveReadyResources: async () => [] },
    './subagent-policy': { prepareSubagentTurn: async () => false },
    './chat-preference-lock': { withChatPreferenceLock: async (_id, fn) => fn() },
    '../user-bot-gateway/group-tasks': { validateGroupTaskResume: async () => { if (++checked === 2) throw new Error('对话操作权限已被撤销'); } },
    '../user-bot-gateway/group-task-permissions': permissions,
    '../user-bot-gateway/store': { settleBotTurn: async () => { settled++; } },
  });
  await queue.drainChatMessageQueue(chatId);
  assert.equal(checked, 2);
  assert.equal(dispatched, 0);
  assert.equal(status, 'cancelled');
  assert.equal(settled, 1);
});

test('dispatcher completes only list replies and keeps numbered resumes in the queued lifecycle', async () => {
  const completed = [], failed = [], deferred = [];
  let content = '/tasks';
  let unknown = false;
  class Unknown extends Error {}
  const dispatcher = load('module/user-bot-gateway/dispatcher.ts', {
    'node:crypto': crypto,
    '../analytics/bot-links': { publicBotTasksUrl: () => 'https://example.test/tasks' },
    './commands': { parseBotCommand, executeBotCommand, botCommandAllowsGroupCollaborators },
    './group-worktrees': { getGroupWorktreeBinding: async () => ({ requirement_id: 7 }) },
    './group-tasks': { listGroupTasks: async () => ({ requirementId: 7, rows: [] }) },
    './group-tasks-resume': { GroupTasksEnqueueUnknownError: Unknown, resumeGroupTask: async (input) => {
      assert.equal(input.number, '12'); assert.equal(input.prompt, '继续任务！');
      if (unknown) throw new Unknown('对账中');
      return { message: '', platformUrl: '', execution: { actionId: 'action', taskId: 'other-task', chatId: 'target', provider: 'pi' } };
    } },
    './store': { getBotConversation: async () => ({ conversation_id: 'conversation' }), botMessageContent: () => content,
      botMessageAttachmentRefs: () => [], completeBotCommand: async (...args) => completed.push(args),
      failBotMessage: async (...args) => failed.push(args), deferBotMessage: async (...args) => deferred.push(args) },
  });
  const row = { id: 1, conversation_id: 'conversation', chat_type: 'group', sender_kind: 'user', sender_sso_id: 'owner', command: 'tasks' };
  const config = { ownerSsoId: 'owner', helpText: '' };
  assert.equal((await dispatcher.processBotMessage(row, config)).kind, 'command_completed');
  assert.equal(completed[0][4].tasksCard.requirementId, 7);
  content = '/tasks #12 继续任务！';
  const result = await dispatcher.processBotMessage(row, config);
  assert.equal(result.kind, 'queued');
  assert.equal(result.provider, 'pi');
  assert.equal(completed.length, 1, 'resume must not be marked complete before its terminal callback');
  unknown = true;
  assert.equal((await dispatcher.processBotMessage(row, config)).kind, 'deferred');
  assert.equal(failed.length, 0);
  assert.equal(deferred.length, 1);
  unknown = false;
  assert.equal((await dispatcher.processBotMessage({ ...row, sender_sso_id: 'another' }, config)).kind, 'queued');
  content = '/archive';
  assert.equal((await dispatcher.processBotMessage({ ...row, sender_sso_id: 'another', command: 'archive' }, config)).kind, 'failed');
  assert.match(failed.at(-1)[1], /只有 Bot 所有者/);
});

test('board link resolves only accessible requirements and supplies their team before rendering', async () => {
  let allowed = true;
  const View = () => {};
  const page = load('app/(shell)/requirements/page.tsx', {
    '../../requirements-view': { default: View },
    'react/jsx-runtime': { jsx: (type, props) => ({ type, props }) },
    '@/module/teams/http': { currentTeamIdentity: () => ({ ssoId: 'viewer' }), teamActorIds: () => ['viewer'] },
    '@/module/teams': { resolveRequirementForTask: async (id, actor) => {
      assert.equal(id, 7); assert.deepEqual(actor, ['viewer']);
      if (!allowed) throw new Error('denied');
      return { id, team_id: 3 };
    } },
  }).default;
  assert.deepEqual((await page({ searchParams: { requirement: '7' } })).props, { initialRequirementId: 7, initialRequirementTeamId: 3 });
  allowed = false;
  assert.match((await page({ searchParams: { requirement: '7' } })).props.initialLinkError, /无权访问/);
  assert.match((await page({ searchParams: { requirement: '-1' } })).props.initialLinkError, /无效/);
});

test('numbered-task question answers retain the Bot actor, recheck authorization, and reconcile on the target agent', async () => {
  for (const mode of ['allowed', 'revoked', 'unknown']) {
    const dispatches = [], updates = [], checks = [], lookups = [];
    const guard = { botId: 1, actorSsoId: 'bot-owner' };
    const row = { outbox_id: 1, submission_action_id: 'answer-action', task_id: 'task', chat_id: 'target',
      provider: 'codex', owner_sso_id: 'bot-owner', request_id: 'question', answers_json: { answer: 'yes' },
      status: mode === 'unknown' ? 'dispatch_unknown' : 'queued', attempt_count: 0, queued_payload_json: JSON.stringify({ groupTaskResume: guard }) };
    const service = load('module/user-bot-gateway/ask-user-question.ts', {
      'node:crypto': crypto,
      '../rds': { withWeaconTransaction: async (fn) => fn({ query: async (sql) => {
        assert.match(sql, /JOIN weacon_user_bots bot ON bot.id = o.bot_id AND bot.conversation_enabled = 1/);
        return [row];
      }, execute: async () => {} }), executeWeacon: async (...args) => updates.push(args) },
      '../tasks/claude': { getInteractiveChatContext: async (actor) => {
        assert.equal(actor, 'bot-owner');
        return { chat: { task_id: 'task', owner_sso_id: 'chat-owner' }, task: { agent_id: 'shared-agent' } };
      } },
      './group-tasks': { validateGroupTaskResume: async (_chat, _task, value) => {
        checks.push(value); if (mode === 'revoked') throw new Error('权限已撤销');
      } },
      '../agents/registry': { dispatchAction: async (...args) => { dispatches.push(args); return { ok: true, body: { ok: true } }; },
        getAgentActionResult: async (...args) => { lookups.push(args); return { status: 'completed' }; },
        getOwnedActionResult: async () => { throw new Error('must authorize the shared target agent instead'); } },
      '../tasks/providers': { isChatProvider: () => true, providerAction: () => 'codex-chat-send' },
      '../lark/card-interaction-policy': { classifyCardDispatch: () => 'accepted' },
      '../user-bots/credentials': { encryptBotSecret: (text) => text },
    });
    await service.processUserBotInteractions();
    assert.deepEqual(checks, [guard]);
    assert.equal(dispatches.length, mode === 'allowed' ? 1 : 0);
    assert.deepEqual(lookups, mode === 'unknown' ? [['shared-agent', 'answer-action']] : []);
    assert(updates.length > 0);
  }
});
