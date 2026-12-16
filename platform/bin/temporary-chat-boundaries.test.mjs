import assert from 'node:assert/strict';
process.env.WEACON_AGENT_WS_GATEWAY_SECRET = 'test-gateway';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import ts from 'typescript';
import { buildDevboxSearchVisibility } from '../module/search/visibility.mjs';

function load(file, modules = {}) {
  const code = ts.transpileModule(readFileSync(new URL(`../${file}`, import.meta.url), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const result = {};
  new Function('exports', 'require', code)(result, (name) => name === 'server-only' ? {} : modules[name] ?? {});
  return result;
}

const promptPolicy = load('module/tasks/side-chat-system-prompt.ts');

function dispatchFixture(chat = { chat_kind: 'temporary-chat', provider: 'codex', task_id: 'task', agent_id: 'agent' }, scope = { generation: 7 },
  main = { session_id: 'native-main-session', provider: 'codex', chat_kind: 'task-chat' }) {
  let slotReads = 0;
  const queries = [];
  const api = load('module/tasks/temporary-chat-action.ts', {
    '../rds': { queryOneWeaconRow: async (sql, args) => { queries.push(args); return sql.startsWith('SELECT session_id') ? main : chat; } },
    './temporary-chat-store': { requireCurrentTemporaryChat: async () => { slotReads++; return scope; } },
    './side-chat-system-prompt': promptPolicy,
  });
  return { ...api, queries, slotReads: () => slotReads };
}

test('dispatch replaces untrusted temporary scope with the current server generation and verifies routing', async () => {
  const fixture = dispatchFixture();
  const action = { type: 'task-chat-send', payload: { taskId: 'task', chatId: 'chat', temporaryChat: { generation: 999 } } };
  assert.deepEqual((await fixture.prepareTemporaryChatAction('agent', action)).payload.temporaryChat, { generation: 7 });
  assert.equal(fixture.slotReads(), 1);
  await assert.rejects(fixture.prepareTemporaryChatAction('other-agent', action), /不属于目标开发机/);
  await assert.rejects(fixture.prepareTemporaryChatAction('agent', { ...action, payload: { ...action.payload, taskId: 'other-task' } }), /不属于目标工作区/);
});

test('dispatch derives main Chat and native session from the server and replaces forged scope fields', async () => {
  const fixture = dispatchFixture(undefined, { generation: 2, mainChatId: 'main-a' });
  const result = await fixture.prepareTemporaryChatAction('agent', {
    type: 'task-chat-send-codex', payload: { taskId: 'task', chatId: 'child-a',
      temporaryChat: { generation: 999, mainChatId: 'main-b', mainSessionId: 'forged-session', systemPrompt: { available: 'forged browser instructions' } } },
  });
  assert.deepEqual(result.payload.temporaryChat, { generation: 2, mainChatId: 'main-a', mainSessionId: 'native-main-session',
    systemPrompt: promptPolicy.buildSideChatSystemPrompt('codex') });
  assert.deepEqual(fixture.queries.at(-1), ['main-a', 'task']);
});

test('all side providers receive the current main native session, including an initially empty parent', async () => {
  for (const provider of ['claude-code', 'codex', 'traex', 'pi', 'dsh']) {
    const main = { session_id: null, provider, chat_kind: 'task-chat' };
    const f = dispatchFixture({ chat_kind: 'temporary-chat', task_id: 'task', agent_id: 'agent', provider },
      { generation: 1, mainChatId: 'main' }, main);
    const action = { type: provider === 'claude-code' ? 'task-chat-send' : `task-chat-send-${provider}`, payload: { chatId: 'side' } };
    assert.equal((await f.prepareTemporaryChatAction('agent', action)).payload.temporaryChat.mainSessionId, null);
    main.session_id = `native-${provider}`;
    const scope = (await f.prepareTemporaryChatAction('agent', action)).payload.temporaryChat;
    assert.equal(scope.mainSessionId, main.session_id);
    assert.deepEqual(scope.systemPrompt, promptPolicy.buildSideChatSystemPrompt(provider), 'wording is supplied by Platform on every dispatch');
  }
});

test('a missing, unmanaged or mismatched main cannot supply a side prompt source', async () => {
  for (const main of [null, { chat_kind: 'temporary-chat', provider: 'codex' }, { chat_kind: 'task-chat', provider: 'pi' }]) {
    const f = dispatchFixture(undefined, { generation: 1, mainChatId: 'main' }, main);
    await assert.rejects(f.prepareTemporaryChatAction('agent', { type: 'task-chat-send-codex', payload: { chatId: 'side' } }), /主对话/);
  }
});

test('ordinary dispatch never depends on temporary schema and drops forged temporary scope', async () => {
  const fixture = dispatchFixture({ chat_kind: 'task-chat' });
  const result = await fixture.prepareTemporaryChatAction('agent', {
    type: 'task-chat-send', payload: { chatId: 'chat', temporaryChat: { generation: 8 }, text: 'hello' },
  });
  assert.deepEqual(result.payload, { chatId: 'chat', text: 'hello' });
  assert.equal(fixture.slotReads(), 0);
});

test('temporary history cannot escape through native fork/export/download/delete operations', async () => {
  for (const operation of ['fork-native', 'export-init', 'export-read', 'download-init', 'download-status', 'download-read', 'delete-native', 'inspect', 'materialize-feature']) {
    const fixture = dispatchFixture();
    await assert.rejects(fixture.prepareTemporaryChatAction('agent', { type: 'chat-session-transfer', payload: { chatId: 'chat', operation } }), /不支持/);
    assert.equal(fixture.slotReads(), 0);
  }
});

test('retired Chat IDs cannot restart through an ordinary-shaped chat action', async () => {
  const fixture = dispatchFixture(null);
  await assert.rejects(fixture.prepareTemporaryChatAction('agent', { type: 'task-chat-send-codex', payload: { chatId: 'retired', taskId: 'task' } }), /对话已删除/);
  assert.equal(fixture.slotReads(), 0);
});

test('internal reset forwards its pending generation before a new Chat row exists', async () => {
  const fixture = dispatchFixture(null);
  const action = { type: 'chat-session-transfer', payload: { operation: 'reset-temporary', taskId: 'task', chatId: 'pending', temporaryChat: { generation: 8 } } };
  assert.equal(await fixture.prepareTemporaryChatAction('agent', action), action);
  assert.deepEqual(fixture.queries, []);
});

test('callback policy ignores retired identities and consults slots only for temporary Chat rows', async () => {
  let chat = null;
  let current = false;
  let checks = 0;
  const api = load('module/tasks/chat-callback-runtime.ts', {
    './registry': { getChatById: async () => chat },
    './temporary-chat-store': { isCurrentTemporaryChat: async () => { checks++; return current; } },
  });
  assert.deepEqual(await api.chatCallbackPolicy('missing'), { accept: false, temporary: false });
  chat = { chat_kind: 'task-chat' };
  assert.deepEqual(await api.chatCallbackPolicy('normal'), { accept: true, temporary: false });
  assert.equal(checks, 0);
  chat = { chat_kind: 'temporary-chat' };
  assert.deepEqual(await api.chatCallbackPolicy('temporary'), { accept: false, temporary: true });
  current = true;
  assert.deepEqual(await api.chatCallbackPolicy('temporary'), { accept: true, temporary: true });
  assert.equal(checks, 2);
});

function callbackFixture(accept) {
  const events = [];
  const queue = [];
  const forbidden = new Proxy({}, { get: (_value, name) => () => assert.fail(`unexpected derived side effect ${String(name)}`) });
  const modules = {
    'next/server': { NextResponse: { json: (body, options) => Response.json(body, options) } },
    '@/module/local-chats/callback-policy': { isLocalManagedCallback: async () => false },
    '@/module/tasks/chat-callback-runtime': { chatCallbackPolicy: async () => ({ accept, temporary: true }), isDuplicateChatCallback: () => false, rememberChatCallback() {}, observeChatCallback() {} },
    '@/app/lib/appServerHistory.mjs': { shouldPersistChatCallback: () => true },
    '@/module/tasks/chat-operation-requests': { acceptChatOperationCallback: async () => {} },
    '@/module/tasks/bus': { publishChatEvent: (event) => events.push(event) },
    '@/module/tasks/chat-message-queue': { settleChatMessage: async () => { queue.push('settle'); return null; }, drainChatMessageQueue: () => queue.push('drain') },
    '@/module/tasks/session-consistency.mjs': { terminalNativeSessionMutation: () => null },
    '@/module/analytics/events': { findPromptContext: async () => ({}), analyticsEventId: () => 'event', recordAnalyticsBestEffort: async () => {} },
  };
  const code = ts.transpileModule(readFileSync(new URL('../app/api/callback/route.ts', import.meta.url), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const route = {};
  new Function('exports', 'require', code)(route, (name) => modules[name] ?? forbidden);
  return { events, queue, post: (type) => route.POST(new Request('http://test/callback', { method: 'POST', headers: { authorization: 'Bearer test-gateway' }, body: JSON.stringify({ agentId: 'agent',
    actionType: 'task-chat-send', type, actionId: 'action', version: '9.0.0', payload: { chatId: 'temporary', taskId: 'task' },
  }) })) };
}

test('retired callbacks ACK without SSE, persistence, metadata, notifications or queue effects', async () => {
  const fixture = callbackFixture(false);
  for (const stage of ['started', 'progress', 'message-accepted', 'interaction-request', 'chat-done', 'chat-failed']) {
    assert.equal((await fixture.post(stage)).status, 200);
  }
  assert.deepEqual(fixture.events, []);
  assert.deepEqual(fixture.queue, []);
});

test('current temporary callbacks deliver inline interaction and completion with user FIFO only', async () => {
  const fixture = callbackFixture(true);
  for (const stage of ['started', 'interaction-request', 'chat-done']) assert.equal((await fixture.post(stage)).status, 200);
  assert.deepEqual(fixture.events.map((event) => event.stage), ['started', 'interaction-request', 'chat-done']);
  assert.deepEqual(fixture.queue, ['settle', 'drain']);
});

let DatabaseSync;
try { ({ DatabaseSync } = await import('node:sqlite')); } catch { /* Node 18 compatibility. */ }

test('real Chat ACL grants temporary access only to workspace creator and physical DevBox owner, including aliases',
  { skip: !DatabaseSync && 'built-in SQLite requires Node 22+' }, async (t) => {
    const db = new DatabaseSync(':memory:');
    t.after(() => db.close());
    db.exec(`CREATE TABLE weacon_task_chats (chat_id TEXT, task_id TEXT, owner_sso_id TEXT, chat_kind TEXT);
      CREATE TABLE weacon_tasks (task_id TEXT, agent_id TEXT, owner_sso_id TEXT, workspace_kind TEXT DEFAULT 'task');
      CREATE TABLE weacon_agents (agent_id TEXT, owner_sso_id TEXT);
      CREATE TABLE weacon_users (sso_id TEXT, email TEXT);
      CREATE TABLE weacon_chat_collaborations (chat_id TEXT, prompt TEXT, source_owner_sso_id TEXT);
      INSERT INTO weacon_users VALUES ('creator','creator@example.test'),('creator-alias','creator@example.test'),
        ('machine-owner','machine@example.test'),('machine-alias','machine@example.test'),('chat-owner','chat@example.test'),
        ('collaborator','collaborator@example.test'),('viewer','viewer@example.test');
      INSERT INTO weacon_tasks (task_id, agent_id, owner_sso_id) VALUES ('task','agent','creator');
      INSERT INTO weacon_agents VALUES ('agent','machine-owner');
      INSERT INTO weacon_task_chats VALUES ('temporary','task','chat-owner','temporary-chat'),('normal','task','chat-owner','task-chat');
      INSERT INTO weacon_chat_collaborations VALUES ('temporary','private prompt','collaborator');`);
    let current = true;
    let slotReads = 0;
    const registry = load('module/tasks/registry.ts', {
      '../rds': { queryOneWeaconRow: async (sql, params) => db.prepare(sql).get(...params) ?? null },
      '../rds/schema': { ensureTaskRequirementSchema: async () => {} },
      './session-state-store.mjs': { createSessionStateStore: () => ({}) },
      './temporary-chat-store': { isCurrentTemporaryChat: async () => { slotReads++; return current; } },
    });
    for (const identity of ['creator', 'creator-alias', 'machine-owner', 'machine-alias']) {
      assert.equal((await registry.getChatForOperator(identity, 'temporary'))?.viewer_access, 'owner');
    }
    for (const identity of ['chat-owner', 'collaborator', 'viewer']) {
      assert.equal(await registry.getChatForViewer(identity, 'temporary'), null);
    }
    const before = slotReads;
    assert.equal((await registry.getChatForViewer('viewer', 'normal'))?.viewer_access, 'observer');
    assert.equal(slotReads, before, 'ordinary link views do not depend on the slot schema');
    current = false;
    assert.equal(await registry.getChatForOperator('creator', 'temporary'), null);
  });

test('archived temporary history stays readable while turns, attachments and commands cannot mutate it', async () => {
  for (const lifecycle of [{ archived_at: '2026-11-20' }, { status: 'deleting' }, { archive_job_id: 'archive-job' }]) {
    const fixture = dispatchFixture({ chat_kind: 'temporary-chat', task_id: 'task', agent_id: 'agent', ...lifecycle });
    for (const operation of ['turn', 'command', 'answer-interaction', 'steer']) {
      await assert.rejects(fixture.prepareTemporaryChatAction('agent', { type: 'task-chat-send', payload: { chatId: 'chat', operation } }), /仅可查看和停止/);
    }
    for (const operation of ['history', 'options', 'interaction-state']) {
      const result = await fixture.prepareTemporaryChatAction('agent', { type: 'task-chat-send', payload: { chatId: 'chat', operation } });
      assert.equal(result.payload.taskId, 'task');
    }
    const stopped = await fixture.prepareTemporaryChatAction('agent', { type: 'task-chat-send', payload: { chatId: 'chat', operation: 'command', command: 'stop' } });
    assert.equal(stopped.payload.taskId, 'task');
    await assert.rejects(fixture.prepareTemporaryChatAction('agent', { type: 'task-chat-send', payload: { chatId: 'chat', operation: 'command', command: 'compact' } }), /仅可查看和停止/);
    for (const operation of ['read', 'stat']) {
      assert.equal((await fixture.prepareTemporaryChatAction('agent', { type: 'chat-resource', payload: { chatId: 'chat', operation } })).payload.taskId, 'task');
    }
    await assert.rejects(fixture.prepareTemporaryChatAction('agent', { type: 'chat-resource', payload: { chatId: 'chat', operation: 'upload-init' } }), /仅可查看和停止/);
  }
});

test('requirements omit temporary and orphaned chats from lists, counts and running indicators',
  { skip: !DatabaseSync && 'built-in SQLite requires Node 22+' }, async (t) => {
    const db = new DatabaseSync(':memory:');
    t.after(() => db.close());
    db.function('JSON_CONTAINS', (array, value) => Number(JSON.parse(array).includes(JSON.parse(value))));
    db.function('JSON_UNQUOTE', (value) => value);
    db.exec(`CREATE TABLE weacon_requirements (id INTEGER, team_id INTEGER, owner_sso_id TEXT, created_at TEXT, deleted_at TEXT);
      CREATE TABLE weacon_tasks (id INTEGER, task_id TEXT, requirement_id INTEGER, agent_id TEXT, owner_sso_id TEXT, name TEXT,
        description TEXT, repos TEXT, status TEXT, workspace_kind TEXT, created_at TEXT);
      CREATE TABLE weacon_task_chats (chat_id TEXT, task_id TEXT, status TEXT, title TEXT, provider TEXT, chat_kind TEXT, session_id TEXT,
        settings_json TEXT, created_at TEXT, parent_chat_id TEXT);
      CREATE TABLE weacon_agents (agent_id TEXT, active_chats TEXT, runtime_report_at TEXT);
      CREATE TABLE weacon_users (sso_id TEXT, name TEXT, email TEXT, username TEXT, avatar TEXT);
      CREATE TABLE weacon_chat_collaborations (chat_id TEXT, source_owner_sso_id TEXT, target_owner_sso_id TEXT);
      CREATE TABLE weacon_requirement_meego_links (id INTEGER, requirement_id INTEGER, url TEXT, project_key TEXT, project_simple_name TEXT,
        work_item_type_key TEXT, work_item_id TEXT, state_key TEXT, meego_created_at TEXT, meego_updated_at TEXT);
      INSERT INTO weacon_requirements VALUES (1,1,'creator','2026-11-20',NULL);
      INSERT INTO weacon_tasks VALUES (1,'task',1,'agent','creator','task',NULL,'[]','ready','task','2026-11-20');
      INSERT INTO weacon_agents VALUES ('agent','["temporary","orphan"]',datetime('now'));
      INSERT INTO weacon_task_chats VALUES ('ordinary','task','in_progress','Ordinary','codex','task-chat','normal-session','{}','2026-11-20',NULL),
        ('child','task','in_progress','Child','codex','task-chat','child-session','{}','2026-11-19','ordinary'),
        ('temporary','task',NULL,'private temporary title','codex','temporary-chat','private-session','{}','2026-11-20',NULL),
        ('orphan','task','in_progress','orphan title','codex','task-chat','orphan-session','{}','2026-11-21','deleted-parent');`);
    db.exec(`ALTER TABLE weacon_task_chats ADD COLUMN id INTEGER DEFAULT 1;
      ALTER TABLE weacon_task_chats ADD COLUMN owner_sso_id TEXT DEFAULT 'creator';
      ALTER TABLE weacon_agents ADD COLUMN owner_sso_id TEXT DEFAULT 'creator';
      ALTER TABLE weacon_tasks ADD COLUMN archived_at TEXT;
      ALTER TABLE weacon_tasks ADD COLUMN archive_job_id TEXT;
      CREATE TABLE weacon_devbox_team_shares (agent_id TEXT, team_id INTEGER);
      CREATE TABLE weacon_teams (id INTEGER, archived_at TEXT, created_by TEXT);
      CREATE TABLE weacon_team_members (team_id INTEGER, user_id TEXT, role TEXT);`);
    let role = 'observer';
    const service = load('module/teams/service.ts', {
      '../search/visibility.mjs': { buildDevboxSearchVisibility },
      '../tasks/task-chat-tree': load('module/tasks/task-chat-tree.ts'),
      '../rds': {
        queryOneWeaconRow: async (sql) => sql.includes('FROM weacon_teams') ? { role, archived_at: null } : { id: 1 },
        queryWeaconRows: async (sql, params) => db.prepare(sql.replaceAll('CURRENT_TIMESTAMP - INTERVAL 30 SECOND', "datetime('now','-30 second')")).all(...params),
      },
      '../rds/schema': { ensureTeamSchema: async () => {}, ensureTaskRequirementSchema: async () => {}, ensureAgentRuntimeSnapshotSchema: async () => {}, ensureDevboxSharingSchema: async () => {} },
    });
    const summaries = await service.listTeamRequirements(1, 'observer');
    assert.equal(summaries[0].chat_count, 2);
    assert.equal(summaries[0].has_running_chat, 0);
    const tasks = await service.listRequirementTasks(1, 1, 'observer');
    assert.deepEqual(tasks[0].chats.map((chat) => chat.chat_id), ['ordinary', 'child']);
    assert.doesNotMatch(JSON.stringify(tasks), /private temporary title|private-session|orphan title|orphan-session/);
    db.exec(`UPDATE weacon_agents SET active_chats = '["ordinary"]'`);
    assert.equal((await service.listTeamRequirements(1, 'observer'))[0].has_running_chat, 1);

    const writable = async (viewer) => (await service.listRequirementTasks(1, 1, viewer))[0].chats
      .filter((chat) => chat.can_continue).map((chat) => chat.chat_id);
    assert.deepEqual(await writable('creator'), [], 'observer stays read-only on own DevBox');
    role = 'member';
    db.exec(`UPDATE weacon_task_chats SET owner_sso_id = 'other', chat_kind = 'agent-chat' WHERE chat_id = 'child';
      INSERT INTO weacon_users (sso_id, email) VALUES ('other', 'other@example.org')`);
    assert.deepEqual(await writable('creator'), ['ordinary'], 'owning the Task and DevBox does not grant another chat');
    assert.deepEqual(await writable('other'), [], 'a chat owner needs DevBox access');
    db.exec(`INSERT INTO weacon_teams VALUES (1, NULL, 'creator');
      INSERT INTO weacon_team_members VALUES (1, 'other@example.org', 'member');
      INSERT INTO weacon_devbox_team_shares VALUES ('agent', 1)`);
    const actor = ['other@example.org', 'other-sso'];
    assert.deepEqual(await writable(actor), ['child'], 'own Agent chat on a shared Task');
    db.exec("UPDATE weacon_tasks SET archive_job_id = 'job'");
    assert.deepEqual(await writable(actor), []);
    db.exec('UPDATE weacon_tasks SET archived_at = CURRENT_TIMESTAMP, archive_job_id = NULL');
    assert.deepEqual(await writable(actor), []);
  });
