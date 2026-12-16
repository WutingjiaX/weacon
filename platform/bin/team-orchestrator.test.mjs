import { testSocket } from './test-socket.mjs';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import mysql from 'mysql2/promise';
import { load as loadModule } from './digital-employee-fixture.mjs';
import { groupInitializationLoader } from './group-initialization-test-loader.mjs';
import { orchestratorQueueReady, ORCHESTRATOR_QUEUE_PROTOCOL } from '../module/tasks/orchestrator-queue-compat.mjs';

const socketPath = testSocket;
const admin = { ssoId: 'admin@example.test', email: 'admin@example.test', username: 'Admin' };
const worker = { ssoId: 'worker@example.test', email: 'worker@example.test', username: 'Worker' };
const sourceBox = 'source-box';
const workerBox = 'worker-box';
const task = 'source-task';
const workerTask = 'worker-task';

test('Agent and DevBox share requests are mutually exclusive and validate IDs', async () => {
  const calls = [];
  const agents = [];
  const errors = loadModule('module/teams/errors.ts');
  const http = loadModule('module/teams/http.ts', { './errors': errors, 'next/server': { NextResponse: Response } });
  const route = loadModule('app/api/teams/[teamId]/digital-employees/route.ts', {
    'next/server': { NextResponse: Response },
    '@/module/teams/errors': errors,
    '@/module/teams/http': { ...http, currentTeamIdentity: () => admin },
    '@/module/team-digital-employees/orchestrator-agent-access': {
      setDigitalEmployeeAgentShare: async (...args) => { agents.push(args); return { shared: [], options: [] }; },
    },
    '@/module/team-digital-employees/service': {
      setDevboxSharedWithDigitalEmployees: async (...args) => { calls.push(args); return []; },
    },
  });
  const context = { params: { teamId: '1' } };
  const url = 'https://example.test/api/teams/1/digital-employees';
  const post = body => route.POST(new Request(url, { method: 'POST', body: JSON.stringify(body) }), context);
  const remove = params => route.DELETE(new Request(url + '?' + params, { method: 'DELETE' }), context);
  for (const response of [await post({ agentConfigId: '101' }), await remove('agentConfigId=0'),
    await post({ agentConfigId: 1.5 }), await remove('agentConfigId=1e2'), await remove('agentConfigId=1&agentConfigId=2'),
    await post({ agentConfigId: 101, devboxId: sourceBox }), await remove('agentConfigId=101&devboxId=source-box')]) {
    assert.equal(response.status, 400);
  }
  for (const response of [await post({ agentConfigId: 101 }), await remove('agentConfigId=101')]) {
    assert.equal(response.status, 200);
    assert.deepEqual((await response.json()).agentShares, { shared: [], options: [] });
  }
  assert.deepEqual(calls, []);
  assert.equal((await post({ devboxId: sourceBox })).status, 200);
  assert.equal((await remove('devboxId=source-box')).status, 200);
  assert.deepEqual(calls, [[1, admin, sourceBox, true], [1, admin, sourceBox, false]]);
  assert.deepEqual(agents, [[1, admin, 101, true], [1, admin, 101, false]]);
});

