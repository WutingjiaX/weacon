import { testSocket } from './test-socket.mjs';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import mysql from 'mysql2/promise';
import { groupInitializationLoader } from './group-initialization-test-loader.mjs';
import { matchDispatchRepositories, orderedDispatchDevboxes } from '../module/tasks/agent-task-dispatch-policy.mjs';

const repo = { name: 'app', gitUrl: 'git@code.example:team/app.git', branch: 'release', targetPath: './src' };
const own = { agent_id: 'own', access_role: 'owner', status: 'online' };
const otherOwn = { agent_id: 'other-own', access_role: 'owner', status: 'online' };
const shared = { agent_id: 'shared', access_role: 'shared', status: 'online' };

test('dispatch prefers devices owned by the issuer within the configured pool and matches exact remotes', () => {
  assert.deepEqual(orderedDispatchDevboxes(['shared', 'missing', 'own'], [otherOwn, shared, own]), [own, shared]);
  assert.deepEqual(matchDispatchRepositories([repo], [
    { name: 'app', status: 'ready', remoteUrl: 'https://other.example/team/app' },
    { name: 'app-copy', status: 'ready', remoteUrl: 'ssh://git@code.example:22/team/app.git' },
  ]), [{ name: 'app-copy', branch: 'release', targetPath: './src', gitPath: repo.gitUrl }]);
  assert.deepEqual(matchDispatchRepositories([repo], [{ name: 'app', remoteUrl: 'git@other.example:team/app.git', status: 'ready' }]), [{ missing: 'app' }]);
});

test('plugin directory discovers every joined team and resolves a target by its original team', async () => {
  const actor = { ssoId: 'actor', email: 'actor@example.test' };
  const fixture = groupInitializationLoader({
    'module/agent-configs/store': {
      listConfigSummaries: async (_actor, owner) => owner.type === 'personal' ? [] : [{ id: owner.teamId, scope: 'team', teamId: owner.teamId, name: 'Review' }],
      readConfigReference: async (_actor, owner, id) => ({ id, scope: owner.type, teamId: owner.teamId, name: 'Review' }),
    },
    'module/agent-configs/access': { requireTeamAgentAccess: async (_actor, teamId) => teamId === 4 ? 'observer' : 'member' },
    'module/rds': {}, 'module/rds/schema': {}, 'module/local-chats/discovery-policy.mjs': {},
    'module/teams/service': { listMyTeams: async () => [
      { id: 2, name: 'Alpha', my_role: 'member' }, { id: 3, name: 'Beta', my_role: 'member' },
      { id: 4, name: 'Observer', my_role: 'observer' }, { id: 5, name: 'Archived', archived_at: true },
    ] },
    'module/tasks/chat-creation-targets': {}, 'module/tasks/create-task-chat': {},
  });
  const { executeChatDirectory } = fixture('module/tasks/chat-cli-directory.ts');
  const list = (input) => executeChatDirectory({ kind: 'agents', search: '', ...input }, actor).then(({ body }) => body.items);
  assert.deepEqual((await list()).map(({ teamId, canDispatch }) => [teamId, canDispatch]), [[2, true], [3, true], [4, false]]);
  assert.equal((await list({ search: 'Beta Review' }))[0].teamId, 3);
  assert.equal((await list({ configId: 3, teamId: 3 }))[0].canDispatch, true);
});

test('web attachments read from the source DevBox and register on the destination Task and owner', async () => {
  const source = { resource_id: 'source-file', owner_sso_id: 'source-owner', chat_id: 'source-chat', agent_id: 'source-box',
    task_id: 'source-task', original_name: 'notes.txt', media_type: 'text/plain', kind: 'file', byte_size: 3, sha256: 'fixture', status: 'ready' };
  const operations = [];
  let copied;
  const loader = groupInitializationLoader({
    'module/tasks/registry': {}, 'module/tasks/resource-path': {},
    'module/rds': { queryWeaconRows: async () => [source], queryOneWeaconRow: async (_sql, [, chat]) => chat === source.chat_id ? source : copied,
      executeWeacon: async (_sql, [id, owner, agent, task, chat]) => {
        copied = { ...source, resource_id: id, owner_sso_id: owner, agent_id: agent, task_id: task, chat_id: chat };
      } },
    'module/agents/registry': { dispatchAction: async (agent, { payload }) => {
      operations.push([agent, payload.operation]);
      const result = payload.operation === 'read' ? { dataBase64: 'YWJj' } : { nextOffset: payload.operation === 'upload-chunk' ? 3 : 0 };
      return { ok: true, body: { ok: true, result } };
    } },
  });
  const { copyAgentChatAttachments } = loader('module/tasks/resources.ts');
  await copyAgentChatAttachments(source.owner_sso_id, source.chat_id, 'target-chat', [source.resource_id],
    { ownerSsoId: 'target-owner', agentId: 'target-box', taskId: 'target-task' });
  assert.deepEqual(operations, [['target-box', 'upload-init'], ['source-box', 'read'], ['target-box', 'upload-chunk'], ['target-box', 'upload-complete']]);
  assert.equal(copied.owner_sso_id, 'target-owner');
  assert.equal(copied.agent_id, 'target-box');
  assert.equal(copied.task_id, 'target-task');
});