test('managed release admission waits for legacy queue workers and closes during rollback', (t) => {
  const directory = mkdtempSync(path.join(tmpdir(), 'weacon-orch-rollout-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const stateFile = path.join(directory, 'state.json');
  const env = { WEACON_RELEASE_ID: 'new', WEACON_PLATFORM_RUNTIME_STATE: stateFile };
  const next = { id: 'new', pid: 11, orchestratorQueueProtocol: ORCHESTRATOR_QUEUE_PROTOCOL };
  const old = { id: 'old', pid: 22, orchestratorQueueProtocol: ORCHESTRATOR_QUEUE_PROTOCOL - 1 };
  const write = state => writeFileSync(stateFile, JSON.stringify(state));
  const isAlive = pid => pid === 22;
  write({ live: old, candidate: next });
  assert.equal(orchestratorQueueReady(env, isAlive), false);
  write({ live: next, previous: old });
  assert.equal(orchestratorQueueReady(env, isAlive), false);
  assert.equal(orchestratorQueueReady(env, () => false), true);
  write({ live: next, previous: { ...old, pid: null }, retained: [old] });
  assert.equal(orchestratorQueueReady(env, isAlive), false);
  write({ live: next, orchestratorQueueBlocked: true });
  assert.equal(orchestratorQueueReady(env, () => false), false);
  assert.equal(orchestratorQueueReady({ WEACON_DATABASE_MODE: 'local' }), true);
  assert.equal(orchestratorQueueReady({ WEACON_DATABASE_MODE: 'rds' }), false);
});

test('Orchestrator shares DevBox authority across hosted Chats and fences cross-device operations', { skip: !socketPath }, async (t) => {
  assert.match(socketPath, /^\/tmp\/.+\.sock$/, 'use an isolated local SQL server');
  const database = 'weacon_orch_test_' + randomUUID().replaceAll('-', '');
  const connection = await mysql.createConnection({ socketPath, user: 'root', multipleStatements: true });
  await connection.query(`CREATE DATABASE ${database} CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`);
  await connection.query(`USE ${database}`);
  t.after(async () => {
    await connection.query(`DROP DATABASE IF EXISTS ${database}`);
    await connection.end();
  });
  const query = async (sql, params = []) => (await connection.execute(sql, params))[0];
  const queryOne = async (...args) => (await query(...args))[0] ?? null;
  const execute = query;
  const withWeaconTransaction = async (fn) => {
    await connection.beginTransaction();
    try {
      const result = await fn({ query, queryOne, execute });
      await connection.commit();
      return result;
    } catch (error) { await connection.rollback(); throw error; }
  };
  const migrate = async (version) => {
    const sql = readFileSync(new URL(`../module/rds/migrations/${version}.sql`, import.meta.url), 'utf8');
    await connection.query(sql);
    await query('INSERT INTO weacon_schema_migrations (version, name, checksum) VALUES (?, ?, ?)',
      [version.slice(0, 3), version, createHash('sha256').update(sql).digest('hex')]);
  };
  await migrate('001_weacon_schema');
  await connection.query(`
    ALTER TABLE weacon_requirements ADD COLUMN deleted_at datetime(3);
    ALTER TABLE weacon_agents ADD COLUMN device_type varchar(16) DEFAULT 'devbox',
      ADD COLUMN transport_mode varchar(16) DEFAULT 'direct', ADD COLUMN connection_status varchar(16),
      ADD COLUMN last_connected_at timestamp NULL;
    ALTER TABLE weacon_tasks ADD COLUMN workspace_kind varchar(16) DEFAULT 'task',
      ADD COLUMN worktree_status varchar(16) DEFAULT 'ready', ADD COLUMN archived_at datetime(3) NULL;
    ALTER TABLE weacon_task_chats ADD COLUMN chat_kind varchar(16) DEFAULT 'task-chat';
  `);
  await migrate('049_task_pinning');
  await migrate('063_chat_sharing');
  await migrate('079_team_digital_employees_and_orchestrator');
  await connection.query(readFileSync(new URL('../module/rds/migrations/079_team_digital_employees_and_orchestrator.sql', import.meta.url), 'utf8'));
  await connection.query('CREATE TABLE weacon_devbox_team_shares (agent_id varchar(64) NOT NULL, team_id bigint unsigned NOT NULL)');
  await query("INSERT INTO weacon_teams (id, name, created_by) VALUES (1, 'One', ?), (2, 'Two', ?)", [admin.ssoId, admin.ssoId]);
  await query("INSERT INTO weacon_team_members (id,team_id,user_id,role) VALUES (1,1,?,'admin'),(2,1,?,'observer'),(3,2,?,'admin')",
    [admin.ssoId, worker.ssoId, admin.ssoId]);
  await query('INSERT INTO weacon_users (sso_id,email) VALUES (?,?),(?,?)', [admin.ssoId, admin.email, worker.ssoId, worker.email]);
  await query("INSERT INTO weacon_agents (id,agent_id,owner_sso_id,ip,port) VALUES (11,?,?,'127.0.0.1',9),(12,?,?,'127.0.0.1',9)",
    [sourceBox, admin.ssoId, workerBox, worker.ssoId]);
  await query("INSERT INTO weacon_tasks (task_id,agent_id,owner_sso_id,name,repos,status) VALUES (?,?,?,'Source','[]','ready'),(?,?,?,'Worker','[]','ready'),('other-task',?,?,'Other','[]','ready')",
    [task, sourceBox, admin.ssoId, workerTask, workerBox, worker.ssoId, sourceBox, admin.ssoId]);
  await query(`INSERT INTO weacon_tasks (task_id,agent_id,owner_sso_id,name,repos,status,workspace_kind)
    VALUES ('feature-workspace',?,?,'Feature','[]','ready','feature'), ('local-workspace',?,?,'Local','[]','ready','local')`,
  [sourceBox, admin.ssoId, sourceBox, admin.ssoId]);
  await query(`INSERT INTO weacon_team_digital_employee_configs
    (team_id,slot,devbox_id,devbox_owner_sso_id,task_id,ai_agent_provider,team_agent_id,orchestrator_revision)
    VALUES (1,0,11,?,?,'codex',1,?), (2,0,11,?,'other-task','codex',1,?)`,
  [admin.ssoId, task, randomUUID(), admin.ssoId, randomUUID()]);
  await query(`INSERT INTO weacon_team_digital_employee_configs
    (team_id,slot,devbox_id,devbox_owner_sso_id,shared_by_member_id) VALUES (1,12,12,?,2)`, [worker.ssoId]);
  const turns = [
    { chatId: 'source-chat-one', taskId: task, provider: 'codex', actionId: 'turn-1', messageId: 'message-1' },
    { chatId: 'source-chat-two', taskId: task, provider: 'claude-code', actionId: 'turn-2', messageId: 'message-2' },
    { chatId: 'other-task-chat', taskId: 'other-task', provider: 'codex', actionId: 'turn-3', messageId: 'message-3' },
    { chatId: 'temporary-source', taskId: task, provider: 'codex', actionId: 'turn-4', messageId: 'message-4' },
    { chatId: 'feature-source', taskId: 'feature-workspace', provider: 'codex', actionId: 'turn-5', messageId: 'message-5' },
    { chatId: 'local-source', taskId: 'local-workspace', provider: 'codex', actionId: 'turn-6', messageId: 'message-6' },
    { chatId: 'unconfigured-source', taskId: workerTask, provider: 'codex', actionId: 'turn-7', messageId: 'message-7' },
  ];
  for (const turn of turns) {
    await query('INSERT INTO weacon_task_chats (chat_id,task_id,owner_sso_id,provider) VALUES (?,?,?,?)',
      [turn.chatId, turn.taskId, admin.ssoId, turn.provider]);
    await query("INSERT INTO weacon_chat_message_attributions (chat_id,message_id,actor_sso_id,source,action_id,payload_hash) VALUES (?,?,?,'web',?,'hash')",
      [turn.chatId, turn.messageId, admin.ssoId, turn.actionId]);
  }
  await query("UPDATE weacon_task_chats SET chat_kind = 'temporary-chat' WHERE chat_id = 'temporary-source'");
  await query("UPDATE weacon_task_chats SET chat_kind = 'feature-chat' WHERE chat_id = 'feature-source'");
  await query("UPDATE weacon_task_chats SET chat_kind = 'local-chat' WHERE chat_id = 'local-source'");
  const peer = { ssoId: 'peer@example.test', email: 'peer@example.test', username: 'Peer' };
  const peerTurn = { chatId: 'peer-chat', taskId: task, provider: 'codex', actionId: 'peer-turn', messageId: 'peer-message' };
  await query('INSERT INTO weacon_users (sso_id,email) VALUES (?,?)', [peer.ssoId, peer.email]);
  await query("INSERT INTO weacon_team_members (id,team_id,user_id,role) VALUES (7,1,?,'admin')", [peer.email]);
  await query('INSERT INTO weacon_devbox_team_shares (agent_id,team_id) VALUES (?,1)', [sourceBox]);
  await query('INSERT INTO weacon_task_chats (chat_id,task_id,owner_sso_id,provider) VALUES (?,?,?,?)',
    [peerTurn.chatId, task, peer.ssoId, peerTurn.provider]);
  await query("INSERT INTO weacon_chat_message_attributions (chat_id,message_id,actor_sso_id,source,action_id,payload_hash) VALUES (?,?,?,'web',?,'hash')",
    [peerTurn.chatId, peerTurn.messageId, peer.ssoId, peerTurn.actionId]);
  const rds = { queryWeaconRows: query, queryOneWeaconRow: queryOne, withWeaconTransaction, executeWeacon: execute };
  const { createTask, rejectTaskCreateRetry } = groupInitializationLoader({
    'module/rds': rds, 'module/rds/schema': { isTaskCreateRetrySchemaReady: async () => true },
  })('module/tasks/registry.ts');
  const dispatches = [];
  let manifest = 'builder';
  const snapshotSha = 'a'.repeat(64);
  let delegated;
  const approvalCards = [];
  const updates = [];
  const trackedPushes = [];
  const sends = [];
  const scheduledAgentDispatches = [];
  let agentDispatch;
  let teamBoxes = [workerBox];
  let ledger;
  const load = groupInitializationLoader({
    'module/rds': rds, 'module/rds/index': rds,
    'module/analytics/bot-links': {
      publicApprovalUrl: id => `https://weacon.example.test/custom/approvals?approval=${id}`,
      createTrackedBotLink: (input) => ({ ...input, url: `https://weacon.example.test/custom/api/analytics/bot-click?t=${input.idempotencyKey}` }),
      publicBotRequirementUrl: id => `https://weacon.example.test/custom/requirements?requirement=${id}&view=work`,
      recordBotPushSent: async (push) => { trackedPushes.push(push); },
    },
    'module/teams/http': { teamActorIds: (actor) => [...new Set([actor.email, actor.ssoId])] },
    'module/tasks/orchestrator-queue-compat.mjs': { orchestratorQueueReady: () => true },
    'module/tasks/agent-task-dispatch': {
      chooseNewDispatchWorkspace: (...args) => agentDispatch.chooseNewDispatchWorkspace(...args),
      newWorkspaceConfig: (...args) => agentDispatch.newWorkspaceConfig(...args),
      resolveDispatchConfig: (...args) => agentDispatch.resolveDispatchConfig(...args),
      reserveAgentTaskDispatch: (...args) => agentDispatch.reserveAgentTaskDispatch(...args),
      readOrchestratorAgentDispatch: (...args) => agentDispatch.readOrchestratorAgentDispatch(...args),
      wakeAgentTaskDispatch: (id) => scheduledAgentDispatches.push(id),
    },
    'module/tasks/chat-message-queue': {
      drainChatMessageQueue: () => {},
      enqueueChatMessageInTransaction: (tx, row) => tx.execute(`INSERT INTO weacon_chat_message_queue
        (message_id, action_id, chat_id, task_id, owner_sso_id, prompt_text, payload_json) VALUES (?,?,?,?,?,?,?)`,
      [row.messageId, row.actionId, row.chat.chat_id, row.chat.task_id, row.ownerSsoId, row.payload.text, JSON.stringify(row.payload)]),
    },
    'module/tasks/agent-chats': {
      hashAgentChatInput: (input) => createHash('sha256').update(JSON.stringify(input)).digest('hex'),
      resolveAgentChatTargetMetadata: async (actor, target, _selected, tx) => {
        assert.equal(actor.ssoId, worker.ssoId);
        assert.equal(target.scope, target.agentId === 104 ? 'personal' : 'team');
        assert.equal(target.teamId, target.scope === 'personal' ? undefined : 1);
        assert.ok([11, 102, 104].includes(target.agentId));
        const globalId = target.agentId === 11 ? 101 : target.agentId;
        return { scope: target.scope, globalId, name: 'Build assistant', defaultProvider: 'codex',
          agentOnlyDevboxes: await load('module/agent-configs/devbox-grants.ts').readAgentDevboxGrants(globalId, tx),
          ...(target.agentId === 102 ? { devboxIds: teamBoxes, repositoryTemplate: { id: 1, teamId: 1 } }
            : { boundWorkspace: { devboxId: workerBox, taskId: workerTask } }) };
      },
      insertDirectAgentChat: (tx, input) => tx.execute(
        "INSERT INTO weacon_task_chats (chat_id, task_id, owner_sso_id, provider, chat_kind) VALUES (?,?,?,?,'agent-chat')",
        [input.chatId, input.taskId, input.actorSsoId, input.config.defaultProvider]),
    },
    'module/repository-templates': { resolveRepositoryTemplateRepos: async () => ({ templateName: 'App',
      repos: [{ name: 'app', gitUrl: 'https://example.test/app.git', branch: 'main', targetPath: './app' }] }) },
    'module/team-repositories': { materializeTeamRepositoryConfigs: async () => [] },
    'module/agents/access': {
      devboxUsePredicate: (...args) => load('module/agents/access.ts').devboxUsePredicate(...args),
      listAccessibleAgents: async () => (await query('SELECT agent_id FROM weacon_devbox_team_shares WHERE team_id = 1'))
        .map(({ agent_id }) => ({ agent_id, status: 'online', access_role: agent_id === workerBox ? 'owner' : 'shared',
          shared_teams: [{ id: 1 }] })),
    },
    'module/auth/users': { getUserBySsoId: async (ssoId) => ({ sso_id: ssoId, email: ssoId, username: ssoId }) },
    'module/lark/config': { requireLarkCallbackConfig: () => ({ verificationToken: 'test' }) },
    'module/lark/users': { resolveOpenIdByEmail: async (email) => {
      if (email === peer.email) return 'ou_peer';
      assert.equal(email, worker.email);
      return 'ou_worker';
    } },
    'module/lark/messages': { updateCardMessage: async (messageId, card) => updates.push({ messageId, card }), sendCardMessage: async (openId, card, key) => {
      assert.ok(['ou_worker', 'ou_peer'].includes(openId));
      const messageId = `om_${key}`;
      approvalCards.push({ messageId, card, key, openId });
      return messageId;
    } },
    'module/agents/registry': { dispatchAction: async (id, action) => {
      dispatches.push({ id, ...action });
      let result = {};
      if (action.type === 'aiagent-capabilities') {
        result = { agentChat: 1, agentAssets: 1, taskCreateReconcile: 1, providers: { codex: { available: true } } };
      } else if (action.type === 'repo-list') {
        result = { repoDetails: [{ name: 'app', status: 'ready', remoteUrl: 'https://example.test/app.git' }] };
      } else if (action.type === 'file-read') {
        result = manifest === null ? { exists: false, kind: 'missing' }
          : { exists: true, kind: 'file', size: Buffer.byteLength(manifest), eof: true, dataBase64: Buffer.from(manifest).toString('base64') };
      } else if (action.type === 'chat-session-transfer') {
        result = { ...action.payload, status: 'ready', sha256: snapshotSha };
      } else if (action.type === 'chat-search') {
        result = action.payload.probe ? { grepVersion: 1 } : {
          grepVersion: 1, snapshotId: action.payload.exportId, sha256: snapshotSha,
          ...(action.payload.offset === 0
            ? { hasMore: true, nextOffset: 100, nextRecord: 6, hits: [] }
            : { hasMore: false, hits: [{ role: 'assistant', snippet: 'later hit' }] }),
        };
      }
      return { ok: true, status: 200, body: { ok: true, result } };
    } },
    'module/tasks/registry': { createTask, rejectTaskCreateRetry, getChatForOperator: async (sso, id) => sso === worker.ssoId
      ? queryOne('SELECT task_id FROM weacon_task_chats WHERE chat_id = ?', [id]) : null, createChat: async (chat, tx) => tx.execute(
      'INSERT INTO weacon_task_chats (chat_id,task_id,owner_sso_id,provider,title) VALUES (?,?,?,?,?)',
      [chat.chatId, chat.taskId, chat.ownerSsoId, chat.provider, chat.title ?? null],
    ) },
    'module/analytics/events': { analyticsEventId: () => 'fixture', recordAnalyticsBestEffort: async () => {} },
    'module/tasks/chat-cli-creation': { requireTaskChatProvider: async (id, provider) => {
      assert.equal(id, workerBox);
      assert.equal(provider, 'codex');
    } },
    'module/tasks/chat-cli-operations': {
      validateChatCliInput: value => value,
      executeChatCliOperation: async (input, actor, source, grant) => {
        if (input.operation === 'receipt') return ledger.chatOperationReceipt(
          await ledger.getChatOperationRequest(actor.ssoId, input.requestId));
        const { row } = await ledger.reserveChatOperationRequest({
          actorSsoId: actor.ssoId, requestId: input.requestId, agentId: input.agentId, chatId: input.chatId,
          operation: 'send', inputHash: ledger.chatOperationInputHash(input, source.teamId), orchestratorTeamId: source.teamId,
          approvedOrchestratorSend: Boolean(grant),
        });
        if (!await ledger.claimApprovedSend(row, true)) return ledger.chatOperationReceipt(row);
        delegated = { input, actor, source, grant };
        sends.push(input);
        return ledger.finishChatOperationRequest(row, { statusCode: 202, body: {
          ok: true, status: 'queued', requestId: input.requestId, chatId: input.chatId,
        } });
      },
    },
  });
  ledger = load('module/tasks/chat-operation-requests.ts');
  const access = load('module/team-digital-employees/orchestrator-access.ts');

  assert.equal(await access.orchestratorTurnAllowed(sourceBox), true);
  assert.equal(await access.orchestratorTurnAllowed(workerBox), false);
  const first = await access.authorizeOrchestratorSource(1, sourceBox, admin.ssoId, turns[0]);
  const second = await access.authorizeOrchestratorSource(1, sourceBox, admin.ssoId, turns[1]);
  const otherTask = await access.authorizeOrchestratorSource(1, sourceBox, admin.ssoId, turns[2]);
  const feature = await access.authorizeOrchestratorSource(1, sourceBox, admin.ssoId, turns[4]);
  const host = await access.authorizeOrchestratorHost(1, sourceBox, admin.ssoId);
  assert.equal(host.chatId, undefined);
  await assert.rejects(access.authorizeOrchestratorHost(1, sourceBox, worker.ssoId), { status: 403 });
  await assert.rejects(access.authorizeOrchestratorHost(1, workerBox, worker.ssoId), { status: 403 });
  await assert.rejects(access.authorizeOrchestratorHost(3, sourceBox, admin.ssoId), { status: 403 });
  assert.equal(first.revision, second.revision);
  assert.equal(otherTask.revision, first.revision);
  await query('UPDATE weacon_tasks SET archived_at = CURRENT_TIMESTAMP WHERE task_id = ?', [task]);
  await access.requireCurrentOrchestrator(otherTask);
  await access.requireCurrentOrchestrator(feature);
  await assert.rejects(access.requireCurrentOrchestrator(first), { status: 403 });
  await query('UPDATE weacon_tasks SET archived_at = NULL WHERE task_id = ?', [task]);
  assert.equal((await access.authorizeOrchestratorSource(1, sourceBox, admin.ssoId, turns[3])).revision, first.revision);
  const peerSource = await access.authorizeOrchestratorSource(1, sourceBox, admin.ssoId, peerTurn);
  assert.equal(peerSource.actorSsoId, peer.ssoId);
  assert.equal(peerSource.agentOwnerSsoId, admin.ssoId);
  await query("UPDATE weacon_chat_message_attributions SET actor_sso_id = ? WHERE action_id = 'peer-turn'", [admin.ssoId]);
  await assert.rejects(access.authorizeOrchestratorSource(1, sourceBox, admin.ssoId, peerTurn), { status: 403 });
  await assert.rejects(access.authorizeOrchestratorSource(1, sourceBox, admin.ssoId, turns[5]), { status: 403 });
  await assert.rejects(access.authorizeOrchestratorSource(1, workerBox, worker.ssoId, turns[6]), { status: 403 });
  await assert.rejects(access.authorizeOrchestratorSource(1, sourceBox, admin.ssoId, turns[6]), { status: 403 });
  assert.equal((await access.authorizeOrchestratorSource(2, sourceBox, admin.ssoId, turns[0])).teamId, 2);
  await assert.rejects(access.authorizeOrchestratorSource(3, sourceBox, admin.ssoId, turns[0]), { status: 403 });
  await assert.rejects(access.authorizeOrchestratorSource(1, sourceBox, admin.ssoId, { ...turns[0], actionId: 'fake' }), { status: 403 });

  assert.equal((await access.listOrchestratorDevices(1))[0].agentId, workerBox);
  const operations = load('module/team-digital-employees/orchestrator-operations.ts');
  const catalog = await operations.executeOrchestratorOperation(first, admin, { operation: 'list' });
  assert.deepEqual(catalog.body.devboxes.map(d => [d.devboxId, d.description]), [[workerBox, 'builder']]);
  assert.deepEqual(dispatches.map(d => [d.id, d.type, d.payload.path, d.payload.allowedRoot]),
    [[workerBox, 'file-read', '~/.dot.md', '~']]);
  assert.equal(catalog.body.devboxes[0].descriptionPath, '~/.dot.md');
  manifest = null;
  const missing = (await operations.executeOrchestratorOperation(first, admin, { operation: 'list' })).body.devboxes[0];
  assert.equal(missing.descriptionStatus, 'missing');
  assert.equal(missing.description, undefined);
  assert.deepEqual(dispatches.map(d => d.payload.path), ['~/.dot.md', '~/.dot.md']);
  manifest = 'bad\0file';
  assert.equal((await operations.executeOrchestratorOperation(first, admin, { operation: 'list' })).body.devboxes[0].descriptionStatus, 'invalid');
  assert.equal(dispatches.at(-1).payload.path, '~/.dot.md');
  manifest = 'builder';
  assert.deepEqual(await access.listDispatchTasks(1, workerBox), []);
  await assert.rejects(access.setDispatchTasks(1, admin, workerBox, [workerTask]), { status: 403 });
  assert.deepEqual((await access.setDispatchTasks(1, worker, workerBox, [workerTask])).allowedTaskIds, [workerTask]);
  await assert.rejects(access.setDispatchTasks(1, worker, workerBox, [task]), { status: 400 });
  await query("INSERT INTO weacon_task_chats (chat_id,task_id,owner_sso_id,provider) VALUES ('worker-chat',?,?,'codex')", [workerTask, worker.ssoId]);
  await assert.rejects(access.resolveOrchestratorChat(first, 'worker-chat'), { status: 404 });
  await access.setDispatchChat(1, worker, 'worker-chat', true);
  const { grant } = await access.resolveOrchestratorChat(first, 'worker-chat');
  assert.equal((await access.validateOrchestratorChatGrant(grant, 'worker-chat')).task.agent_id, workerBox);
  assert.equal((await access.resolveOrchestratorChat(second, 'worker-chat')).chat.owner_sso_id, worker.ssoId);
  const createRequest = { operation: 'create', devboxId: workerBox, taskId: workerTask, provider: 'codex', requestId: randomUUID() };
  const created = await operations.executeOrchestratorOperation(feature, admin, createRequest);
  const replayed = await operations.executeOrchestratorOperation(feature, admin, createRequest);
  assert.equal(created.body.chatId, replayed.body.chatId);
  assert.equal((await access.resolveOrchestratorChat(second, created.body.chatId)).chat.owner_sso_id, worker.ssoId);
  await migrate('064_chat_message_origins');
  const request = { operation: 'send', chatId: created.body.chatId, text: 'work\n<at id="all"/>', requestId: randomUUID() };
  await assert.rejects(operations.executeOrchestratorOperation(second, admin, request), { status: 503 });
  await connection.query('CREATE TABLE weacon_scheduled_tasks (enabled tinyint(1) NOT NULL DEFAULT 0)');
  await migrate('080_intervals_and_orchestrator_approvals');
  const approval = load('module/team-digital-employees/orchestrator-approvals.ts');
  const { startOrchestratorApprovalRuntime } = load('module/team-digital-employees/orchestrator-approval-runtime.ts');
  let tick;
  const timer = t.mock.method(globalThis, 'setInterval', (callback) => {
    tick = callback;
    return { unref() {} };
  });
  startOrchestratorApprovalRuntime();
  timer.mock.restore();
  t.after(() => { delete globalThis[Symbol.for('weacon.orchestrator-approval-runtime')]; });
  const submit = (input = request) => operations.executeOrchestratorOperation(second, admin, input);
  const readReceipt = async ({ requestId }) => (await submit({ operation: 'receipt', requestId })).body.status;
  const click = (card, decision, openId = 'ou_worker', messageId = card.messageId) =>
    approval.answerOrchestratorApproval({ orchestratorApprovalId: card.key, decision }, openId, messageId);
  await assert.rejects(submit({ ...request, text: '大'.repeat(20_000) }), { status: 413 });
  assert.equal((await submit()).body.status, 'pending_approval');
  assert.equal((await submit()).body.requestId, request.requestId);
  await assert.rejects(submit({ ...request, text: 'different' }), { status: 409 });
  assert.equal(await readReceipt(request), 'pending_approval');
  await tick();
  assert.equal(approvalCards.length, 1);
  const sentCard = approvalCards[0];
  assert.deepEqual(sentCard.card.body.elements[2].text, { tag: 'plain_text', content: request.text });
  const [openChat, ...decisions] = sentCard.card.body.elements.at(-1).columns.map(column => column.elements[0]);
  assert.equal(openChat.text.content, '查看对话');
  assert.equal(trackedPushes.length, 1);
  const [push] = trackedPushes;
  assert.deepEqual(push.link, {
    idempotencyKey: sentCard.key, cardType: 'orchestrator_approval_requested', buttonKey: 'open_chat',
    taskId: workerTask, chatId: created.body.chatId,
    url: `https://weacon.example.test/custom/api/analytics/bot-click?t=${sentCard.key}`,
  });
  assert.equal(push.actorSsoId, worker.ssoId);
  assert.equal(push.messageId, sentCard.messageId);
  assert.equal(push.replyEnabled, false);
  assert.deepEqual(openChat.behaviors, [{ type: 'open_url', default_url: push.link.url }]);
  assert.deepEqual(decisions.map(button => button.text.content), ['同意', '拒绝']);
  assert.deepEqual(decisions.map(button => button.behaviors[0]), ['approve', 'reject'].map(decision => ({
    type: 'callback', value: { orchestratorApprovalId: sentCard.key, decision },
  })));
  assert.equal((await click(sentCard, 'approve', 'ou_other')).type, 'error');
  assert.equal((await click(sentCard, 'approve', 'ou_worker', 'om_other')).type, 'error');
  await tick();
  assert.equal(approvalCards.length, 1);
  assert.equal(sends.length, 0);
  assert.equal(await ledger.getChatOperationRequest(admin.ssoId, request.requestId), null);
  const accepted = await click(sentCard, 'approve');
  assert.equal(accepted.type, 'success');
  assert.equal(accepted.card.body.elements.at(-2).text.content, '已同意');
  assert.deepEqual(accepted.card.body.elements.at(-1), openChat);
  assert.equal((await click(sentCard, 'reject')).type, 'warning');
  assert.equal(await readReceipt(request), 'approved_pending_dispatch');
  const approved = await approval.readOrchestratorApproval(second, request.requestId);
  const approvedInput = approval.readApprovalInput(approved);
  // Leave the same durable state as a worker interrupted immediately after reservation.
  await ledger.reserveChatOperationRequest({
    actorSsoId: admin.ssoId, requestId: request.requestId, agentId: second.agentId, chatId: request.chatId,
    operation: 'send', orchestratorTeamId: second.teamId, approvedOrchestratorSend: true,
    inputHash: ledger.chatOperationInputHash(approval.approvedChatSend(approvedInput.grant, request.requestId, request.text), second.teamId),
  });
  assert.equal(await readReceipt(request), 'approved_pending_dispatch');
  const beforeDispatch = await queryOne('SELECT input_json FROM weacon_orchestrator_dispatch_approvals WHERE id = ?', [sentCard.key]);
  await tick();
  // Restore the state left by a worker that lost its lease after committing the Chat operation.
  await query(`UPDATE weacon_orchestrator_dispatch_approvals SET status = 'approved', input_json = ?, next_attempt_at = NOW()
    WHERE id = ?`, [beforeDispatch.input_json, sentCard.key]);
  await tick();
  assert.equal(sends.length, 1);
  assert.equal(await readReceipt(request), 'queued');
  assert.equal((await submit()).body.status, 'queued');
  assert.equal(delegated.actor.ssoId, admin.ssoId);
  assert.equal(delegated.input.chatId, created.body.chatId);
  assert.equal(delegated.input.text, request.text);
  assert.equal(delegated.source.chatId, second.chatId);
  assert.equal(delegated.grant.chatId, created.body.chatId);

  const rejected = { ...request, chatId: 'worker-chat', requestId: randomUUID() };
  await submit(rejected);
  await tick();
  const rejectedCard = approvalCards.at(-1);
  const declined = await click(rejectedCard, 'reject');
  assert.equal(declined.type, 'success');
  assert.equal(declined.card.body.elements.at(-2).text.content, '已拒绝');
  assert.deepEqual(declined.card.body.elements.at(-1), rejectedCard.card.body.elements.at(-1).columns[0].elements[0]);
  assert.equal((await click(rejectedCard, 'approve')).type, 'warning');
  await tick();
  assert.equal(await readReceipt(rejected), 'rejected');
  assert.equal(await ledger.getChatOperationRequest(admin.ssoId, rejected.requestId), null);

  const expired = { ...request, requestId: randomUUID() };
  await submit(expired);
  await tick();
  const expiredCard = approvalCards.at(-1);
  await query('UPDATE weacon_orchestrator_dispatch_approvals SET expires_at = DATE_SUB(NOW(), INTERVAL 1 MINUTE) WHERE id = ?', [expiredCard.key]);
  assert.equal((await click(expiredCard, 'approve')).type, 'error');
  await tick();
  assert.equal(await readReceipt(expired), 'approval_expired');
  assert.equal(sends.length, 1);

  await query("UPDATE weacon_task_chats SET session_id = 'worker-session' WHERE chat_id = 'worker-chat'");
  const searchRequest = { operation: 'search', devboxId: workerBox, query: 'needle' };
  const partial = await operations.executeOrchestratorOperation(first, admin, searchRequest);
  assert.equal(partial.body.results.find(result => result.chatId === 'worker-chat').status, 'partial');
  assert.ok(partial.body.nextCursor);
  const initialScan = dispatches.find(d => d.type === 'chat-search' && d.payload.offset === 0);
  assert.ok(!dispatches.some(d => d.payload?.exportId === initialScan.payload.exportId && d.payload.operation === 'download-cleanup'));
  await assert.rejects(operations.executeOrchestratorOperation(first, admin, {
    ...searchRequest, query: 'changed', cursor: partial.body.nextCursor,
  }), { status: 410 });
  const finished = await operations.executeOrchestratorOperation(second, admin, { ...searchRequest, cursor: partial.body.nextCursor });
  assert.deepEqual(finished.body.results[0].hits, [{ role: 'assistant', snippet: 'later hit' }]);
  assert.equal(finished.body.nextCursor, null);
  assert.ok(dispatches.some(d => d.type === 'chat-search' && d.payload.exportId === initialScan.payload.exportId && d.payload.offset === 100));
  assert.ok(dispatches.some(d => d.payload?.exportId === initialScan.payload.exportId && d.payload.operation === 'download-cleanup'));

  const revoked = { ...request, requestId: randomUUID() };
  await submit(revoked);
  await tick();
  assert.equal((await click(approvalCards.at(-1), 'approve')).type, 'success');
  await access.setDispatchTasks(1, worker, workerBox, []);
  await tick();
  assert.equal(await readReceipt(revoked), 'approval_failed');
  assert.equal(sends.length, 1);
  await assert.rejects(access.validateOrchestratorChatGrant(grant, 'worker-chat'), { status: 404 });
  await access.setDispatchTasks(1, worker, workerBox, [workerTask]);
  await assert.rejects(access.validateOrchestratorChatGrant(grant, 'worker-chat'), { status: 403 });
  const latest = (await access.resolveOrchestratorChat(first, 'worker-chat')).grant;
  await access.setDispatchChat(1, worker, 'worker-chat', false);
  await assert.rejects(access.validateOrchestratorChatGrant(latest, 'worker-chat'), { status: 404 });
  const guest = { ssoId: 'guest@example.test', email: 'guest@example.test', username: 'Guest' };
  await query('INSERT INTO weacon_users (sso_id,email) VALUES (?,?)', [guest.ssoId, guest.email]);
  await query("INSERT INTO weacon_team_members (id,team_id,user_id,role) VALUES (4,1,?,'member')", [guest.email]);
  await query("INSERT INTO weacon_task_chats (chat_id,task_id,owner_sso_id,provider) VALUES ('guest-chat',?,?,'codex')", [workerTask, guest.ssoId]);
  await access.setDispatchChat(1, guest, 'guest-chat', true);
  const guestGrant = (await access.resolveOrchestratorChat(first, 'guest-chat')).grant;
  const guestRequest = { ...request, chatId: 'guest-chat', requestId: randomUUID() };
  await submit(guestRequest);
  await tick();
  const guestCard = approvalCards.at(-1);
  assert.equal((await click(guestCard, 'approve', 'ou_guest')).type, 'error');
  assert.equal((await click(guestCard, 'reject')).type, 'success');
  assert.equal(await readReceipt(guestRequest), 'rejected');
  await query('DELETE FROM weacon_team_members WHERE id = 4');
  await query("INSERT INTO weacon_team_members (id,team_id,user_id,role) VALUES (5,1,?,'member')", [guest.email]);
  await assert.rejects(access.resolveOrchestratorChat(first, 'guest-chat'), { status: 404 });
  await access.setDispatchChat(1, guest, 'guest-chat', true);
  await assert.rejects(access.validateOrchestratorChatGrant(guestGrant, 'guest-chat'), { status: 403 });
  await t.test('Orchestrator requires manual Agent sharing and execution DevBox owner approval', async (t) => {
    await query("UPDATE weacon_team_members SET role = 'member' WHERE id = 2");
    await connection.query(`ALTER TABLE weacon_tasks ADD COLUMN setup_status varchar(32) DEFAULT 'succeeded',
      ADD COLUMN task_create_action_id varchar(64), ADD COLUMN setup_blocking tinyint DEFAULT 0, ADD COLUMN setup_error text;
      CREATE TABLE weacon_requirement_templates (id bigint PRIMARY KEY, team_id bigint);
      INSERT INTO weacon_requirement_templates VALUES (1,1)`);
    const botSchema = readFileSync(new URL('../module/rds/migrations/020_user_bots.sql', import.meta.url), 'utf8');
    await connection.query(botSchema.split('ALTER TABLE `weacon_requirements`')[0]);
    await connection.query("CREATE TABLE weacon_user_settings (subagent_enabled tinyint)");
    for (const version of ['024_chat_queue_bot_images_and_auto_continue', '025_user_agent_configs_and_bot_workflows',
      '071_team_agent_configs', '074_unified_agent_configs', '077_chat_creation_links_and_group_completion',
      '081_agent_workspace_dispatch', '083_orchestrator_agent_dispatch', '084_workspace_create_requests', '019_meego_requirement_links',
      '085_meego_link_source', '086_agent_devbox_grants', '087_personal_approvals', '088_local_chat_deliveries',
      '089_chat_lineage_message_source']) {
      await migrate(version);
    }
    await connection.query(readFileSync(new URL('../module/rds/migrations/083_orchestrator_agent_dispatch.sql', import.meta.url), 'utf8'));
    await query("INSERT INTO weacon_platform_settings (setting_key, setting_value) VALUES ('agent-config-storage-v1', 'unified')");
    await query(`INSERT INTO weacon_agent_configs
      (id, type, owner_sso_id, team_id, name, description, agents_md, skills, created_by, updated_by) VALUES
      (101,'team',NULL,1,'Build assistant','Build troubleshooting','','[]',?,?),
      (102,'team',NULL,1,'Team assistant','Team review','','[]',?,?),
      (103,'team',NULL,2,'Other team','Private team','','[]',?,?),
      (104,'personal',?,NULL,'Private assistant','Private','','[]',?,?)`,
    [worker.ssoId, worker.ssoId, worker.ssoId, worker.ssoId, admin.ssoId, admin.ssoId, worker.ssoId, worker.ssoId, worker.ssoId]);
    await query("INSERT INTO weacon_agent_config_legacy_ids VALUES ('team',11,101),('team',102,102),('team',103,103),('personal',104,104)");
    // An existing manual share remains valid while the owner's membership matches.
    await query('INSERT INTO weacon_team_digital_employee_agents VALUES (1,104,2,?)', [randomUUID()]);
    const { createConfig, updateConfig, listConfigSummaries } = load('module/agent-configs/store.ts');
    const personal = { type: 'personal' };
    const draft = await createConfig(worker, personal, {
      operation: 'create', requestId: randomUUID(), name: 'Description fixture', description: ' Finds build failures ',
    });
    assert.equal(draft.description, 'Finds build failures');
    await assert.rejects(updateConfig(admin, personal, draft.id, {
      operation: 'update', expectedVersion: draft.version, description: 'Changed',
    }), { status: 404 });
    const cleared = await updateConfig(worker, personal, draft.id, {
      operation: 'update', expectedVersion: draft.version, description: '',
    });
    assert.equal(cleared.description, '');
    assert.notEqual(cleared.version, draft.version);
    assert.equal((await listConfigSummaries(worker, personal)).find(config => config.id === draft.id).description, '');
    await assert.rejects(updateConfig(worker, personal, draft.id, {
      operation: 'update', expectedVersion: draft.version, description: 'Stale',
    }), { status: 409 });
    const agentAccess = load('module/team-digital-employees/orchestrator-agent-access.ts');
    agentDispatch = load('module/tasks/agent-task-dispatch.ts');
    await query("UPDATE weacon_users SET name = 'Worker' WHERE sso_id = ?", [worker.ssoId]);
    await query('UPDATE weacon_agent_configs SET bound_workspace = ? WHERE id IN (101,104)',
      [JSON.stringify({ devboxId: workerBox, taskId: workerTask })]);
    await query('UPDATE weacon_agent_configs SET repository_template_id = 1 WHERE id = 102');
    await query('INSERT INTO weacon_agent_config_devboxes VALUES (102,?,0),(102,?,1)', [sourceBox, workerBox]);
    await query('INSERT INTO weacon_devbox_team_shares VALUES (?,1)', [workerBox]);
    const share = (actor, id, enabled) => agentAccess.setDigitalEmployeeAgentShare(1, actor, id, enabled);
    const list = async () => (await submit({ operation: 'agents' })).body.agents;
    await t.test('only admins share team Agents and only the owner shares personal Agents', async () => {
      const settings = load('module/team-digital-employees/service.ts').getTeamDigitalEmployeeConfig;
      const options = async actor => (await settings(1, actor)).agentShares;
      const adminView = await options(admin);
      assert.deepEqual(adminView.options.map(a => a.id), [101, 102]);
      assert.deepEqual(adminView.shared.map(a => [a.id, a.canRemove]), [[104, false]]);
      assert.deepEqual((await options(worker)).shared.map(a => [a.id, a.canRemove]), [[104, true]]);
      assert.deepEqual((await list()).map(a => [a.id, a.scope]), [[104, 'personal']]);
      await assert.rejects(share(admin, 104, false), { status: 403 });
      await assert.rejects(share(admin, 104, true), { status: 403 });
      await assert.rejects(share(worker, 101, true), { status: 403 });
      await assert.rejects(share(admin, 103, true), { status: 403 });
      await assert.rejects(submit({ operation: 'plan-agent', agentConfigId: 101 }), { status: 404 });
      await assert.rejects(submit({ operation: 'dispatch-agent', agentConfigId: 101, text: 'blocked', requestId: randomUUID() }), { status: 404 });
      const plan = () => agentAccess.planAgentApproval(second, 104, {});
      const original = await plan();
      assert.equal(original.grant.approvalDevice.ownerSsoId, worker.ssoId);
      const awaitingNotice = { operation: 'dispatch-agent', agentConfigId: 104, text: 'Review', requestId: randomUUID() };
      await submit(awaitingNotice);
      await share(worker, 104, false);
      assert.equal(await readReceipt(awaitingNotice), 'approval_failed');
      assert.deepEqual(await list(), []);
      assert.ok((await options(worker)).options.some(a => a.id === 104));
      await assert.rejects(plan(), { status: 404 });
      await query("UPDATE weacon_team_members SET role = 'observer' WHERE id = 2");
      try {
        assert.deepEqual((await options(worker)).options, []);
        await assert.rejects(share(worker, 104, true), { status: 403 });
        await assert.rejects(share(admin, 101, true), { status: 409 });
      } finally {
        await query("UPDATE weacon_team_members SET role = 'member' WHERE id = 2");
      }
      await share(worker, 104, true);
      const renewed = await plan();
      assert.notEqual(renewed.preview.approvalVersion, original.preview.approvalVersion);
      await assert.rejects(agentAccess.validateOrchestratorAgentGrant(original.grant), { status: 409 });
      await share(worker, 104, false);
    });
    await share(admin, 101, true);
    await share(admin, 102, true);
    await assert.rejects(share(worker, 101, false), { status: 403 });
    const directory = (await submit({ operation: 'agents', cursor: 0 })).body;
    assert.equal(directory.sourceDevboxId, sourceBox);
    assert.deepEqual(directory.agents.map(({ id, scope, name, description }) => ({ id, scope, name, description })), [
      { id: 101, scope: 'team', name: 'Build assistant', description: 'Build troubleshooting' },
      { id: 102, scope: 'team', name: 'Team assistant', description: 'Team review' },
    ]);
    assert.deepEqual(directory.agents.map(a => [a.ownerName, a.workspaceMode, a.devboxes.map(d => d.devboxId)]),
      [['Worker', 'bound', [workerBox]], ['Worker', 'new', [workerBox]]]);
    assert.notEqual(directory.agents[0].devboxes[0].targetVersion, directory.agents[1].devboxes[0].targetVersion);
    assert.deepEqual((await submit({ operation: 'agents', cursor: 101 })).body.agents.map(a => a.id), [102]);
    await t.test('pagination only counts shared Agents with a valid owner membership', async () => {
      const ids = Array.from({ length: 50 }, (_, i) => i + 200);
      await connection.query(`INSERT INTO weacon_agent_configs
        (id,type,team_id,name,agents_md,skills,created_by,updated_by) VALUES ?`,
      [ids.map(id => [id, 'team', 1, 'Agent ' + id, '', '[]', worker.ssoId, admin.ssoId])]);
      await connection.query('INSERT INTO weacon_agent_config_legacy_ids VALUES ?', [ids.map(id => ['team', id, id])]);
      try {
        assert.deepEqual((await list()).map(a => a.id), [101, 102]);
        await connection.query('INSERT INTO weacon_team_digital_employee_agents VALUES ?',
          [ids.map(id => [1, id, 2, randomUUID()])]);
        const firstPage = (await submit({ operation: 'agents' })).body;
        assert.equal(firstPage.nextCursor, 247);
        assert.deepEqual(firstPage.agents.map(a => a.id), [101, 102, ...ids.slice(0, 48)]);
        await query("UPDATE weacon_agent_configs SET name = 'iOS' WHERE id = 248");
        const next = (await submit({ operation: 'agents', cursor: firstPage.nextCursor })).body;
        assert.equal(next.nextCursor, null);
        assert.deepEqual(next.agents.map(a => a.name), ['iOS', 'Agent 249']);
        await query("UPDATE weacon_agent_configs SET created_by = 'departed' WHERE id = 248");
        assert.deepEqual((await submit({ operation: 'agents', cursor: 247 })).body.agents.map(a => a.id), [249]);
        await assert.rejects(submit({ operation: 'plan-agent', agentConfigId: 248 }), { status: 404 });
      } finally {
        await query('DELETE FROM weacon_agent_configs WHERE team_id = 1 AND id BETWEEN 200 AND 249');
      }
    });
    await t.test('discovery does not grant access to a private DevBox', async () => {
      await query('DELETE FROM weacon_devbox_team_shares WHERE team_id = 1 AND agent_id = ?', [workerBox]);
      try {
        const list = (await submit({ operation: 'agents' })).body;
        assert.deepEqual(list.agents.map(a => [a.id, a.devboxes]), [[101, []], [102, []]]);
        await assert.rejects(submit({ operation: 'plan-agent', agentConfigId: 101 }), { status: 409 });
      } finally {
        await query('INSERT INTO weacon_devbox_team_shares VALUES (?,1)', [workerBox]);
      }
    });
    const { writeTeamDevboxGrants } = load('module/agent-configs/devbox-grants.ts');
    const authorize = (owner, configId, target) =>
      withWeaconTransaction(tx => writeTeamDevboxGrants(tx, owner, 1, configId, target));
    await t.test('explicit targets need both directory visibility and the correct Agent workspace grant', async () => {
      const plan = { operation: 'plan-agent', agentConfigId: 101 };
      const shared = await agentAccess.planAgentApproval(second, 101, {});
      await query('DELETE FROM weacon_devbox_team_shares WHERE team_id = 1 AND agent_id = ?', [workerBox]);
      await query("UPDATE weacon_team_members SET role = 'admin' WHERE id = 2");
      try {
        await authorize(worker, 101, [workerBox]);
        await assert.rejects(submit(plan), { status: 409 });
        await authorize(worker, 101, { devboxId: workerBox, taskId: workerTask });
        const list = (await submit({ operation: 'agents' })).body.agents;
        assert.deepEqual(list.map(a => a.devboxes.map(d => d.devboxId)), [[workerBox], []]);
        const selected = list[0].devboxes[0];
        assert.equal((await submit({ ...plan, ...selected })).body.approverName, 'Worker');
        await assert.rejects(submit({ ...plan, ...directory.agents[0].devboxes[0] }), { status: 409 });
        await assert.rejects(agentAccess.validateOrchestratorAgentGrant(shared.grant), { status: 409 });
        await authorize(worker, 101, null);
        await assert.rejects(submit({ ...plan, ...selected }), { status: 409 });
      } finally {
        await authorize(worker, 101, []);
        await query("UPDATE weacon_team_members SET role = 'member' WHERE id = 2");
        await query('INSERT INTO weacon_devbox_team_shares VALUES (?,1)', [workerBox]);
      }
    });
    await t.test('sharing is idempotent and automatic team grants cannot adopt a share', async () => {
      const { grant } = await agentAccess.planAgentApproval(second, 101, {});
      assert.ok(grant.shareRevision);
      const { shareRevision, ...base } = grant;
      const automatic = { ...base, agentScope: 'team' };
      const check = g => agentAccess.validateOrchestratorAgentGrant(g);
      await assert.rejects(check(base), { status: 409 });
      await assert.rejects(check(automatic), { status: 409 });
      assert.equal(await agentAccess.canReadAgentReceiptChat({ ...automatic, requirementId: 1 }, task, 'old'), false);
      await assert.rejects(check({ ...base, shareRevision: randomUUID() }), { status: 409 });
      const again = await share(admin, 101, true);
      assert.deepEqual(again.shared.map(a => [a.id, a.canRemove]), [[101, true], [102, true]]);
      assert.equal((await check(grant)).target.agentId, 11);
      assert.equal((await check(grant)).grant.shareRevision, shareRevision);
    });
    const preview = (await submit({ operation: 'plan-agent', agentConfigId: 101 })).body;
    assert.equal(preview.devboxName, workerBox);
    assert.equal(preview.approverName, 'Worker');
    const call = { operation: 'dispatch-agent', agentConfigId: 101, text: 'Check the build', requestId: randomUUID() };
    for (const agentConfigId of [11, 103, 104]) {
      await assert.rejects(submit({ operation: 'plan-agent', agentConfigId }), { status: 404 });
      await assert.rejects(submit({ ...call, agentConfigId }), { status: 404 });
    }
    const { assertLegacyQueueRollbackReady: checkRollback } = await import('./queue-compat.mjs');

    const rollback = protocol => checkRollback(query, [{ version: '083' }], protocol);
    await rollback(14);
    assert.equal((await submit(call)).body.status, 'pending_approval');
    await assert.rejects(rollback(15), /Agent 派单和审批/);
    await assert.rejects(rollback(16), /Agent 派单和审批/);
    await connection.beginTransaction();
    try {
      await rollback(13);
      await query(`UPDATE weacon_orchestrator_dispatch_approvals
        SET input_json = JSON_SET(input_json, '$.grant.approvalDevice.agentOnly', TRUE)
        WHERE request_id = ?`, [call.requestId]);
      await assert.rejects(rollback(13), /Agent 派单和审批/);
      await rollback(14);
      await query(`UPDATE weacon_orchestrator_dispatch_approvals
        SET input_json = JSON_SET(JSON_REMOVE(input_json, '$.grant.shareRevision'), '$.grant.agentScope', 'team')
        WHERE request_id = ?`, [call.requestId]);
      await assert.rejects(rollback(14), /Agent 派单和审批/);
      await rollback(15);
    } finally {
      await connection.rollback();
    }
    assert.equal((await submit(call)).body.status, 'pending_approval');
    await assert.rejects(submit({ ...call, text: 'changed' }), { status: 409 });
    await assert.rejects(operations.executeOrchestratorOperation(first, admin,
      { operation: 'receipt', requestId: call.requestId }), { status: 404 });
    await tick();
    const card = approvalCards.at(-1);
    const center = load('module/team-digital-employees/personal-approvals.ts');
    await center.requireApprovalCenter();
    await t.test('the center scopes pending details, metadata, counts and decisions to the recorded owner', async () => {
      const owner = worker.ssoId;
      const list = (filters) => center.listApprovals(owner, new URLSearchParams(filters));
      assert.ok(JSON.stringify(card.card).includes('/custom/approvals?approval=' + card.key));
      const pending = await list({ kind: 'agent', q: 'build assistant', teamId: 1 });
      assert.equal(pending.items.length, 1);
      assert.equal(pending.items[0].id, card.key);
      assert.equal(pending.items[0].display.workspace, 'bound');
      assert.doesNotMatch(JSON.stringify(pending), /Check the build|shareRevision|input_json|operator_open_id/);
      assert.equal((await list({ q: call.text })).items.length, 0);
      assert.equal((await list({ teamId: 2 })).items.length, 0);
      assert.equal(await center.approvalCount(admin.ssoId), 0);
      assert.equal(await center.approvalCount(owner), 1);
      await assert.rejects(center.approvalDetail(admin.ssoId, card.key), { status: 404 });
      await assert.rejects(center.submitDecision(admin.ssoId, card.key, 'approve'), { status: 404 });
      const detail = await center.approvalDetail(owner, card.key);
      assert.equal(detail.text, call.text);
      assert.equal(detail.chatId, undefined);
      assert.equal(detail.taskId, workerTask);
      assert.doesNotMatch(JSON.stringify(detail), /shareRevision|input_json|operator_open_id|source-chat-two/);
      await query('UPDATE weacon_teams SET archived_at = NOW() WHERE id = 1');
      assert.equal(await center.approvalCount(owner), 0);
      await assert.rejects(center.approvalDetail(owner, card.key), { status: 404 });
      await assert.rejects(center.submitDecision(owner, card.key, 'approve'), { status: 404 });
      await query('UPDATE weacon_teams SET archived_at = NULL WHERE id = 1');
    });
    assert.equal(card.card.header.title.content, '数字员工 Agent 派单审批');
    assert.match(card.card.header.subtitle.content, /Build assistant #101.*团队 1/);
    assert.equal(card.card.header.text_tag_list[0].text.content, '待审批');
    assert.match(JSON.stringify(card.card), /派单账号  Admin/);
    assert.match(JSON.stringify(card.card), /使用已绑定的 Task.*Worker/);
    assert.match(JSON.stringify(card.card), /审批截止.*北京时间/);
    assert.deepEqual(card.card.body.elements.at(-1).columns.map(c => c.elements[0].behaviors[0].value),
      ['approve', 'reject'].map(decision => ({ orchestratorApprovalId: card.key, decision })));
    assert.ok(card.card.body.elements.some(item => item.text?.content === call.text));
    assert.equal((await click(card, 'approve', 'ou_other')).type, 'error');
    assert.equal((await query('SELECT id FROM weacon_agent_task_dispatches')).length, 0);
    const denied = { ...call, agentConfigId: 102, requestId: randomUUID(), text: 'Review this change' };
    await submit(denied);
    await tick();
    const deniedCard = approvalCards.at(-1);
    assert.match(JSON.stringify(deniedCard.card), /新建 Task.*自动选机/);
    const rejection = await click(deniedCard, 'reject');
    assert.equal(rejection.card.header.text_tag_list[0].text.content, '已拒绝');
    assert.doesNotMatch(JSON.stringify(rejection.card), /"tag":"button"|审批截止|就绪后启动/);
    assert.equal((await click(deniedCard, 'approve')).type, 'warning');
    assert.equal(await readReceipt(denied), 'rejected');
    await tick();
    assert.equal((await query('SELECT id FROM weacon_agent_task_dispatches')).length, 0);
    const approved = await click(card, 'approve');
    assert.equal(approved.type, 'success');
    assert.equal(approved.card.header.text_tag_list[0].text.content, '已同意');
    assert.match(JSON.stringify(approved.card), /审批人  Worker.*北京时间/);
    assert.doesNotMatch(JSON.stringify(approved.card), /"tag":"button"|审批截止/);
    assert.equal((await click(card, 'reject')).type, 'warning');
    const approvalInput = (await queryOne('SELECT CAST(input_json AS CHAR) AS input_json FROM weacon_orchestrator_dispatch_approvals WHERE id = ?', [card.key])).input_json;
    await tick();
    await query("UPDATE weacon_orchestrator_dispatch_approvals SET status = 'approved', input_json = ?, next_attempt_at = NOW() WHERE id = ?",
      [approvalInput, card.key]);
    await tick();
    const [reserved] = await query('SELECT * FROM weacon_agent_task_dispatches');
    assert.deepEqual(scheduledAgentDispatches, [reserved.id]);
    assert.equal(reserved.actor_sso_id, worker.ssoId);
    assert.equal(reserved.bound_task_id, workerTask);
    assert.equal(reserved.task_id, null);
    await agentDispatch.runAgentTaskDispatch(reserved.id);
    assert.equal(await readReceipt(call), 'queued');
    const queued = await queryOne('SELECT * FROM weacon_agent_task_dispatches WHERE id = ?', [reserved.id]);
    await assert.rejects(rollback(15), /Agent 派单和审批/);
    const receiptDetail = await center.approvalDetail(worker.ssoId, card.key);
    assert.equal(receiptDetail.channel, 'lark');
    assert.equal(receiptDetail.chatId, queued.chat_id);
    assert.equal(receiptDetail.text, undefined);
    assert.equal(receiptDetail.dispatch, 'queued');
    assert.equal((await center.submitDecision(worker.ssoId, card.key, 'reject')).ok, false);
    const edges = await query(`SELECT source_chat_id, target_chat_id, creation_kind, source_message_id, request_key
      FROM weacon_chat_creation_links WHERE target_chat_id = ?`, [queued.chat_id]);
    assert.deepEqual(edges, [{ source_chat_id: second.chatId, target_chat_id: queued.chat_id,
      creation_kind: 'agent_workspace_mention', source_message_id: null,
      request_key: createHash('sha256').update(JSON.stringify(['agent-task-dispatch', reserved.id])).digest('hex') }]);
    const message = await queryOne('SELECT payload_json FROM weacon_chat_message_queue WHERE message_id = ?', [queued.first_message_id]);
    const payload = typeof message.payload_json === 'string' ? JSON.parse(message.payload_json) : message.payload_json;
    assert.equal(payload.submittedBySsoId, admin.ssoId);
    assert.equal(payload.text, call.text);
    await agentDispatch.validateAgentTaskFirstTurn(queued.id, queued.chat_id, queued.first_message_id);

    await t.test('Agent approval separates delivery, execution and later workspace archival', async () => {
      const detail = () => center.approvalDetail(worker.ssoId, card.key);
      for (const [status, complete, delivered, dispatch, execution] of [
        ['cancelled', false, false, 'cancelled', undefined],
        ['cancelled', true, true, 'accepted', 'cancelled'],
        ['dispatch_unknown', false, false, 'unknown', undefined],
        ['failed', false, false, 'failed', undefined],
        ['failed', true, true, 'accepted', 'failed'],
        ['running', false, true, 'accepted', 'running'],
        ['succeeded', true, true, 'accepted', 'succeeded'],
      ]) {
        await query(`UPDATE weacon_chat_message_queue SET status = ?, completed_at = IF(?, NOW(), NULL),
          dispatched_at = IF(?, NOW(), NULL) WHERE message_id = ?`, [status, complete, delivered, queued.first_message_id]);
        const current = await detail();
        assert.equal(current.dispatch, dispatch);
        assert.equal(current.execution, execution);
        assert.equal(current.decision, 'approve');
      }
      await query('UPDATE weacon_tasks SET archived_at = NOW() WHERE task_id = ?', [workerTask]);
      const archived = await detail();
      assert.equal(archived.dispatch, 'accepted');
      assert.equal(archived.execution, 'succeeded');
      assert.equal(archived.workspaceUnavailable, true);
      assert.equal(archived.chatId, undefined);
      await query('UPDATE weacon_tasks SET archived_at = NULL WHERE task_id = ?', [workerTask]);
      await query("UPDATE weacon_chat_message_queue SET status = 'queued', completed_at = NULL, dispatched_at = NULL WHERE message_id = ?", [queued.first_message_id]);
    });

    await t.test('removing and re-adding an Agent invalidates already approved dispatches', async () => {
      const request = { ...call, agentConfigId: 102, requestId: randomUUID() };
      await submit(request);
      await tick();
      assert.equal((await click(approvalCards.at(-1), 'approve')).type, 'success');
      await share(admin, 102, false);
      await share(admin, 102, true);
      await tick();
      assert.equal(await readReceipt(request), 'approval_failed');
      assert.equal((await query('SELECT id FROM weacon_agent_task_dispatches')).length, 1);
    });
    const revokedAgentRequest = { ...call, agentConfigId: 102, requestId: randomUUID() };
    await submit(revokedAgentRequest);
    await tick();
    assert.equal((await click(approvalCards.at(-1), 'approve')).type, 'success');
    await query('UPDATE weacon_agent_configs SET revision = revision + 1 WHERE id = 102');
    await tick();
    assert.equal(await readReceipt(revokedAgentRequest), 'approval_failed');
    assert.equal((await query('SELECT id FROM weacon_agent_task_dispatches')).length, 1);

    const submitFromHost = (input) => operations.executeOrchestratorOperation(host, admin, input);
    assert.deepEqual((await submitFromHost({ operation: 'agents' })).body.agents.map(agent => agent.id), [101, 102]);
    const hostCreate = { ...createRequest, requestId: randomUUID() };
    const hostCreated = await submitFromHost(hostCreate);
    assert.equal((await submitFromHost({ operation: 'receipt', requestId: hostCreate.requestId })).body.chatId, hostCreated.body.chatId);
    assert.equal(await queryOne('SELECT 1 FROM weacon_chat_creation_links WHERE target_chat_id = ?', [hostCreated.body.chatId]), null);
    const hostSend = { ...request, chatId: hostCreated.body.chatId, requestId: randomUUID() };
    assert.equal((await submitFromHost(hostSend)).body.status, 'pending_approval');
    const hostSendId = (await approval.readOrchestratorApproval(host, hostSend.requestId)).id;
    assert.equal((await center.approvalDetail(worker.ssoId, hostSendId)).text, undefined);
    assert.equal((await center.submitDecision(worker.ssoId, hostSendId, 'approve')).ok, false);
    await tick();
    await t.test('web decisions update the original card once, preserving the cross-machine queue', async () => {
      const before = await center.approvalDetail(worker.ssoId, hostSendId);
      assert.equal(before.text, request.text);
      assert.equal(before.chatId, hostCreated.body.chatId);
      const answer = await center.submitDecision(worker.ssoId, hostSendId, 'approve');
      assert.equal(answer.approval.channel, 'web');
      assert.equal(answer.approval.text, undefined);
      assert.ok(answer.approval.recordedAt > 0);
      assert.equal((await center.submitDecision(worker.ssoId, hostSendId, 'approve')).ok, true);
      assert.equal((await click(approvalCards.at(-1), 'reject')).type, 'warning');
      const { syncApprovalCards } = load('module/team-digital-employees/approval-card-sync.ts');
      await syncApprovalCards();
      await syncApprovalCards();
      assert.equal(updates.length, 1);
      assert.equal(updates[0].messageId, approvalCards.at(-1).messageId);
      assert.doesNotMatch(JSON.stringify(updates[0]), /orchestratorApprovalId|callback/);
      assert.equal(JSON.stringify(updates[0]).includes(request.text), false);
      const history = await center.listApprovals(worker.ssoId, new URLSearchParams({ view: 'history', kind: 'chat' }));
      assert.equal(history.items[0].id, hostSendId);
      assert.ok(history.items.some(row => row.channel === null));
    });
    await tick();
    assert.equal((await submitFromHost({ operation: 'receipt', requestId: hostSend.requestId })).body.status, 'queued');
    assert.equal(delegated.input.sourceContext, undefined);
    assert.equal(delegated.source.kind, 'host');

    await t.test('cross-machine approval consults the queue without mutating the original operation', async () => {
      const before = await ledger.getChatOperationRequest(admin.ssoId, hostSend.requestId);
      await query(`INSERT INTO weacon_chat_message_queue
        (message_id, action_id, chat_id, task_id, owner_sso_id, prompt_text, payload_json, status)
        VALUES (?, ?, ?, ?, ?, '', '{}', 'cancelled')`,
      [hostSend.requestId, randomUUID(), hostCreated.body.chatId, workerTask, worker.ssoId]);
      const detail = () => center.approvalDetail(worker.ssoId, hostSendId);
      assert.equal((await detail()).dispatch, 'cancelled');
      await query("UPDATE weacon_chat_message_queue SET status = 'failed' WHERE message_id = ?", [hostSend.requestId]);
      assert.equal((await detail()).dispatch, 'failed');
      await query("UPDATE weacon_chat_message_queue SET status = 'cancelled', dispatched_at = NOW() WHERE message_id = ?", [hostSend.requestId]);
      const stopped = await detail();
      assert.equal(stopped.dispatch, 'accepted');
      assert.equal(stopped.execution, 'cancelled');
      assert.deepEqual(await ledger.getChatOperationRequest(admin.ssoId, hostSend.requestId), before);
    });

    await t.test('simultaneous web and Lark decisions on separate connections have one winner', async () => {
      const race = { ...hostSend, requestId: randomUUID() };
      await submitFromHost(race);
      await tick();
      const pendingCard = approvalCards.at(-1);
      const start = sends.length;
      const sql = await mysql.createConnection({ socketPath, database, user: 'root' });
      const run = async (statement, params) => (await sql.execute(statement, params))[0];
      // Take the lock in the first transaction before allowing the second writer to proceed.
      let first = true;
      let release;
      const locked = new Promise(resolve => { release = resolve; });
      rds.withWeaconTransaction = async fn => {
        if (!first) return withWeaconTransaction(fn);
        first = false;
        await sql.beginTransaction();
        try {
          const result = await fn({ query: run, execute: run, queryOne: async (...args) => {
            const row = (await run(...args))[0] ?? null;
            release();
            return row;
          } });
          await sql.commit();
          return result;
        } catch (error) { await sql.rollback(); throw error; }
      };
      try {
        const web = center.submitDecision(worker.ssoId, pendingCard.key, 'approve');
        await Promise.race([locked, web]);
        const [decision, replay] = await Promise.all([web, click(pendingCard, 'reject')]);
        assert.equal(decision.ok, true);
        assert.equal(replay.type, 'warning');
        assert.equal(replay.content, '已同意');
      } finally {
        rds.withWeaconTransaction = withWeaconTransaction;
        await sql.end();
      }
      await tick();
      await tick();
      assert.equal(sends.length, start + 1);
      assert.equal((await center.approvalDetail(worker.ssoId, pendingCard.key)).dispatch, 'queued');
    });

    await t.test('web rejection, expiration and revocation never release an input', async () => {
      const submitNew = async () => {
        await submitFromHost({ ...call, agentConfigId: 102, requestId: randomUUID() });
        await tick();
        return approvalCards.at(-1).key;
      };
      const rejectedId = await submitNew();
      const result = await center.submitDecision(worker.ssoId, rejectedId, 'reject');
      assert.equal(result.approval.status, 'rejected');
      assert.equal(result.approval.display.agentScope, 'team');
      assert.equal((await queryOne('SELECT input_json FROM weacon_orchestrator_dispatch_approvals WHERE id = ?', [rejectedId])).input_json, null);
      const expiredId = await submitNew();
      await query('UPDATE weacon_orchestrator_dispatch_approvals SET expires_at = NOW() WHERE id = ?', [expiredId]);
      assert.equal(await center.approvalCount(worker.ssoId), 0);
      const expired = await center.submitDecision(worker.ssoId, expiredId, 'approve');
      assert.equal(expired.ok, false);
      assert.equal(expired.approval.status, 'expired');
      const unsharedId = await submitNew();
      await share(admin, 102, false);
      assert.equal(await center.approvalCount(worker.ssoId), 0);
      await share(admin, 102, true);
      assert.equal((await center.approvalDetail(worker.ssoId, unsharedId)).failure, 'authorization_changed');
      assert.equal((await center.submitDecision(worker.ssoId, unsharedId, 'approve')).ok, false);
      const revokedId = await submitNew();
      await query("UPDATE weacon_team_members SET role = 'observer' WHERE id = 2");
      await query('UPDATE weacon_orchestrator_dispatch_approvals SET next_attempt_at = NOW() WHERE id = ?', [revokedId]);
      await tick();
      // Losing the creator's write access invalidates pending grants in the background.
      assert.equal(await center.approvalCount(worker.ssoId), 0);
      assert.deepEqual((await center.listApprovals(worker.ssoId, new URLSearchParams())).items, []);
      const revoked = await center.approvalDetail(worker.ssoId, revokedId);
      assert.equal(revoked.failure, 'authorization_changed');
      assert.equal(revoked.text, undefined);
      await query("UPDATE weacon_team_members SET role = 'member' WHERE id = 2");
      assert.equal((await center.submitDecision(worker.ssoId, revokedId, 'approve')).ok, false);
    });

    await t.test('background grant check closes a pending Chat after revocation without opening the approval', async () => {
      await submitFromHost({ ...hostSend, requestId: randomUUID() });
      await tick();
      const id = approvalCards.at(-1).key;
      assert.equal(await center.approvalCount(worker.ssoId), 1);
      await access.setDispatchChat(1, worker, hostSend.chatId, false);
      await query('UPDATE weacon_orchestrator_dispatch_approvals SET next_attempt_at = NOW() WHERE id = ?', [id]);
      await tick();
      assert.equal(await center.approvalCount(worker.ssoId), 0);
      const revoked = await center.approvalDetail(worker.ssoId, id);
      assert.equal(revoked.failure, 'authorization_changed');
      assert.ok(revoked.recordedAt);
      await access.setDispatchChat(1, worker, hostSend.chatId, true);
      assert.equal((await center.submitDecision(worker.ssoId, id, 'approve')).ok, false);
    });

    await t.test('personal history uses an owner-scoped cursor for identical timestamps', async () => {
      const ids = Array.from({ length: 33 }, () => randomUUID()).sort().reverse();
      for (const id of ids) {
        await query(`INSERT INTO weacon_orchestrator_dispatch_approvals
          (id, request_key, request_id, actor_sso_id, team_id, source_agent_id, chat_id, target_owner_sso_id,
           input_hash, status, recorded_at, expires_at, display_json)
           VALUES (?, ?, ?, ?, 1, ?, 'old', ?, 'hash', 'expired', '2026-01-03 04:05:06.789', NOW(), ?)`,
        [id, id, id, admin.ssoId, sourceBox, worker.ssoId, JSON.stringify({ workspace: 'chat', taskName: 'cursor fixture' })]);
      }
      const params = new URLSearchParams({ view: 'history', q: 'cursor fixture' });
      const firstPage = await center.listApprovals(worker.ssoId, params);
      assert.equal(firstPage.items.length, 30);
      params.set('cursor', firstPage.nextCursor);
      const lastPage = await center.listApprovals(worker.ssoId, params);
      assert.equal(lastPage.nextCursor, null);
      assert.deepEqual([...firstPage.items, ...lastPage.items].map(row => row.id), ids);
      assert.equal((await center.listApprovals(admin.ssoId, params)).items.length, 0);
      params.set('cursor', 'bad');
      await assert.rejects(center.listApprovals(worker.ssoId, params), { status: 400 });
    });

    await t.test('Orca dispatch requires registrant approval, never redelivers and scopes the conversation', async () => {
      const connectors = load('module/orca/service.ts');
      const { receiveOrcaOperation } = load('module/orca/receiver.ts');
      const history = load('module/orca/history.ts');
      const link = await connectors.issueRegistration(1, [worker.ssoId]);
      const { workerToken } = await connectors.registerConnector(link.token, { name: 'Builder', device: 'Lab' });
      let grantId;
      const receive = (operation, payload = {}) => receiveOrcaOperation(workerToken, { operation, grantId, ...payload });
      const dispatch = { operation: 'dispatch-orca', requestId: randomUUID(), text: '实现测试功能', botId: link.id, requirementId: 17 };
      const receipt = async input => (await submit({ operation: 'receipt', requestId: input.requestId })).body;
      assert.equal((await submit({ operation: 'agents' })).body.orcaBots[0].canDispatch, false);
      await assert.rejects(submit(dispatch), { status: 409 });
      grantId = (await receive('enable')).grantId;
      await assert.rejects(submit(dispatch), { status: 404 });
      await query("INSERT INTO weacon_requirements (id,team_id,owner_sso_id,name) VALUES (17,1,?,'Orca development')", [admin.ssoId]);
      const directory = (await submit({ operation: 'agents' })).body.orcaBots;
      assert.equal(directory[0].canDispatch, true);
      assert.equal(directory[0].id, link.id);
      assert.equal(directory[0].ownerName, 'Worker');
      assert.ok(!JSON.stringify(directory).includes(grantId));
      assert.equal((await submit(dispatch)).body.status, 'pending_approval');
      assert.equal((await submit(dispatch)).body.status, 'pending_approval');
      await assert.rejects(checkRollback(query, [{ version: '083' }, { version: '089' }], 16), /Orca 派单和审批/);
      await assert.rejects(submit({ ...dispatch, text: 'changed' }), { status: 409 });
      await assert.rejects(submitFromHost({ operation: 'receipt', requestId: dispatch.requestId }), { status: 404 });
      await tick();
      const card = approvalCards.at(-1);
      assert.equal(card.openId, 'ou_worker');
      assert.match(JSON.stringify(card.card), /Orca Bot.*Builder.*Lab.*Orca development.*实现测试功能/);
      assert.equal((await click(card, 'approve', 'ou_peer')).type, 'error');
      assert.equal((await receive('poll')).job, null);
      assert.deepEqual(await history.listOrcaConversations(1, 17, [admin.ssoId]), []);
      const filtered = await center.listApprovals(worker.ssoId, new URLSearchParams({kind: 'orca'}));
      assert.equal(filtered.items[0].id, card.key);
      assert.equal(filtered.items[0].display.workspace, 'orca');
      await assert.rejects(center.submitDecision(admin.ssoId, card.key, 'approve'), { status: 404 });
      assert.equal((await center.submitDecision(worker.ssoId, card.key, 'approve')).ok, true);
      await tick();
      assert.equal((await receipt(dispatch)).status, 'queued');
      const { job } = await receive('poll');
      assert.equal(job.text, dispatch.text);
      assert.equal((await receive('poll')).job, null);
      const claim = { id: job.id, leaseId: job.leaseId };
      await assert.rejects(receive('renew', { ...claim, leaseId: randomUUID() }), { status: 409 });
      await receive('renew', claim);
      const accepted = { ...claim, messageId: 'mail-1', sessionId: 'orca_session_id:bot-a', status: 'accepted' };
      await receive('report', accepted);
      assert.equal((await receipt(dispatch)).status, 'accepted');
      const reply = { ...accepted, status: 'replied', reply: '已实现 **测试**' };
      await receive('report', reply);
      await receive('report', reply);
      await assert.rejects(receive('report', { ...reply, reply: 'rewrite' }), { status: 409 });
      const result = await receipt(dispatch);
      assert.equal(result.reply, reply.reply);
      assert.match(result.requirementUrl, /requirement=17.*resourceChat=orca-/);
      assert.equal((await submit(dispatch)).body.status, 'replied');
      assert.equal((await receive('poll')).job, null);
      const read = () => history.listOrcaConversations(1, 17, [peer.ssoId]);
      const [task] = await read();
      const chat = task.chats[0];
      assert.equal(chat.status, 'in_review');
      assert.equal(chat.can_continue, false);
      const conversation = () => history.orcaHistory(1, 17, [peer.ssoId], chat.chat_id);
      assert.equal((await conversation())[0].reply, reply.reply);
      await assert.rejects(history.orcaHistory(2, 17, [admin.ssoId], chat.chat_id), { status: 404 });
      await assert.rejects(history.orcaHistory(1, 17, ['not-member'], chat.chat_id), { status: 403 });
      assert.equal((await history.addOrcaCounts(1, [{ id: 17, chat_count: 2 }]))[0].chat_count, 3);

      const follow = { ...dispatch, requestId: randomUUID(), fromRequestId: dispatch.requestId, text: '继续验证' };
      await assert.rejects(submit({ ...follow, requirementId: undefined }), { status: 409 });
      await submit(follow);
      await tick();
      assert.equal((await click(approvalCards.at(-1), 'approve')).type, 'success');
      await tick();
      const next = (await receive('poll')).job;
      assert.equal(next.sessionId, accepted.sessionId);
      assert.equal((await read()).length, 1);
      assert.equal((await conversation()).length, 2);
      await query('UPDATE weacon_orca_jobs SET lease_until = UTC_TIMESTAMP(3) - INTERVAL 1 SECOND WHERE approval_id = ?', [next.id]);
      assert.equal((await receipt(follow)).status, 'unknown');
      assert.equal((await receive('poll')).job, null);
      await assert.rejects(receive('report', { ...reply, id: next.id, leaseId: next.leaseId }), { status: 409 });
      const rejected = { ...dispatch, requestId: randomUUID() };
      await submit(rejected);
      await tick();
      assert.equal((await click(approvalCards.at(-1), 'reject')).type, 'success');
      await tick();
      assert.equal((await receipt(rejected)).status, 'rejected');
      assert.equal((await receive('poll')).job, null);

      const revoked = { ...dispatch, requestId: randomUUID() };
      await submit(revoked);
      await tick();
      await receive('disable');
      assert.notEqual((await receive('enable')).grantId, grantId);
      await assert.rejects(receive('poll'), { status: 403 });
      assert.equal((await click(approvalCards.at(-1), 'approve')).type, 'error');
      assert.equal((await receipt(revoked)).status, 'approval_failed');
      await connectors.disconnect(workerToken);
      await assert.rejects(receive('poll'), { status: 401 });
      assert.equal((await conversation()).length, 2);
      await query('DELETE FROM weacon_requirements WHERE id = 17');
      await assert.rejects(conversation(), { status: 404 });
    });

    const hostAgent = { ...call, requestId: randomUUID() };
    assert.equal((await submitFromHost(hostAgent)).body.status, 'pending_approval');
    const hostApproval = await approval.readOrchestratorApproval(host, hostAgent.requestId);
    assert.equal(hostApproval.chat_id, '');
    await assert.rejects(approval.readOrchestratorApproval(second, hostAgent.requestId), { status: 404 });
    await tick();
    assert.equal((await click(approvalCards.at(-1), 'approve')).type, 'success');
    await tick();
    const hostAgentDispatch = scheduledAgentDispatches.at(-1);
    await agentDispatch.runAgentTaskDispatch(hostAgentDispatch);
    assert.equal((await submitFromHost({ operation: 'receipt', requestId: hostAgent.requestId })).body.status, 'queued');
    const hostAgentChat = await queryOne('SELECT chat_id, first_message_id FROM weacon_agent_task_dispatches WHERE id = ?', [hostAgentDispatch]);
    assert.equal(await queryOne('SELECT 1 FROM weacon_chat_creation_links WHERE target_chat_id = ?', [hostAgentChat.chat_id]), null);
    await agentDispatch.validateAgentTaskFirstTurn(hostAgentDispatch, hostAgentChat.chat_id, hostAgentChat.first_message_id);

    await t.test('approval pins a team requirement without switching a bound workspace', async (t) => {
      await connection.query(`
        ALTER TABLE weacon_requirements ADD COLUMN association_values json,
          ADD COLUMN feishu_chat_id varchar(128);
        CREATE TABLE weacon_team_collaboration_configs (team_id bigint, requirement_association_fields json);
      `);
      const create = { operation: 'requirement-create', name: 'Planned', requestId: randomUUID() };
      const planned = (await submitFromHost(create)).body;
      assert.equal(planned.teamId, 1);
      assert.equal((await submitFromHost(create)).body.requirementId, planned.requirementId);
      const directory = (await submitFromHost({ operation: 'requirement-list' })).body;
      assert.deepEqual(directory.requirements.map(entry => entry.name), ['Planned']);
      const fromUrl = { operation: 'requirement-create-from-url', meegoUrl: 'https://meego.feishu.cn/demo/story/detail/900',
        name: 'Manual plan', requestId: randomUUID() };
      const direct = (await submitFromHost(fromUrl)).body;
      assert.equal(direct.requirement.meegoSource, 'manual');
      assert.equal(direct.requirement.name, fromUrl.name);
      assert.equal((await submit({ ...fromUrl, requestId: randomUUID(), name: undefined })).body.requirementId, direct.requirementId);
      await assert.rejects(operations.executeOrchestratorOperation(host, worker, create), { status: 403 });
      await query(`INSERT INTO weacon_requirements (id, team_id, owner_sso_id, name)
        VALUES (70, 1, ?, 'Test requirement'), (71, 2, ?, 'Another team')`, [admin.ssoId, admin.ssoId]);
      const req = { ...call, operation: 'dispatch-agent-requirement', requirementId: 70, requestId: randomUUID() };
      await assert.rejects(submitFromHost({ ...req, requirementId: 0 }), { status: 400 });
      await assert.rejects(submitFromHost({ ...req, requirementId: 71 }), { status: 403 });
      await assert.rejects(submitFromHost(req), { status: 409 });
      await query('UPDATE weacon_tasks SET requirement_id = 70 WHERE task_id = ?', [workerTask]);
      await t.test('existing Task visibility is disclosed without changing the grant or exposing other teams', async () => {
        for (const base of [hostSend, call]) {
          const linked = { ...base, requestId: randomUUID() };
          await submitFromHost(linked);
          await tick();
          const card = approvalCards.at(-1);
          assert.match(JSON.stringify(card.card), /Test requirement.*只读查看/);
          const detail = await center.approvalDetail(worker.ssoId, card.key);
          assert.equal(detail.display.requirementId, 70);
          assert.equal(detail.linkedRequirementId, 70);
          assert.equal(detail.display.requirementName, 'Test requirement');
          const input = approval.readApprovalInput(await approval.readOrchestratorApproval(host, linked.requestId));
          assert.equal(input.grant.requirementId, undefined);
          assert.equal((await center.submitDecision(worker.ssoId, card.key, 'reject')).ok, true);
        }
        await query('UPDATE weacon_tasks SET requirement_id = 71 WHERE task_id = ?', [workerTask]);
        await submitFromHost({ ...hostSend, requestId: randomUUID() });
        await tick();
        const card = approvalCards.at(-1);
        const outside = await center.approvalDetail(worker.ssoId, card.key);
        assert.equal(outside.display.otherTeamVisible, true);
        assert.equal(outside.display.requirementId, undefined);
        assert.equal(outside.linkedRequirementId, undefined);
        assert.doesNotMatch(JSON.stringify([card, outside]), /Another team|#71/);
        await query('UPDATE weacon_tasks SET requirement_id = 70 WHERE task_id = ?', [workerTask]);
        assert.equal((await center.submitDecision(worker.ssoId, card.key, 'approve')).ok, false);
      });
      assert.equal((await submitFromHost(req)).body.status, 'pending_approval');
      await assert.rejects(submitFromHost({ ...req, requirementId: 71 }), { status: 409 });
      await tick();
      const linkedCard = approvalCards.at(-1);
      assert.match(linkedCard.card.body.elements[0].text.content, /#70 Test requirement/);
      assert.match(JSON.stringify(linkedCard.card), /custom\/requirements\?requirement=70&view=work/);
      assert.match(JSON.stringify(linkedCard.card), /团队成员可只读查看/);
      await query('UPDATE weacon_requirements SET deleted_at = NOW() WHERE id = 70');
      assert.equal((await click(linkedCard, 'approve')).type, 'error');
      await query('UPDATE weacon_requirements SET deleted_at = NULL WHERE id = 70');
      const again = { ...req, requestId: randomUUID() };
      await submitFromHost(again);
      await tick();
      assert.equal((await click(approvalCards.at(-1), 'approve')).type, 'success');
      await tick();
      const id = scheduledAgentDispatches.at(-1);
      await agentDispatch.runAgentTaskDispatch(id);
      const row = await queryOne('SELECT chat_id, first_message_id FROM weacon_agent_task_dispatches WHERE id = ?', [id]);
      await agentDispatch.validateAgentTaskFirstTurn(id, row.chat_id, row.first_message_id);
      await query('UPDATE weacon_tasks SET requirement_id = NULL WHERE task_id = ?', [workerTask]);
      await assert.rejects(agentDispatch.validateAgentTaskFirstTurn(id, row.chat_id, row.first_message_id), { status: 409 });
    });

    // The parent is lineage only. A host cannot claim another Chat as its source.
    const parent = await withWeaconTransaction(tx => ledger.commitChatCreation({
      actorSsoId: admin.ssoId, requestId: randomUUID(), agentId: sourceBox, inputHash: 'a'.repeat(64),
    }, tx, async chatId => {
      await tx.execute("INSERT INTO weacon_task_chats (chat_id,task_id,owner_sso_id,provider,title) VALUES (?,?,?,'codex','Plan')",
        [chatId, task, admin.ssoId]);
      return { taskId: task, devboxId: sourceBox, provider: 'codex' };
    }));
    const selected = (await submitFromHost({ operation: 'agents' })).body.agents[0].devboxes[0];
    const pinned = { ...call, operation: 'dispatch-agent-targeted', ...selected,
      parentChatId: parent.body.chatId, requestId: randomUUID() };
    await assert.rejects(submitFromHost({ ...pinned, parentChatId: second.chatId }), { status: 409 });
    await assert.rejects(submitFromHost({ ...pinned, devboxId: sourceBox }), { status: 409 });
    await assert.rejects(submitFromHost({ ...pinned, targetVersion: undefined }), { status: 400 });
    await assert.rejects(submitFromHost({ ...pinned, targetVersion: '0'.repeat(64) }), { status: 409 });
    assert.equal((await submitFromHost(pinned)).body.status, 'pending_approval');
    await assert.rejects(submitFromHost({ ...pinned, parentChatId: undefined }), { status: 409 });
    await tick();
    const plannedCard = approvalCards.at(-1);
    assert.match(JSON.stringify(plannedCard.card), /worker-box/);
    assert.equal((await click(plannedCard, 'approve')).type, 'success');
    await tick();
    const pinnedId = scheduledAgentDispatches.at(-1);
    await agentDispatch.runAgentTaskDispatch(pinnedId);
    const pinnedReceipt = (await submitFromHost({ operation: 'receipt', requestId: pinned.requestId })).body;
    assert.equal(pinnedReceipt.status, 'queued');
    assert.equal(pinnedReceipt.chatId, undefined);
    assert.equal(pinnedReceipt.chatLinkError.code, 'CHAT_LINK_RESTRICTED');
    const child = await queryOne('SELECT chat_id,first_message_id FROM weacon_agent_task_dispatches WHERE id = ?', [pinnedId]);
    assert.deepEqual(await queryOne('SELECT source_chat_id, creation_kind FROM weacon_chat_creation_links WHERE target_chat_id = ?', [child.chat_id]),
      { source_chat_id: parent.body.chatId, creation_kind: 'agent_workspace_mention' });
    assert.equal((await queryOne('SELECT session_id FROM weacon_task_chats WHERE chat_id = ?', [parent.body.chatId])).session_id, null);
    await agentDispatch.validateAgentTaskFirstTurn(pinnedId, child.chat_id, child.first_message_id);
    await query('UPDATE weacon_task_chats SET session_id = ? WHERE chat_id = ?', ['started', parent.body.chatId]);
    await assert.rejects(agentDispatch.validateAgentTaskFirstTurn(pinnedId, child.chat_id, child.first_message_id), { status: 409 });
    await query('UPDATE weacon_task_chats SET session_id = NULL WHERE chat_id = ?', [parent.body.chatId]);
    await query('DELETE FROM weacon_team_digital_employee_configs WHERE team_id = 1 AND slot = 12');
    await assert.rejects(agentDispatch.validateAgentTaskFirstTurn(pinnedId, child.chat_id, child.first_message_id), { status: 409 });

    await t.test('legacy unpinned approvals cannot authorize a new dispatch', async () => {
      const old = { ...hostAgent, requestId: randomUUID() };
      await submitFromHost(old);
      await tick();
      const card = approvalCards.at(-1);
      await query(`UPDATE weacon_orchestrator_dispatch_approvals
        SET input_json = JSON_REMOVE(input_json, '$.grant.approvalDevice') WHERE id = ?`, [card.key]);
      assert.equal((await click(card, 'approve')).type, 'error');
      assert.equal((await submitFromHost(old)).body.status, 'approval_failed');
      assert.equal(await queryOne('SELECT id FROM weacon_agent_task_dispatches WHERE request_id = ?', [card.key]), null);
    });

    await t.test('the selected machine owner alone approves, independently of the Agent and Task owner', async () => {
      const transfer = user => query('UPDATE weacon_agents SET owner_sso_id = ? WHERE agent_id = ?', [user.ssoId, workerBox]);
      await query("UPDATE weacon_users SET name = 'Peer' WHERE sso_id = ?", [peer.ssoId]);
      await query('UPDATE weacon_tasks SET requirement_id = 70 WHERE task_id = ?', [workerTask]);
      await transfer(peer);
      teamBoxes = [workerBox, sourceBox];
      try {
        const before = approvalCards.length;
        const input = { agentConfigId: 102, requirementId: 70 };
        const plan = (await submitFromHost({ ...input, operation: 'plan-agent' })).body;
        assert.equal(plan.approverName, 'Peer');
        assert.equal(plan.approverMemberId, 7);
        assert.match(plan.approvalVersion, /^[a-f0-9]{64}$/);
        assert.doesNotMatch(JSON.stringify(plan), /worker-box|peer@example|repoDetails/);
        assert.equal(approvalCards.length, before);
        const dispatch = { ...input, operation: 'dispatch-agent-planned', text: 'Review', requestId: randomUUID(),
          parentChatId: parent.body.chatId, approvalVersion: plan.approvalVersion };
        await transfer(worker);
        await assert.rejects(submitFromHost(dispatch), { status: 409 });
        assert.equal(await approval.readOrchestratorApproval(host, dispatch.requestId), null);
        await transfer(peer);
        assert.equal((await submitFromHost(dispatch)).body.approverName, 'Peer');
        await tick();
        const card = approvalCards.at(-1);
        assert.equal(card.openId, 'ou_peer');
        assert.match(JSON.stringify(card.card), /自动选机已锁定 worker-box/);
        assert.equal((await click(card, 'approve')).type, 'error');
        await assert.rejects(center.submitDecision(worker.ssoId, card.key, 'approve'), { status: 404 });
        const detail = await center.approvalDetail(peer.ssoId, card.key);
        assert.equal(detail.devboxId, workerBox);
        assert.equal(detail.display.approvedByDevboxOwner, true);
        await transfer(worker);
        assert.equal((await click(card, 'approve', 'ou_peer')).type, 'error');
        assert.equal((await submitFromHost(dispatch)).body.status, 'approval_failed');
        await transfer(peer);

        // The owner of the original Task remains the dispatch account.
        const reuse = { ...input, operation: 'dispatch-agent-task', parentChatId: parent.body.chatId, taskId: workerTask,
          requestId: randomUUID(), text: 'Change style' };
        await submitFromHost(reuse);
        await tick();
        const next = approvalCards.at(-1);
        assert.equal(next.openId, 'ou_peer');
        assert.ok((await center.submitDecision(peer.ssoId, next.key, 'approve')).ok);
        await tick();
        const id = scheduledAgentDispatches.at(-1);
        await agentDispatch.runAgentTaskDispatch(id);
        const job = await queryOne('SELECT * FROM weacon_agent_task_dispatches WHERE id = ?', [id]);
        assert.equal(job.actor_sso_id, worker.ssoId);
        assert.equal(job.bound_task_id, workerTask);
        assert.equal(job.status, 'queued');
        assert.equal((await center.approvalDetail(peer.ssoId, next.key)).dispatch, 'queued');
        await agentDispatch.validateAgentTaskFirstTurn(id, job.chat_id, job.first_message_id);
        await transfer(worker);
        await assert.rejects(agentDispatch.validateAgentTaskFirstTurn(id, job.chat_id, job.first_message_id), { status: 409 });
        await query("UPDATE weacon_chat_message_queue SET status = 'succeeded' WHERE message_id = ?", [job.first_message_id]);
        const receipt = (await submitFromHost({ operation: 'receipt', requestId: reuse.requestId })).body;
        assert.equal(receipt.approverName, 'Peer');
        assert.equal(receipt.chatId, job.chat_id);
        assert.equal(receipt.devboxId, undefined);
        const follow = (await submitFromHost({ ...input, operation: 'plan-agent', parentChatId: reuse.parentChatId,
          fromRequestId: reuse.requestId })).body;
        assert.equal(follow.approverName, 'Worker');
      } finally {
        teamBoxes = [workerBox];
        await transfer(worker);
      }
    });

    await t.test('Agent-only dispatch needs no share and pins the real owner through the first turn', async () => {
      // The Agent creator, Orchestrator and private DevBox owner are three different users.
      await query('DELETE FROM weacon_devbox_team_shares WHERE team_id = 1 AND agent_id = ?', [workerBox]);
      await query('UPDATE weacon_agents SET owner_sso_id = ? WHERE agent_id = ?', [peer.ssoId, workerBox]);
      const plan = { operation: 'plan-agent', agentConfigId: 102, requirementId: 70 };
      const dispatch = async (input) => {
        const request = { agentConfigId: 102, requirementId: 70, requestId: randomUUID(), text: 'Review', ...input };
        const result = (await submitFromHost(request)).body;
        assert.equal(result.status, 'pending_approval');
        assert.equal(result.approverName, 'Peer');
        await assert.rejects(rollback(13), /Agent 派单和审批/);
        await tick();
        const card = approvalCards.at(-1);
        assert.equal(card.openId, 'ou_peer');
        assert.equal((await click(card, 'approve', 'ou_peer')).type, 'success');
        await tick();
        const id = scheduledAgentDispatches.at(-1);
        assert.equal(id, card.key);
        const advance = async () => {
          await query('UPDATE weacon_agent_task_dispatches SET next_attempt_at = NOW() WHERE id = ?', [id]);
          await agentDispatch.runAgentTaskDispatch(id);
          return queryOne('SELECT * FROM weacon_agent_task_dispatches WHERE id = ?', [id]);
        };
        return { request, advance };
      };
      try {
        const start = dispatches.length;
        await assert.rejects(submitFromHost(plan), { status: 409 });
        assert.equal(dispatches.length, start);
        await authorize(peer, 102, [workerBox]);
        const preview = (await submitFromHost(plan)).body;
        assert.equal(preview.approverMemberId, 7);
        assert.doesNotMatch(JSON.stringify(preview), /worker-box|peer@example|repoDetails/);
        assert.deepEqual((await submitFromHost({ operation: 'agents' })).body.agents.map(a => a.devboxes), [[], []]);
        assert.deepEqual(await access.listOrchestratorDevices(1), []);
        await assert.rejects(submitFromHost({ operation: 'targets', devboxId: workerBox }), { status: 404 });
        await assert.rejects(submitFromHost({ ...plan, agentConfigId: 101 }), { status: 409 });
        await assert.rejects(submitFromHost({ ...plan, taskId: workerTask }), { status: 409 });
        await assert.rejects(submitFromHost({ ...plan, ...directory.agents[1].devboxes[0] }), { status: 409 });
        assert.ok(dispatches.slice(start).every(d => ['aiagent-capabilities', 'repo-list'].includes(d.type)));
        const fresh = await dispatch({ operation: 'dispatch-agent-planned', approvalVersion: preview.approvalVersion });
        const creating = await fresh.advance();
        assert.equal(creating.status, 'creating');
        await assert.rejects(rollback(13), /Agent 派单和审批/);
        assert.equal(creating.devbox_id, workerBox);
        assert.equal(creating.actor_sso_id, worker.ssoId);
        assert.equal((await fresh.advance()).status, 'initializing');
        assert.deepEqual(dispatches.slice(start).filter(d => d.type === 'task-create').map(d => d.id), [workerBox]);
        await query("UPDATE weacon_tasks SET status = 'ready', worktree_status = 'ready', setup_status = 'succeeded' WHERE task_id = ?", [creating.task_id]);
        const queued = await fresh.advance();
        assert.equal(queued.status, 'queued');
        await agentDispatch.validateAgentTaskFirstTurn(queued.id, queued.chat_id, queued.first_message_id);
        await query("UPDATE weacon_chat_message_queue SET status = 'succeeded' WHERE message_id = ?", [queued.first_message_id]);
        const follow = await dispatch({ operation: 'dispatch-agent-task', fromRequestId: fresh.request.requestId });
        const reused = await follow.advance();
        assert.equal(reused.status, 'queued');
        assert.equal(reused.bound_task_id, creating.task_id);
        await agentDispatch.validateAgentTaskFirstTurn(reused.id, reused.chat_id, reused.first_message_id);
        await authorize(peer, 101, { devboxId: workerBox, taskId: workerTask });
        const bound = await dispatch({ operation: 'dispatch-agent-requirement', agentConfigId: 101 });
        const existing = await bound.advance();
        assert.equal(existing.status, 'queued');
        assert.equal(existing.bound_task_id, workerTask);
        await agentDispatch.validateAgentTaskFirstTurn(existing.id, existing.chat_id, existing.first_message_id);
        assert.equal(dispatches.slice(start).filter(d => d.type === 'task-create').length, 1);
        assert.equal(await queryOne('SELECT 1 FROM weacon_devbox_team_shares WHERE agent_id = ?', [workerBox]), null);
        await authorize(peer, 101, null);
        await assert.rejects(agentDispatch.validateAgentTaskFirstTurn(existing.id, existing.chat_id, existing.first_message_id), { status: 409 });
        await query("UPDATE weacon_team_members SET role = 'member' WHERE id = 7");
        await assert.rejects(agentDispatch.validateAgentTaskFirstTurn(reused.id, reused.chat_id, reused.first_message_id), { status: 409 });
        await assert.rejects(submitFromHost(plan), { status: 409 });
        await query("UPDATE weacon_team_members SET role = 'admin' WHERE id = 7");
        // Revocation after reservation must stop task-create, even when the
        // owner has since enabled a different authorization for this machine.
        const reserved = await dispatch({ operation: 'dispatch-agent-requirement' });
        const blocked = await reserved.advance();
        assert.equal(blocked.status, 'creating');
        await authorize(peer, 102, []);
        await query('INSERT INTO weacon_devbox_team_shares VALUES (?,1)', [workerBox]);
        assert.equal((await reserved.advance()).status, 'failed');
        assert.equal((await queryOne('SELECT status FROM weacon_tasks WHERE task_id = ?', [blocked.task_id])).status, 'failed');
        assert.equal(dispatches.slice(start).filter(d => d.type === 'task-create').length, 1);
        await query('DELETE FROM weacon_devbox_team_shares WHERE team_id = 1 AND agent_id = ?', [workerBox]);
        await authorize(peer, 102, [workerBox]);
        const pending = { operation: 'dispatch-agent-requirement', agentConfigId: 102, requirementId: 70, text: 'New', requestId: randomUUID() };
        await submitFromHost(pending);
        await tick();
        const before = scheduledAgentDispatches.length;
        await authorize(peer, 102, []);
        assert.equal((await click(approvalCards.at(-1), 'approve', 'ou_peer')).type, 'error');
        await tick();
        assert.equal(scheduledAgentDispatches.length, before);
        assert.equal((await submitFromHost(pending)).body.status, 'approval_failed');
        await assert.rejects(agentDispatch.validateAgentTaskFirstTurn(queued.id, queued.chat_id, queued.first_message_id), { status: 409 });
      } finally {
        await query('DELETE FROM weacon_agent_devbox_grants WHERE devbox_id = 12');
        await query("UPDATE weacon_team_members SET role = 'admin' WHERE id = 7");
        await query('UPDATE weacon_agents SET owner_sso_id = ? WHERE agent_id = ?', [worker.ssoId, workerBox]);
        await query('INSERT INTO weacon_devbox_team_shares VALUES (?,1)', [workerBox]);
      }
    });

    await t.test('a team Agent can open fresh Chats in the same approved Task without a digital employee device share', async (t) => {
      await query('UPDATE weacon_tasks SET requirement_id = 70 WHERE task_id = ?', [workerTask]);
      const tasksBefore = await query('SELECT task_id FROM weacon_tasks ORDER BY task_id');
      const requestsBefore = dispatches.length;
      const reuse = { operation: 'dispatch-agent-task', agentConfigId: 102, text: 'Fix warning style',
        requirementId: 70, parentChatId: parent.body.chatId, taskId: workerTask, requestId: randomUUID() };
      const change = overrides => submitFromHost({ ...reuse, requestId: randomUUID(), ...overrides });
      await assert.rejects(change({ taskId: undefined }), { status: 400 });
      await assert.rejects(change({ operation: 'dispatch-agent-requirement' }), { status: 400 });
      await assert.rejects(change({ requirementId: undefined }), { status: 400 });
      await assert.rejects(change({ requirementId: 71 }), { status: 403 });
      await assert.rejects(change({ taskId: task }), { status: 409 });
      await assert.rejects(change({ agentConfigId: 101, taskId: task }), { status: 409 });
      await query('UPDATE weacon_tasks SET owner_sso_id = ? WHERE task_id = ?', [admin.ssoId, workerTask]);
      await assert.rejects(change({}), { status: 409 });
      await query('UPDATE weacon_tasks SET owner_sso_id = ? WHERE task_id = ?', [worker.ssoId, workerTask]);
      assert.equal((await submitFromHost(reuse)).body.status, 'pending_approval');
      assert.equal((await submitFromHost(reuse)).body.status, 'pending_approval');
      await assert.rejects(submitFromHost({ ...reuse, taskId: task }), { status: 409 });
      await tick();
      const originalCard = approvalCards.at(-1);
      assert.match(JSON.stringify(originalCard.card), /复用 Task.*Worker/);
      assert.match(JSON.stringify(originalCard.card), /新建独立对话.*未提交的改动/);
      assert.match(JSON.stringify(originalCard.card), /Task ID  worker-task/);
      await t.test('reading or attempting approval while offline preserves the same reusable Task request', async () => {
        const detail = () => center.approvalDetail(worker.ssoId, originalCard.key);
        assert.equal((await detail()).text, reuse.text);
        await query('UPDATE weacon_agents SET last_report_at = NOW() - INTERVAL 6 MINUTE WHERE agent_id = ?', [workerBox]);
        try {
          const blocked = await detail();
          assert.equal(blocked.status, 'pending');
          assert.match(blocked.unavailable, /离线/);
          assert.equal(blocked.text, undefined);
          assert.equal((await center.submitDecision(worker.ssoId, originalCard.key, 'approve')).ok, false);
          assert.equal((await click(originalCard, 'approve')).type, 'warning');
          await query('UPDATE weacon_orchestrator_dispatch_approvals SET next_attempt_at = NOW() WHERE id = ?', [originalCard.key]);
          await tick();
          const stored = await approval.readOrchestratorApproval(host, reuse.requestId);
          assert.equal(stored.status, 'pending');
          assert.equal(stored.decision, null);
          assert.equal(stored.failure_code, null);
          assert.equal(approval.readApprovalInput(stored).text, reuse.text);
        } finally {
          await query('UPDATE weacon_agents SET last_report_at = NOW() WHERE agent_id = ?', [workerBox]);
        }
        assert.equal((await detail()).text, reuse.text);
      });
      assert.equal((await click(originalCard, 'approve', 'ou_other')).type, 'error');
      assert.equal((await click(originalCard, 'approve')).type, 'success');
      await tick();
      async function finish() {
        const id = scheduledAgentDispatches.at(-1);
        const before = await queryOne('SELECT * FROM weacon_agent_task_dispatches WHERE id = ?', [id]);
        assert.equal(before.bound_task_id, workerTask);
        assert.equal(before.task_id, null);
        assert.equal(before.status, 'initializing');
        await agentDispatch.runAgentTaskDispatch(id);
        const row = await queryOne('SELECT * FROM weacon_agent_task_dispatches WHERE id = ?', [id]);
        assert.equal(row.status, 'queued');
        await agentDispatch.validateAgentTaskFirstTurn(id, row.chat_id, row.first_message_id);
        assert.equal((await queryOne('SELECT task_id FROM weacon_task_chats WHERE chat_id = ?', [row.chat_id])).task_id, workerTask);
        assert.equal((await queryOne('SELECT source_chat_id FROM weacon_chat_creation_links WHERE target_chat_id = ?', [row.chat_id])).source_chat_id,
          parent.body.chatId);
        return row;
      }
      const first = await finish();
      const follow = { taskId: undefined, fromRequestId: reuse.requestId };
      await assert.rejects(change(follow), { status: 409 });
      await query("UPDATE weacon_chat_message_queue SET status = 'succeeded' WHERE message_id = ?", [first.first_message_id]);
      const read = async (requestId = reuse.requestId) => (await submitFromHost({ operation: 'receipt', requestId })).body;
      const receipt = await read();
      assert.equal(receipt.status, 'succeeded');
      assert.equal(receipt.taskId, workerTask);
      assert.equal(receipt.chatId, first.chat_id);
      assert.equal(receipt.chatUrl, `/tasks?task=${workerTask}&chat=${first.chat_id}`);
      assert.equal(receipt.devboxId, undefined);
      assert.equal(receipt.chatLinkError, undefined);
      assert.deepEqual((await submitFromHost(reuse)).body, receipt);
      const restricted = async () => {
        const hidden = await read();
        assert.equal(hidden.status, 'succeeded');
        assert.equal(hidden.chatLinkError.code, 'CHAT_LINK_RESTRICTED');
        assert.match(hidden.chatLinkError.message, /审批/);
        for (const key of ['taskId', 'chatId', 'chatUrl', 'devboxId']) assert.ok(!(key in hidden));
      };
      await query('UPDATE weacon_requirements SET deleted_at = NOW() WHERE id = 70');
      await restricted();
      await query('UPDATE weacon_requirements SET deleted_at = NULL WHERE id = 70');
      await query('UPDATE weacon_tasks SET requirement_id = 71 WHERE task_id = ?', [workerTask]);
      await restricted();
      await query('UPDATE weacon_tasks SET requirement_id = 70 WHERE task_id = ?', [workerTask]);
      await query('UPDATE weacon_task_chats SET task_id = ? WHERE chat_id = ?', [task, first.chat_id]);
      await restricted();
      await query('UPDATE weacon_task_chats SET task_id = ? WHERE chat_id = ?', [workerTask, first.chat_id]);
      // Linking the Task later does not retroactively authorize an unrelated dispatch.
      assert.equal((await read(pinned.requestId)).chatLinkError.code, 'CHAT_LINK_RESTRICTED');
      await assert.rejects(change({ ...follow, parentChatId: undefined }), { status: 409 });
      await assert.rejects(change({ ...follow, taskId: task }), { status: 409 });
      await assert.rejects(change({ ...follow, agentConfigId: 101 }), { status: 409 });
      await assert.rejects(submit({ ...reuse, ...follow, requestId: randomUUID() }), { status: 409 });
      // A successful pre-upgrade 'new' dispatch stored its workspace in task_id.
      await query(`UPDATE weacon_agent_task_dispatches SET task_id = bound_task_id, bound_task_id = NULL,
        orchestrator_agent_grant = JSON_REMOVE(orchestrator_agent_grant, '$.workspace') WHERE id = ?`, [first.id]);
      assert.deepEqual(await read(), receipt);
      // Before the approval device snapshot, the dispatch ID was independent.
      await query(`UPDATE weacon_agent_task_dispatches SET id = ?,
        orchestrator_agent_grant = JSON_REMOVE(orchestrator_agent_grant, '$.approvalDevice') WHERE id = ?`, [randomUUID(), first.id]);
      assert.equal((await read()).chatId, first.chat_id);
      await query('UPDATE weacon_agents SET last_report_at = DATE_SUB(NOW(), INTERVAL 1 HOUR) WHERE agent_id = ?', [workerBox]);
      await assert.rejects(change(follow), { status: 409 });
      await query('UPDATE weacon_agents SET last_report_at = NOW() WHERE agent_id = ?', [workerBox]);
      const next = (await change(follow)).body;
      assert.equal(next.status, 'pending_approval');
      await tick();
      assert.equal((await click(approvalCards.at(-1), 'approve')).type, 'success');
      await tick();
      const second = await finish();
      assert.notEqual(first.chat_id, second.chat_id);
      const nextReceipt = await read(next.requestId);
      assert.equal(nextReceipt.taskId, workerTask);
      assert.equal(nextReceipt.chatUrl, `/tasks?task=${workerTask}&chat=${second.chat_id}`);
      assert.equal(nextReceipt.devboxId, undefined);
      await query('UPDATE weacon_tasks SET requirement_id = NULL WHERE task_id = ?', [workerTask]);
      await restricted();
      await assert.rejects(agentDispatch.validateAgentTaskFirstTurn(second.id, second.chat_id, second.first_message_id), { status: 409 });
      await query('UPDATE weacon_tasks SET requirement_id = 70 WHERE task_id = ?', [workerTask]);
      assert.deepEqual(await query('SELECT task_id FROM weacon_tasks ORDER BY task_id'), tasksBefore);
      assert.ok(dispatches.slice(requestsBefore).every(d => d.type === 'aiagent-capabilities'));
      assert.equal((await queryOne('SELECT bound_workspace FROM weacon_agent_configs WHERE id = 102')).bound_workspace, null);
      await change(follow);
      await tick();
      await query('UPDATE weacon_tasks SET archived_at = NOW() WHERE task_id = ?', [workerTask]);
      assert.equal((await click(approvalCards.at(-1), 'approve')).type, 'error');
      await assert.rejects(change(follow), { status: 409 });
      await query('UPDATE weacon_tasks SET archived_at = NULL WHERE task_id = ?', [workerTask]);
      await query('DELETE FROM weacon_agent_config_devboxes WHERE agent_config_id = 102 AND agent_id = ?', [workerBox]);
      await assert.rejects(agentDispatch.validateAgentTaskFirstTurn(second.id, second.chat_id, second.first_message_id), { status: 409 });
      await assert.rejects(change(follow), { status: 409 });
      await query('INSERT INTO weacon_agent_config_devboxes VALUES (102,?,1)', [workerBox]);
      await share(admin, 102, false);
      await restricted();
      await share(admin, 102, true);
      await restricted();
      await assert.rejects(change(follow), { status: 409 });
      await query('DELETE FROM weacon_agent_configs WHERE id = 102');
      await restricted();
    });

    await t.test('a personal Agent dispatch stays on the sharing owner’s machine and still requires approval', async () => {
      await share(worker, 104, true);
      const request = { ...call, agentConfigId: 104, requestId: randomUUID() };
      try {
        assert.equal((await submitFromHost(request)).body.status, 'pending_approval');
        await tick();
        const card = approvalCards.at(-1);
        assert.equal(card.openId, 'ou_worker');
        assert.equal((await center.approvalDetail(worker.ssoId, card.key)).display.agentScope, 'personal');
        assert.equal((await click(card, 'approve')).type, 'success');
        await tick();
        const id = scheduledAgentDispatches.at(-1);
        await agentDispatch.runAgentTaskDispatch(id);
        const row = await queryOne('SELECT * FROM weacon_agent_task_dispatches WHERE id = ?', [id]);
        assert.equal(row.status, 'queued');
        assert.equal(row.devbox_id, workerBox);
        assert.equal(row.actor_sso_id, worker.ssoId);
        await agentDispatch.validateAgentTaskFirstTurn(id, row.chat_id, row.first_message_id);
      } finally {
        await share(worker, 104, false);
      }
    });

    await share(admin, 101, false);
    await assert.rejects(agentDispatch.validateAgentTaskFirstTurn(queued.id, queued.chat_id, queued.first_message_id), { status: 404 });
    await share(admin, 101, true);
    await assert.rejects(agentDispatch.validateAgentTaskFirstTurn(queued.id, queued.chat_id, queued.first_message_id), { status: 409 });
    await query('DELETE FROM weacon_agent_configs WHERE id = 101');
    await assert.rejects(agentDispatch.validateAgentTaskFirstTurn(queued.id, queued.chat_id, queued.first_message_id), { status: 404 });

    const { getTeamDigitalEmployeeConfig, listOrchestratorTasks, removeOrchestrator, saveOrchestrator } = load('module/team-digital-employees/service.ts');
    const config = { devboxId: sourceBox, taskId: 'other-task', provider: 'codex', teamAgentId: 103 };
    const teamTwo = (turn = turns[0]) => access.authorizeOrchestratorSource(2, sourceBox, admin.ssoId, turn);
    await saveOrchestrator(2, admin, { ...config, enabled: false });
    await assert.rejects(teamTwo(), { status: 403 });
    await query("UPDATE weacon_tasks SET worktree_status = 'creating' WHERE task_id = 'other-task'");
    assert.equal((await saveOrchestrator(2, admin, config)).enabled, true);
    const saved = await teamTwo();
    await saveOrchestrator(2, admin, { ...config, taskId: task });
    await access.requireCurrentOrchestrator(saved);
    await assert.rejects(removeOrchestrator(2, worker), { status: 403 });
    await removeOrchestrator(2, admin);
    await assert.rejects(teamTwo(), { status: 403 });
    await assert.rejects(access.requireCurrentOrchestrator(saved), { status: 403 });
    await saveOrchestrator(2, admin, config);
    assert.notEqual((await teamTwo()).revision, saved.revision);

    const emptyBox = 'no-task-box';
    await query("INSERT INTO weacon_agents (id,agent_id,owner_sso_id,ip,port) VALUES (13,?,?,'127.0.0.1',9)", [emptyBox, admin.ssoId]);
    assert.deepEqual(await listOrchestratorTasks(2, admin, emptyBox), []);
    const deviceOnly = await saveOrchestrator(2, admin, { devboxId: emptyBox });
    assert.deepEqual(deviceOnly, { devbox: { id: emptyBox, name: 'no-task-' }, task: null, provider: null, teamAgent: null, enabled: true });
    const settings = await getTeamDigitalEmployeeConfig(2, admin);
    assert.deepEqual(settings.orchestrator, deviceOnly);
    assert.deepEqual(settings.agentShares.shared, []);
    assert.deepEqual(settings.agentShares.options.map(a => a.id), [103]);
    assert.deepEqual(settings.teamAgents, [{ id: 103, name: 'Other team' }]);
    const emptyHost = await access.authorizeOrchestratorHost(2, emptyBox, admin.ssoId);
    const { launchOrchestratorChat } = load('module/team-digital-employees/orchestrator-launch.ts');
    await assert.rejects(launchOrchestratorChat(2, admin, randomUUID()), { status: 409, message: /快捷建聊/ });
    await removeOrchestrator(2, admin);
    await assert.rejects(access.requireCurrentOrchestrator(emptyHost), { status: 403 });
  });

  await query('DELETE FROM weacon_team_members WHERE id = 1');
  await query("INSERT INTO weacon_team_members (id,team_id,user_id,role) VALUES (6,1,?,'admin')", [admin.email]);
  await assert.rejects(access.requireCurrentOrchestrator(first), { status: 403 });
  const rebound = await access.authorizeOrchestratorSource(1, sourceBox, admin.ssoId, turns[0]);
  await query("UPDATE weacon_team_members SET role = 'member' WHERE id = 6");
  await assert.rejects(access.requireCurrentOrchestrator(rebound), { status: 403 });
  await assert.rejects(access.authorizeOrchestratorHost(1, sourceBox, admin.ssoId), { status: 403 });
  await query('DELETE FROM weacon_devbox_team_shares WHERE agent_id = ?', [sourceBox]);
  await assert.rejects(access.requireCurrentOrchestrator(peerSource), { status: 403 });
});