const socketPath = testSocket;
test('real SQL dispatch resumes across workers and commits one Task, Chat and ordered first input', { skip: !socketPath }, async (t) => {
  assert.match(socketPath, /^\/tmp\/.+\.sock$/);
  const admin = await mysql.createConnection({ socketPath, user: 'root' });
  const database = `weacon_dispatch_test_${randomUUID().replaceAll('-', '')}`;
  await admin.query(`CREATE DATABASE ${database} CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`);
  const connection = mysql.createPool({ socketPath, user: 'root', database, timezone: 'Z' });
  const operations = (executor) => ({
    query: async (sql, params) => (await executor.execute(sql, params))[0],
    queryOne: async (sql, params) => (await executor.execute(sql, params))[0][0] ?? null,
    execute: async (sql, params) => (await executor.execute(sql, params))[0],
  });
  const db = operations(connection);
  const rds = { queryWeaconRows: db.query, queryOneWeaconRow: db.queryOne, executeWeacon: db.execute,
    withWeaconTransaction: async (fn) => {
      const conn = await connection.getConnection();
      await conn.beginTransaction();
      try { const result = await fn(operations(conn)); await conn.commit(); return result; }
      catch (error) { await conn.rollback(); throw error; }
      finally { conn.release(); }
    } };
  try {
    for (const sql of [
      'CREATE TABLE weacon_agent_configs (id bigint unsigned PRIMARY KEY, name varchar(64), type varchar(16), team_id bigint, updated_at datetime(3))',
      'CREATE TABLE weacon_action_dispatches (action_id char(36) PRIMARY KEY)',
      `CREATE TABLE weacon_agents (id bigint AUTO_INCREMENT PRIMARY KEY, agent_id varchar(64) UNIQUE, owner_sso_id varchar(128),
        device_type varchar(16) DEFAULT 'devbox', transport_mode varchar(16) DEFAULT 'direct', connection_status varchar(16),
        last_connected_at timestamp NULL, last_report_at timestamp DEFAULT CURRENT_TIMESTAMP)`,
      'CREATE TABLE weacon_requirement_templates (id bigint PRIMARY KEY, team_id bigint)',
      'CREATE TABLE weacon_devbox_team_shares (agent_id varchar(64), team_id bigint)',
      'CREATE TABLE weacon_teams (id bigint PRIMARY KEY, archived_at datetime(3))',
      'CREATE TABLE weacon_team_members (id bigint unsigned AUTO_INCREMENT PRIMARY KEY, team_id bigint, user_id varchar(128), role varchar(16))',
      `CREATE TABLE weacon_tasks (task_id char(36) PRIMARY KEY, owner_sso_id varchar(128), agent_id varchar(64), task_create_action_id char(36),
        status varchar(32), worktree_status varchar(32), setup_status varchar(32), setup_blocking tinyint, setup_error text, archived_at datetime(3), requirement_id bigint)`,
      `CREATE TABLE weacon_task_chats (chat_id char(36) PRIMARY KEY, task_id char(36), owner_sso_id varchar(128), provider varchar(32), session_id varchar(128),
        chat_kind varchar(32) DEFAULT 'agent-chat', parent_chat_id varchar(64), title varchar(255), settings_json json, allow_shared_continue tinyint, last_user_message_at datetime(3))`,
      `CREATE TABLE weacon_chat_message_queue (message_id char(36) PRIMARY KEY, chat_id char(36), status varchar(32), last_error text, payload_json json, completed_at datetime(3))`,
      `CREATE TABLE weacon_chat_creation_links (source_chat_id varchar(64), target_chat_id varchar(64) PRIMARY KEY, creation_kind varchar(24), source_message_id varchar(80), request_key char(64))`,
      `CREATE TABLE weacon_agent_chat_refs (chat_id varchar(64) PRIMARY KEY, input_hash char(64), chat_deleted_at datetime(3), main_chat_id varchar(64), source_message_id varchar(80))`,
      `CREATE TABLE weacon_users (sso_id varchar(128) PRIMARY KEY, name varchar(128), username varchar(128), avatar varchar(255))`,
    ]) await connection.query(sql);
    const migrations = ['081_agent_workspace_dispatch', '086_agent_devbox_grants'].map((file) =>
      readFileSync(new URL(`../module/rds/migrations/${file}.sql`, import.meta.url), 'utf8'));
    for (let attempt = 0; attempt < 2; attempt++) {
      const conn = await connection.getConnection();
      try {
        for (const migration of migrations) {
          for (const sql of migration.split(/;\s*(?:\n|$)/).map((statement) => statement.trim()).filter(Boolean)) await conn.query(sql);
        }
      } finally { conn.release(); }
    }
    await db.execute('ALTER TABLE weacon_agent_task_dispatches ADD COLUMN orchestrator_agent_grant json');
    await db.execute("INSERT INTO weacon_agents (agent_id,owner_sso_id) VALUES ('own','actor'),('shared','peer'),('private','admin')");
    await db.execute("INSERT INTO weacon_devbox_team_shares VALUES ('own',1),('shared',1)");
    await db.execute('INSERT INTO weacon_requirement_templates VALUES (7,1)');
    await db.execute('INSERT INTO weacon_teams VALUES (1,NULL)');
    await db.execute("INSERT INTO weacon_team_members (team_id,user_id,role) VALUES (1,'actor','member'), (1,'admin','admin')");
    await db.execute("INSERT INTO weacon_agent_configs (id, name, type, team_id) VALUES (9,'Fixture','team',1)");
    const issuedActions = [];
    const actor = { ssoId: 'actor', email: 'actor@example.test', username: 'Actor' };
    const config = { globalId: 9, name: 'Fixture', scope: 'team', defaultProvider: 'codex', revision: 1,
      repositoryTemplate: { id: 7, teamId: 1 }, devboxIds: ['shared', 'own'] };
    const { rejectTaskCreateRetry } = groupInitializationLoader({ 'module/rds': rds, 'module/rds/schema': {} })('module/tasks/registry.ts');
    class DevboxAccessError extends Error {}
    const load = groupInitializationLoader({
      'module/rds': rds,
      'module/rds/schema': { agentTaskDispatchSchemaAvailable: async () => true, agentDevboxGrantsSchemaAvailable: async () => true, agentBoundWorkspaceSchemaAvailable: async () => true,
        webAgentWorkspaceSchemaAvailable: async () => true, chatCreationLinksSchemaAvailable: async () => true,
        ensureChatMessageQueueSchema: async () => {} },
      'module/auth/user-settings': {},
      'module/agent-configs/files': { UserAgentConfigError: class extends Error { constructor(message, status) { super(message); this.status = status; } } },
      'module/auth/users': { getUserBySsoId: async () => ({ email: actor.email, username: actor.username }) },
      'module/teams/http': { teamActorIds: (user) => [user.ssoId, user.email] },
      'module/agents/access': { DevboxAccessError,
        canUseDevbox: async id => id !== 'private',
        listAccessibleAgents: async () => [shared, own].map(box => ({ ...box, shared_teams: [{ id: 1 }] })),
        devboxUsePredicate: () => ({ sql: "a.agent_id <> 'private'", params: [] }) },
      'module/agents/registry': { dispatchAction: async (devboxId, action, opts) => {
        if (action.type === 'aiagent-capabilities') return { ok: true, body: { result: { agentChat: 1, agentAssets: 1, taskCreateReconcile: 1, providers: { codex: { available: true } } } } };
        if (action.type === 'repo-list') return { ok: true, body: { result: { repoDetails: [{ ...repo, status: 'ready', remoteUrl: repo.gitUrl }] } } };
        if (action.payload.operation === 'reconcile') return { ok: true, body: { result: { state: issuedActions.length === 1 ? 'unreceived' : 'running' } } };
        issuedActions.push({ devboxId, action, actionId: opts.actionId });
        return { ok: issuedActions.length > 1, status: issuedActions.length > 1 ? 200 : 504 };
      } },
      'module/repository-templates': { resolveRepositoryTemplateRepos: async () => ({ repos: [repo], templateName: 'Template' }) },
      'module/team-repositories': { materializeTeamRepositoryConfigs: async () => [] },
      'module/tasks/agent-chats': { hashAgentChatInput: (input) => {
        return createHash('sha256').update(JSON.stringify(input)).digest('hex');
      }, requireAgentChatSchema: async () => {}, resolveAgentChatTargetMetadata: async (_actor, _target, _selected, tx) => ({
        ...config, agentOnlyDevboxes: await load('module/agent-configs/devbox-grants.ts').readAgentDevboxGrants(config.globalId, tx),
      }), resolveAgentChatBinding: async () => config,
      insertDirectAgentChat: (tx, row) => tx.execute(`INSERT INTO weacon_task_chats (chat_id, task_id, owner_sso_id, provider, settings_json)
        VALUES (?, ?, ?, ?, ?)`, [row.chatId, row.taskId, row.actorSsoId, row.config.defaultProvider, JSON.stringify(row.settings ?? {})]) },
      'module/tasks/app-server': { chatSettings: (value) => value ?? {} },
      'module/tasks/resources': { resolveReadyResources: async () => [] },
      'module/tasks/create-task-chat': { recordTaskChatCreation: async () => {}, canCreateTaskChat: task => !task.archived_at && task.worktree_status === 'ready' },
      'module/tasks/chat-cli-creation': { parseAgentChatRef: (target) => target },
      'module/tasks/chat-cli-operations': {},
      'module/tasks/orchestrator-queue-compat.mjs': { orchestratorQueueReady: () => true },
      'module/team-digital-employees/orchestrator-agent-access': { validateOrchestratorAgentGrant: async () => {} },
      'module/team-digital-employees/orchestrator-access': { OrchestratorAccessError: class extends Error {} },
      'module/tasks/registry': { createTask: (row, tx) => tx.execute(`INSERT INTO weacon_tasks
        VALUES (?, ?, ?, ?, 'creating', 'creating', 'pending', 0, NULL, NULL, ?)`, [row.taskId, row.ownerSsoId, row.agentId, row.taskCreateActionId, row.requirementId ?? null]),
        rejectTaskCreateRetry,
        updateTaskSetupLifecycle: (taskId, stage, payload, write) => {
          assert.equal(stage, 'failed');
          return write("UPDATE weacon_tasks SET status = 'failed', worktree_status = 'failed', setup_error = ? WHERE task_id = ?", [payload.error, taskId]);
        } },
      'module/tasks/chat-message-queue': { drainChatMessageQueue: () => {}, enqueueChatMessageInTransaction: (tx, row) => tx.execute(
        "INSERT INTO weacon_chat_message_queue VALUES (?, ?, 'queued', NULL, ?, NULL)", [row.messageId, row.chat.chat_id, JSON.stringify(row.payload)]) },
    });
    const service = load('module/tasks/agent-task-dispatch.ts');
    const requestId = randomUUID();
    const send = async (command, data = {}, sender = actor) => (await service.executeAgentTaskDispatch(
      service.validateAgentTaskDispatchInput({ operation: 'agent-task-dispatch', agentId: 'source', command, ...(command === 'list' ? {} : { requestId }), ...data }), sender)).body;
    const start = { target: { scope: 'team', agentId: 9, teamId: 1 }, text: 'first' };
    const first = await send('start', start);
    assert.equal(first.requestId, requestId);
    await send('start', start);
    const lookup = () => db.queryOne('SELECT * FROM weacon_agent_task_dispatches WHERE request_id = ?', [requestId]);
    async function until(check) {
      for (let attempt = 0; attempt < 60; attempt++) {
        const result = await check();
        if (result) return result;
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      throw new Error('dispatch transition timed out');
    }
    const selected = await until(async () => { const row = await lookup(); return row.task_id && !row.lease_id && row; });
    assert.equal(selected.devbox_id, 'own');
    await service.runAgentTaskDispatch(selected.id);
    assert.equal(issuedActions.length, 1);
    assert.equal(issuedActions[0].actionId, selected.task_action_id);
    assert.deepEqual(issuedActions[0].action.payload.repos, [{ name: 'app', branch: 'release', targetPath: './src' }]);
    assert.equal((await send('receipt')).status, 'reconciling');
    await service.wakeAgentTaskDispatchForTask(selected.task_id);
    await until(async () => (await send('receipt')).canRetry && !(await lookup()).lease_id);
    assert.equal((await send('receipt')).taskId, selected.task_id);
    await send('retry');
    await until(async () => (await lookup()).status === 'initializing' && !(await lookup()).lease_id);
    assert.equal(issuedActions.length, 2);
    assert.equal(issuedActions[1].action.payload.taskId, selected.task_id);
    assert.notEqual(issuedActions[1].actionId, selected.task_action_id);
    assert.equal(issuedActions[1].action.payload.retry, true);
    await db.execute("UPDATE weacon_tasks SET status = 'preparing', worktree_status = 'ready', setup_blocking = 1, setup_status = 'running' WHERE task_id = ?", [selected.task_id]);
    await service.wakeAgentTaskDispatchForTask(selected.task_id);
    const opened = await until(async () => { const row = await lookup(); return row.chat_id && !row.lease_id && row; });
    assert.equal((await send('list')).items[0].requestId, requestId);
    assert.deepEqual((await send('list', {}, { ...actor, ssoId: 'another-account' })).items, []);
    assert.equal((await db.query('SELECT * FROM weacon_chat_message_queue')).length, 0);
    const part = { partId: randomUUID(), text: 'second' };
    await send('append', part);
    await send('append', part);
    await assert.rejects(send('receipt', {}, { ...actor, ssoId: 'another-account' }), /不存在/);
    await db.execute("UPDATE weacon_tasks SET status = 'ready', setup_status = 'blocking_succeeded' WHERE task_id = ?", [opened.task_id]);
    await service.wakeAgentTaskDispatchForTask(opened.task_id);
    await until(async () => { const row = await lookup(); return row.first_message_id && !row.lease_id && row; });
    await service.wakeAgentTaskDispatchForTask(opened.task_id);
    assert.equal((await db.query('SELECT * FROM weacon_tasks')).length, 1);
    assert.equal((await db.query('SELECT * FROM weacon_task_chats')).length, 1);
    const messages = await db.query('SELECT * FROM weacon_chat_message_queue');
    assert.equal(messages.length, 1);
    const queued = messages[0].payload_json;
    assert.equal((typeof queued === 'string' ? JSON.parse(queued) : queued).text, 'first\n\nsecond');
    assert.equal((await send('receipt')).chatId, opened.chat_id);
    await send('append', part);
    await assert.rejects(send('append', { partId: randomUUID(), text: 'after first input' }), /首轮输入已提交/);
    await db.execute("DELETE FROM weacon_devbox_team_shares WHERE agent_id = 'own'");
    await assert.rejects(service.validateAgentTaskFirstTurn(opened.id, opened.chat_id, messages[0].message_id), /已失去/);

    const existingTask = randomUUID();
    await db.execute(`INSERT INTO weacon_tasks VALUES (?, 'peer', 'shared', NULL, 'ready', 'ready', 'succeeded', 0, NULL, NULL, NULL)`, [existingTask]);
    config.boundWorkspace = { devboxId: 'shared', taskId: existingTask };
    config.repositoryTemplate = null;
    config.devboxIds = [];
    const firstBoundRequest = randomUUID();
    const secondBoundRequest = randomUUID();
    const launch = (id, text) => send('start', { requestId: id, target: start.target, text });
    await Promise.all([launch(firstBoundRequest, 'one'), launch(firstBoundRequest, 'one'), launch(secondBoundRequest, 'two')]);
    const bound = await until(async () => {
      const items = await db.query('SELECT chat_id, first_message_id, task_id FROM weacon_agent_task_dispatches WHERE bound_task_id = ?', [existingTask]);
      return items.length === 2 && items.every((item) => item.first_message_id) ? items : null;
    });
    assert.deepEqual(bound.map((item) => item.task_id), [null, null]);
    assert.equal(new Set(bound.map((item) => item.chat_id)).size, 2);
    assert.equal((await db.query('SELECT * FROM weacon_tasks')).length, 2);
    assert.equal(issuedActions.length, 2, 'bound dispatch never sends task-create');
    assert.equal((await send('receipt', { requestId: firstBoundRequest })).taskId, existingTask);
    assert.equal((await db.query('SELECT * FROM weacon_task_chats WHERE task_id = ? AND owner_sso_id = ?', [existingTask, actor.ssoId])).length, 2);

    const { dispatchWebAgentWorkspace, listWebAgentWorkspaceDispatches } = load('module/tasks/agent-workspace-mention.ts');
    const source = await db.queryOne('SELECT * FROM weacon_task_chats WHERE chat_id = ?', [bound[0].chat_id]);
    const sourceTask = await db.queryOne('SELECT * FROM weacon_tasks WHERE task_id = ?', [existingTask]);
    const web = { actor, chat: source, task: sourceTask, selectedTeam: true,
      mentions: [{ kind: 'agent', agentScope: 'team', teamId: 1, agentConfigId: 9, token: '@agent:team:1:9' }], resourceIds: [],
      text: '@agent:team:1:9 inspect the repository' };
    const boundWeb = { ...web, messageId: randomUUID() };
    const [request] = await dispatchWebAgentWorkspace(boundWeb);
    assert.deepEqual(await dispatchWebAgentWorkspace(boundWeb), [request]);
    const readyDispatch = async (requestId) => until(async () => {
      const row = await db.queryOne('SELECT * FROM weacon_agent_task_dispatches WHERE request_id = ?', [requestId]);
      return row.first_message_id && !row.lease_id && row;
    });
    const readyBound = await readyDispatch(request.requestId);
    assert.equal(readyBound.bound_task_id, existingTask);
    assert.equal(await db.queryOne('SELECT parent_chat_id FROM weacon_task_chats WHERE chat_id = ?', [readyBound.chat_id]).then((row) => row.parent_chat_id), null);
    const readEdge = (chatId) => db.queryOne('SELECT * FROM weacon_chat_creation_links WHERE target_chat_id = ?', [chatId]);
    assert.deepEqual(await readEdge(readyBound.chat_id), { source_chat_id: source.chat_id, target_chat_id: readyBound.chat_id,
      creation_kind: 'agent_workspace_mention', source_message_id: boundWeb.messageId, request_key: null });
    assert.equal((await listWebAgentWorkspaceDispatches(source.chat_id, actor))[0].chatId, readyBound.chat_id);

    config.boundWorkspace = null;
    config.repositoryTemplate = { id: 7, teamId: 1 };
    config.devboxIds = ['shared'];
    const [newRequest] = await dispatchWebAgentWorkspace({ ...web, messageId: randomUUID() });
    const newTask = await until(async () => {
      const row = await db.queryOne('SELECT * FROM weacon_agent_task_dispatches WHERE request_id = ?', [newRequest.requestId]);
      return row.task_id && !row.lease_id && row;
    });
    assert.notEqual(newTask.task_id, existingTask);
    await service.runAgentTaskDispatch(newTask.id);
    assert.equal(issuedActions.at(-1).devboxId, 'shared');
    await db.execute("UPDATE weacon_tasks SET status = 'ready', worktree_status = 'ready', setup_status = 'succeeded' WHERE task_id = ?", [newTask.task_id]);
    await service.wakeAgentTaskDispatchForTask(newTask.task_id);
    const readyNew = await readyDispatch(newRequest.requestId);
    assert.equal((await readEdge(readyNew.chat_id)).source_chat_id, source.chat_id);
    assert.equal((await listWebAgentWorkspaceDispatches(source.chat_id, actor)).length, 2);

    const sharedChatId = randomUUID();
    await db.execute(`INSERT INTO weacon_task_chats (chat_id, task_id, owner_sso_id, provider, chat_kind)
      VALUES (?, ?, 'peer', 'codex', 'task-chat')`, [sharedChatId, existingTask]);
    const sharedChat = await db.queryOne('SELECT * FROM weacon_task_chats WHERE chat_id = ?', [sharedChatId]);
    const setSharing = (allowed) => db.execute('UPDATE weacon_task_chats SET allow_shared_continue = ? WHERE chat_id = ?', [allowed, sharedChatId]);
    const readTask = (taskId) => db.queryOne('SELECT * FROM weacon_tasks WHERE task_id = ?', [taskId]);
    const readDispatch = (id) => db.queryOne('SELECT * FROM weacon_agent_task_dispatches WHERE id = ?', [id]);
    async function reserveSharedDispatch() {
      await setSharing(true);
      const [{ requestId }] = await dispatchWebAgentWorkspace({ ...web, chat: sharedChat, sharedContinue: true, messageId: randomUUID() });
      const reserved = await until(async () => {
        const row = await db.queryOne('SELECT * FROM weacon_agent_task_dispatches WHERE request_id = ?', [requestId]);
        return row.status === 'creating' && !row.lease_id && row;
      });
      await setSharing(false);
      return reserved;
    }

    await t.test('revoked sharing fails the reserved Task atomically and checks access on retry', async () => {
      const reserved = await reserveSharedDispatch();
      const actionCount = issuedActions.length;
      await service.runAgentTaskDispatch(reserved.id);
      const failed = await readDispatch(reserved.id);
      const task = await readTask(reserved.task_id);
      assert.equal(issuedActions.length, actionCount);
      assert.equal(failed.status, 'failed');
      assert.equal(task.status, 'failed');
      assert.equal(task.worktree_status, 'failed');
      assert.equal(task.setup_status, 'skipped');
      assert.match(failed.error, /无权发起派发/);
      assert.equal(task.setup_error, failed.error);
      assert.equal((await send('receipt', { requestId: reserved.request_id })).canRetry, true);
      await assert.rejects(send('retry', { requestId: reserved.request_id }), /无权发起派发/);
      assert.equal((await readTask(task.task_id)).task_create_action_id, reserved.task_action_id);

      await setSharing(true);
      await send('retry', { requestId: reserved.request_id });
      await until(async () => { const row = await readDispatch(reserved.id); return row.status === 'initializing' && !row.lease_id; });
      assert.equal(issuedActions.length, actionCount + 1);
      assert.equal(issuedActions.at(-1).action.payload.taskId, task.task_id);
      assert.notEqual(issuedActions.at(-1).actionId, reserved.task_action_id);
    });

    await t.test('a legacy creating job with an issued action still reconciles the Task after sharing is revoked', async () => {
      const reserved = await reserveSharedDispatch();
      await db.execute('INSERT INTO weacon_action_dispatches VALUES (?)', [reserved.task_action_id]);
      const actionCount = issuedActions.length;
      await service.runAgentTaskDispatch(reserved.id);
      assert.equal((await readDispatch(reserved.id)).status, 'initializing');
      assert.equal((await readTask(reserved.task_id)).worktree_status, 'creating');

      await db.execute("UPDATE weacon_tasks SET status = 'ready', worktree_status = 'ready', setup_status = 'succeeded' WHERE task_id = ?", [reserved.task_id]);
      await service.wakeAgentTaskDispatchForTask(reserved.task_id);
      const failed = await until(async () => { const row = await readDispatch(reserved.id); return row.status === 'failed' && !row.lease_id && row; });
      assert.equal(issuedActions.length, actionCount);
      assert.equal(failed.chat_id, null);
      assert.equal((await readTask(reserved.task_id)).status, 'ready');
    });

    await t.test('a planned shared DevBox overrides owner preference and an offline choice never falls back', async () => {
      await db.execute("INSERT INTO weacon_devbox_team_shares VALUES ('own',1)");
      config.devboxIds = ['own', 'shared'];
      async function reservePinned(requirementId, teamId = 1, explicit = true) {
        const input = { ...start, agentId: 'source', requestId: randomUUID() };
        const { row } = await service.reserveAgentTaskDispatch(input, actor, config, 'a'.repeat(64), undefined, undefined,
          { ownerSsoId: actor.ssoId, configId: 9, source: { teamId }, requirementId,
            approvalDevice: { devboxId: 'shared', ownerSsoId: 'other' }, device: explicit ? { devboxId: 'shared' } : undefined });
        await service.runAgentTaskDispatch(row.id);
        return readDispatch(row.id);
      }
      const pinned = await reservePinned();
      assert.equal(pinned.status, 'creating');
      assert.equal(pinned.devbox_id, 'shared');
      assert.equal((await readTask(pinned.task_id)).requirement_id, null);
      const automatic = await reservePinned(75, 1, false);
      assert.equal(automatic.devbox_id, 'shared');
      assert.equal(automatic.actor_sso_id, actor.ssoId);
      const linked = await reservePinned(75);
      assert.equal((await readTask(linked.task_id)).requirement_id, 75);
      const crossTeam = await reservePinned(75, 2);
      assert.equal(crossTeam.status, 'failed');
      assert.equal(crossTeam.task_id, null);
      const before = issuedActions.length;
      await db.execute('UPDATE weacon_tasks SET requirement_id = NULL WHERE task_id = ?', [linked.task_id]);
      await service.runAgentTaskDispatch(linked.id);
      assert.equal(issuedActions.length, before);
      assert.equal((await readDispatch(linked.id)).status, 'failed');
      shared.status = 'offline';
      try {
        const offline = await reservePinned(undefined, 1, false);
        assert.equal(offline.status, 'failed');
        assert.equal(offline.task_id, null);
      } finally { shared.status = 'online'; }
    });

    await t.test('a member dispatches via an Agent-only grant, with live checks on retries, receipts and first turn', async () => {
      const { writeDispatchSettings } = load('module/agent-configs/dispatch-settings.ts');
      const save = (fields) => rds.withWeaconTransaction(async tx => {
        await writeDispatchSettings(tx, { ssoId: 'admin', email: 'admin@example.test' }, { type: 'team', teamId: 1 }, 9, fields);
        Object.assign(config, fields);
      });
      await save({ devboxIds: ['private'] });
      const [{ requestId: id }] = await dispatchWebAgentWorkspace({ ...web, messageId: randomUUID() });
      const selected = await until(async () => {
        const row = await db.queryOne('SELECT * FROM weacon_agent_task_dispatches WHERE request_id = ?', [id]);
        return row.task_id && !row.lease_id && row;
      });
      assert.equal(selected.devbox_id, 'private');
      assert.equal((await readTask(selected.task_id)).owner_sso_id, actor.ssoId);
      await service.runAgentTaskDispatch(selected.id);
      assert.equal(issuedActions.at(-1).devboxId, 'private');
      await db.execute("UPDATE weacon_tasks SET status = 'ready', worktree_status = 'ready', setup_status = 'succeeded' WHERE task_id = ?", [selected.task_id]);
      await service.wakeAgentTaskDispatchForTask(selected.task_id);
      const first = await readyDispatch(id);
      const validate = row => service.validateAgentTaskFirstTurn(row.id, row.chat_id, row.first_message_id);
      await validate(first);
      assert.equal((await send('receipt', { requestId: id })).chatId, first.chat_id);
      assert.ok((await send('list')).items.some(item => item.requestId === id));
      await db.execute("UPDATE weacon_team_members SET role = 'observer' WHERE user_id = 'actor'");
      await assert.rejects(validate(first), /已失去/);
      await assert.rejects(send('receipt', { requestId: id }), DevboxAccessError);
      await db.execute("UPDATE weacon_team_members SET role = 'member' WHERE user_id = 'actor'");
      await db.execute("UPDATE weacon_agents SET owner_sso_id = 'different' WHERE agent_id = 'private'");
      await assert.rejects(validate(first), /已失去/);
      await db.execute("UPDATE weacon_agents SET owner_sso_id = 'admin' WHERE agent_id = 'private'");
      const pendingId = randomUUID();
      await launch(pendingId, 'pending private task');
      const reserved = await until(async () => {
        const row = await db.queryOne('SELECT * FROM weacon_agent_task_dispatches WHERE request_id = ?', [pendingId]);
        return row.status === 'creating' && !row.lease_id && row;
      });
      const beforeRevocation = issuedActions.length;
      await save({ devboxIds: [] });
      await service.runAgentTaskDispatch(reserved.id);
      assert.equal(issuedActions.length, beforeRevocation);
      assert.equal((await readDispatch(reserved.id)).status, 'failed');
      assert.equal((await readTask(reserved.task_id)).worktree_status, 'failed');
      await assert.rejects(send('retry', { requestId: pendingId }), /配置 Repo 模板和 DevBox 列表/);
      await assert.rejects(validate(first), /配置 Repo 模板和 DevBox 列表/);
      await assert.rejects(send('receipt', { requestId: id }), DevboxAccessError);
      assert.ok(!(await send('list')).items.some(item => item.requestId === id));

      const taskId = randomUUID();
      await db.execute(`INSERT INTO weacon_tasks VALUES (?, 'admin', 'private', NULL, 'ready', 'ready', 'succeeded', 0, NULL, NULL, NULL)`, [taskId]);
      await save({ boundWorkspace: { taskId, devboxId: 'private' } });
      const requestId = randomUUID(), count = issuedActions.length;
      await launch(requestId, 'bound');
      const bound = await readyDispatch(requestId);
      assert.equal(bound.bound_task_id, taskId);
      assert.equal(issuedActions.length, count);
      await validate(bound);
      assert.equal((await send('receipt', { requestId })).chatId, bound.chat_id);
      await save({ boundWorkspace: null });
      await assert.rejects(validate(bound), /绑定的工作区已变更/);
      await assert.rejects(send('receipt', { requestId }), DevboxAccessError);
    });
  } finally {
    await connection.end();
    await admin.query(`DROP DATABASE ${database}`);
    await admin.end();
  }
});
