import { testSocket } from './test-socket.mjs';
if (!testSocket) throw new Error('Run pnpm run test:sql for a disposable MySQL instance');
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import mysql from 'mysql2/promise';
import { groupInitializationLoader } from './group-initialization-test-loader.mjs';

const root = path.resolve(import.meta.dirname, '..');

test('group initialization lifecycle against isolated MySQL', async (t) => {
  const database = `weacon_group_init_test_${randomUUID().replaceAll('-', '')}`;
  const connection = await mysql.createConnection({ socketPath: testSocket, user: 'root', timezone: 'Z' });
  await connection.query(`CREATE DATABASE \`${database}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`);
  const pool = mysql.createPool({ socketPath: testSocket, user: 'root', database, timezone: 'Z', connectionLimit: 12 });
  const adapter = (client) => ({
    query: async (sql, values = []) => (await client.execute(sql, values))[0],
    queryOne: async (sql, values = []) => (await client.execute(sql, values))[0][0] ?? null,
    execute: async (sql, values = []) => (await client.execute(sql, values))[0],
  });
  const db = adapter(pool);
  const rds = { executeWeacon: db.execute, queryWeaconRows: db.query, queryOneWeaconRow: db.queryOne,
    withWeaconTransaction: async (fn) => {
      const client = await pool.getConnection();
      try { await client.beginTransaction(); const result = await fn(adapter(client)); await client.commit(); return result; }
      catch (error) { await client.rollback(); throw error; }
      finally { client.release(); }
    } };
  try {
    // The same statement splitting used by the repository migration runner.
    await connection.query(`USE \`${database}\``);
    for (const file of readdirSync(path.join(root, 'module/rds/migrations')).filter((name) => /^\d+_.*\.sql$/.test(name)).sort()) {
      const sql = readFileSync(path.join(root, 'module/rds/migrations', file), 'utf8');
      for (const statement of sql.split(/;\s*(?:\n|$)/).map((value) => value.trim()).filter(Boolean)) await connection.query(statement);
    }
    const dispatches = [];
    let dispatchStatus = 200;
    let logicalFailure = false;
    let throwBeforeDispatch = false;
    let beforeTaskDispatch;
    const configs = new Map();
    const schema = new Proxy({}, { get: () => async () => true });
    const load = groupInitializationLoader({
      'module/rds': rds, 'module/rds/schema': schema,
      'module/analytics/bot-links': { publicBotTasksUrl: () => 'https://example.test/weacon/tasks' },
      'module/user-bots/credentials': { encryptBotSecret: (value) => value, decryptBotSecret: (value) => value },
      'module/meego': {}, 'module/meego/link': { findMeegoLinkInText: () => null },
      'module/user-agent-configs/registry': { resolveVisibleUserAgentConfig: async () => null },
      'module/team-repositories': { materializeTeamRepositoryConfigs: async () => [{ name: 'repo', frozen: 'initial snapshot' }] },
      'module/agents/registry': {
        getTaskCreatePayload: async (taskId) => (await db.queryOne("SELECT request_payload FROM weacon_action_dispatches WHERE action_type = 'task-create' AND JSON_UNQUOTE(JSON_EXTRACT(request_payload, '$.taskId')) = ? ORDER BY created_at LIMIT 1", [taskId]))?.request_payload,
        dispatchAction: async (agentId, action, options = {}) => {
          if (throwBeforeDispatch) throw new Error('dispatch index temporarily unavailable');
          dispatches.push({ agentId, ...action, ...options });
          if (action.type === 'task-automation-list') return { ok: true, body: { ok: true, result: { steps: [
            { executionKey: 'repo:setup.first', status: 'succeeded' },
            { executionKey: 'repo:setup.second', status: 'failed' },
            { executionKey: 'repo:setup.third', status: 'pending' },
          ] } } };
          if (beforeTaskDispatch) await beforeTaskDispatch(action, options);
          await db.execute('INSERT INTO weacon_action_dispatches (action_id, agent_id, action_type, request_payload, status) VALUES (?, ?, ?, ?, ?)',
            [options.actionId, agentId, action.type, JSON.stringify(action.payload), dispatchStatus === 504 ? 'unknown' : dispatchStatus === 200 ? 'accepted' : 'failed']);
          return { ok: dispatchStatus === 200, status: dispatchStatus, actionId: options.actionId,
            body: { ok: dispatchStatus === 200 && !logicalFailure, error: dispatchStatus === 200 && !logicalFailure ? undefined : 'test dispatch failure' } };
        },
      },
    });
    const store = load('module/user-bot-gateway/group-initialization-store.ts');
    const { CHAT_PROVIDERS } = load('module/tasks/providers.ts');
    const { processGroupInitializations } = load('module/user-bot-gateway/group-initialization-worker.ts');
    const { handleGroupInitializationAction } = load('module/user-bot-gateway/group-initialization-actions.ts');
    // Model a click on the currently rendered card; tests may provide an explicit stale revision.
    const act = async (input) => {
      const row = await db.queryOne('SELECT card_revision FROM weacon_user_bot_group_initializations WHERE bot_id = ? AND feishu_chat_id = ?',
        [input.config.id, `oc_${input.config.id}`]);
      return handleGroupInitializationAction(Object.hasOwn(input, 'revision') ? input : { ...input, revision: row ? String(row.card_revision) : null });
    };
    const { listGroupTemplateOptions } = load('module/user-bot-gateway/group-template-options.ts');
    const { groupInitializationCardProps } = load('module/user-bot-gateway/group-initialization-card.ts');
    const { updateGroupWorktreeSetupCard: updateCard } = load('module/user-bot-gateway/worktree-setup-card.ts');
    const { getGroupTurnReadiness } = load('module/user-bot-gateway/group-worktrees.ts');
    await db.execute("INSERT INTO weacon_users (sso_id, email) VALUES ('owner', 'owner@example.test')");
    await db.execute("INSERT INTO weacon_teams (id, name, created_by, archived_at) VALUES (1, 'A', 'owner', NULL), (2, 'Z', 'owner', NULL), (3, 'Hidden', 'other', NULL), (4, 'Archived', 'owner', CURRENT_TIMESTAMP)");
    await db.execute("INSERT INTO weacon_team_members (team_id, user_id, role) VALUES (1, 'owner@example.test', 'member'), (2, 'owner@example.test', 'member'), (4, 'owner@example.test', 'member')");
    await db.execute("INSERT INTO weacon_user_settings (sso_id, selected_team_id) VALUES ('owner', 2)");
    const repos = JSON.stringify([{ gitUrl: 'git@example.test:repo.git', branch: 'main', targetPath: './repo' }]);
    for (const [id, teamId, name] of [[11, 1, 'Shared name'], [12, 2, 'Shared name'], [13, 3, 'Hidden'], [14, 4, 'Archived']]) {
      await db.execute('INSERT INTO weacon_requirement_templates (id, team_id, created_by, name, repo_config) VALUES (?, ?, ?, ?, ?)', [id, teamId, 'owner', name, repos]);
    }
    await db.execute("INSERT INTO weacon_agents (agent_id, ip, port, owner_sso_id, last_report_at) VALUES ('agent-a', '127.0.0.1', 1, 'owner', CURRENT_TIMESTAMP), ('agent-b', '127.0.0.1', 2, 'owner', CURRENT_TIMESTAMP)");
    async function bot(id, templateId = null, scope = 'user') {
      const config = { id, scope, teamId: scope === 'team' ? 2 : null, ownerSsoId: 'owner', ownerOpenId: 'ou_owner',
        configVersion: 1, worktreeAgentId: scope === 'team' ? null : 'agent-a', worktreeProvider: 'codex', worktreeAgentConfigId: null, repositoryTemplateId: templateId };
      await db.execute("INSERT INTO weacon_user_bots (id, owner_sso_id, app_id, app_secret_encrypted, owner_open_id, conversation_enabled, scope, team_id) VALUES (?, 'owner', ?, 'secret', 'ou_owner', 1, ?, ?)", [id, `app-${id}`, scope, config.teamId]);
      await db.execute("INSERT INTO weacon_user_bot_connections (bot_id, config_version, holder_id, lease_expires_at, status) VALUES (?, 1, 'holder', DATE_ADD(CURRENT_TIMESTAMP(3), INTERVAL 1 HOUR), 'connected')", [id]);
      configs.set(id, config);
      return config;
    }
    const init = (botId) => db.queryOne('SELECT * FROM weacon_user_bot_group_initializations WHERE bot_id = ?', [botId]);
    async function invite(config, mode = 'group') {
      await store.enqueueGroupInitialization({ config, chatId: `oc_${config.id}`, chatName: 'Test group', chatMode: mode });
      const row = await init(config.id);
      const card = await db.queryOne('SELECT * FROM weacon_user_bot_outbox WHERE id = ?', [row.outbox_id]);
      assert.equal(card.feishu_chat_id, `oc_${config.id}`);
      assert.equal(card.source_chat_name, 'Test group');
      assert.deepEqual([card.receive_id_type, card.receive_id], config.scope === 'team' && mode === 'group'
        ? ['chat_id', card.feishu_chat_id] : ['open_id', config.ownerOpenId]);
      const deliveredChatId = card.receive_id_type === 'open_id' ? 'oc_dm' : card.receive_id;
      await db.execute("UPDATE weacon_user_bot_outbox SET sent_message_id = ?, delivered_chat_id = ?, status = 'waiting_result' WHERE id = ?", [`om_${config.id}`, deliveredChatId, row.outbox_id]);
      return row;
    }
    const actionInput = (config, action, templateId) => ({ config, action, templateId, messageId: `om_${config.id}`,
      chatId: config.scope === 'team' ? `oc_${config.id}` : 'oc_dm', operatorOpenId: 'ou_owner' });
    const work = (config) => processGroupInitializations([config], 'holder');
    async function callback(row, stage, payload = {}) {
      assert.equal(await store.applyGroupSetupLifecycle(row.task_id, row.action_id, stage, payload), true);
      await updateCard(row.task_id, stage, payload, { actionId: row.action_id, actionType: row.action_type });
    }

    await t.test('owner teams flatten with current team first; team Bots remain team scoped', async () => {
      const config = await bot(1);
      assert.deepEqual((await listGroupTemplateOptions(config)).map((option) => option.label), ['Shared name - 「Z」', 'Shared name - 「A」']);
      assert.deepEqual((await listGroupTemplateOptions({ ...config, scope: 'team', teamId: 1 })).map((option) => option.id), [11]);
    });
    const config = configs.get(1);
    await t.test('duplicate invitations create one pre-Task card; confirmation is owner-only and idempotent', async () => {
      await Promise.all([invite(config), store.enqueueGroupInitialization({ config, chatId: 'oc_1', chatName: 'Test group', chatMode: 'group' })]);
      assert.equal((await db.queryOne('SELECT COUNT(*) AS count FROM weacon_user_bot_outbox')).count, 1);
      assert.equal((await init(1)).task_id, null);
      assert.equal((await init(1)).state, 'selecting');
      assert.equal(await act({ ...actionInput(config, 'confirm_group_template', 12), operatorOpenId: 'ou_other' }), 'forbidden');
      assert.equal(await act({ ...actionInput(config, 'confirm_group_template', 12), chatId: 'oc_1' }), 'ignored');
      await act(actionInput(config, 'confirm_group_template', 13));
      assert.equal((await init(1)).state, 'selecting');
      const results = await Promise.all([act(actionInput(config, 'confirm_group_template', 12)), act(actionInput(config, 'confirm_group_template', 11))]);
      assert.equal(results.filter((value) => value === 'accepted').length, 1);
      assert.equal(config.repositoryTemplateId, null, 'group choice must not modify the Bot default');
      await work(config);
      const row = await init(1);
      assert.equal(row.state, 'dispatched');
      assert.ok(row.task_id);
      assert.equal((await db.queryOne('SELECT COUNT(*) AS count FROM weacon_user_bot_outbox')).count, 1);
      const binding = await db.queryOne('SELECT * FROM weacon_user_bot_group_worktrees WHERE bot_id = 1');
      assert.equal(binding.feishu_chat_id, 'oc_1');
      assert.equal(Number(binding.team_id), Number(row.template_id) === 12 ? 2 : 1);
    });
    await t.test('script failure retries unfinished snapshot steps on the original Task and DevBox', async () => {
      let row = await init(1);
      const originalTask = row.task_id;
      await callback(row, 'worktree-done', { setupSteps: 3, setupBlocking: true });
      await callback(row, 'failed', { error: 'script failed' });
      assert.equal((await groupInitializationCardProps(row.outbox_id, config)).retryable, true);
      assert.equal(await act(actionInput(config, 'retry_group_worktree')), 'accepted');
      assert.equal(await act(actionInput(config, 'retry_group_worktree')), 'ignored');
      await work(config);
      row = await init(1);
      assert.equal(row.task_id, originalTask);
      assert.equal(dispatches.at(-1).type, 'task-automation-retry');
      assert.equal(dispatches.at(-1).agentId, 'agent-a');
      assert.deepEqual(dispatches.at(-1).payload.executionKeys, ['repo:setup.second', 'repo:setup.third']);
      await callback(row, 'done');
      assert.equal((await init(1)).state, 'ready');
      const card = await db.queryOne('SELECT * FROM weacon_user_bot_outbox WHERE id = ?', [row.outbox_id]);
      assert.deepEqual([card.receive_id_type, card.receive_id, card.delivered_chat_id, card.sent_message_id, card.card_state],
        ['open_id', 'ou_owner', 'oc_dm', 'om_1', 'conclusion']);
      assert.equal((await getGroupTurnReadiness(config, 'oc_1')).ready, true, 'null Bot template must not block its configured group');
      assert.equal((await groupInitializationCardProps(row.outbox_id, config)).retryable, false);
    });
    await t.test('worktree retry freezes original repos/configs and rejects callbacks from the previous action', async () => {
      const other = await bot(2, 11); await invite(other); await work(other);
      const failed = await init(2);
      await callback(failed, 'failed', { error: 'fetch failed' });
      await act(actionInput(other, 'retry_group_worktree'));
      await db.execute("UPDATE weacon_requirement_templates SET repo_config = JSON_ARRAY() WHERE id = 11");
      await work({ ...other, worktreeAgentId: 'agent-b' });
      const retried = await init(2);
      assert.equal(retried.task_id, failed.task_id);
      assert.equal(dispatches.at(-1).agentId, 'agent-a');
      assert.equal(dispatches.at(-1).payload.retry, true);
      assert.equal(dispatches.at(-1).payload.repos[0].name, 'repo');
      assert.equal(dispatches.at(-1).payload.managedConfigs[0].frozen, 'initial snapshot');
      assert.equal(await store.applyGroupSetupLifecycle(failed.task_id, failed.action_id, 'done', {}), false);
      await updateCard(failed.task_id, 'done', {}, { actionId: failed.action_id, actionType: 'task-create' });
      assert.equal((await init(2)).state, 'dispatched');
      await callback(retried, 'done');
      await db.execute('UPDATE weacon_requirement_templates SET repo_config = ? WHERE id = 11', [repos]);
    });
    await t.test('pre-Task failures remain retryable in the same card and can reselect', async () => {
      const other = await bot(3, 11); const first = await invite(other);
      await work({ ...other, worktreeAgentId: 'missing-devbox' });
      assert.equal((await init(3)).state, 'error');
      assert.equal((await init(3)).task_id, null);
      await act(actionInput(other, 'reselect_group_template'));
      await act(actionInput(other, 'confirm_group_template', 12));
      await work(other);
      assert.equal((await init(3)).outbox_id, first.outbox_id);
      assert.equal((await init(3)).state, 'dispatched');
    });
    await t.test('504 is pending and process recovery never dispatches an unknown action twice', async () => {
      const other = await bot(4, 12); await invite(other); dispatchStatus = 504;
      await work(other);
      const row = await init(4);
      assert.equal(row.state, 'dispatched');
      const count = dispatches.length;
      await db.execute("UPDATE weacon_user_bot_group_initializations SET state = 'working', lease_expires_at = NULL WHERE id = ?", [row.id]);
      await work(other);
      assert.equal(dispatches.length, count);
      assert.equal((await init(4)).state, 'dispatched');
      dispatchStatus = 200;
    });
    await t.test('early terminal callbacks and in-flight card updates keep the newest state', async () => {
      const other = await bot(5, 12); const first = await invite(other);
      await db.execute("UPDATE weacon_user_bot_outbox SET status = 'sending', lease_expires_at = DATE_ADD(CURRENT_TIMESTAMP(3), INTERVAL 1 MINUTE) WHERE id = ?", [first.outbox_id]);
      beforeTaskDispatch = async (_action, options) => {
        const row = await init(5);
        assert.equal(row.action_id, options.actionId);
        await callback(row, 'done');
      };
      await work(other); beforeTaskDispatch = undefined;
      assert.equal((await init(5)).state, 'ready');
      const outbox = await db.queryOne('SELECT * FROM weacon_user_bot_outbox WHERE id = ?', [first.outbox_id]);
      assert.equal(outbox.status, 'sending', 'updates must preserve the current sender lease');
      assert.equal(outbox.pending_card_state, 'conclusion');
      assert.match(outbox.pending_content_encrypted, /Worktree Ready/);
    });
    await t.test('team Bots select only shared online machines; group retries keep the assignment', async () => {
      const other = await bot(6, null, 'team'); await invite(other);
      await db.execute("INSERT INTO weacon_devbox_team_shares (agent_id, team_id, created_by) VALUES ('agent-a', 2, 'owner'), ('agent-b', 2, 'owner')");
      await db.execute("INSERT INTO weacon_user_bot_devboxes (bot_id, agent_id, position) VALUES (6, 'agent-b', 0), (6, 'agent-a', 1)");
      await act(actionInput(other, 'confirm_group_template', 11));
      assert.equal((await init(6)).state, 'selecting');
      await act(actionInput(other, 'confirm_group_template', 12)); await work(other);
      const row = await init(6);
      assert.equal(dispatches.at(-1).agentId, 'agent-b');
      await callback(row, 'failed', { error: 'fetch failure' });
      await act(actionInput(other, 'retry_group_worktree')); await work(other);
      assert.equal(dispatches.at(-1).agentId, 'agent-b');
    });
    await t.test('topic initialization stays in the owner DM while retaining the real group', async () => {
      const other = await bot(7); const row = await invite(other, 'topic');
      const outbox = await db.queryOne('SELECT * FROM weacon_user_bot_outbox WHERE id = ?', [row.outbox_id]);
      assert.equal(outbox.feishu_chat_id, 'oc_7');
      assert.equal(outbox.receive_id_type, 'open_id');
      assert.equal(outbox.receive_id, 'ou_owner');
      assert.equal(await act({ ...actionInput(other, 'confirm_group_template', 12), chatId: 'oc_dm' }), 'accepted');
      await work(other);
      assert.equal((await init(7)).state, 'dispatched');
    });
    await t.test('metadata failures expose a private retry card and recover to selection without another message', async () => {
      const other = await bot(8);
      await store.enqueueGroupInitialization({ config: other, chatId: 'oc_8', chatName: 'Unknown group', chatMode: 'unknown', initialError: 'metadata unavailable' });
      const failed = await init(8);
      assert.equal(failed.state, 'error');
      await db.execute("UPDATE weacon_user_bot_outbox SET sent_message_id = 'om_8', delivered_chat_id = 'oc_dm', status = 'sent' WHERE id = ?", [failed.outbox_id]);
      assert.equal(await act({ ...actionInput(other, 'retry_group_worktree'), chatId: 'oc_dm' }), 'accepted');
      await processGroupInitializations([other], 'holder', async () => ({ name: 'Resolved group', chatMode: 'group' }));
      const selecting = await init(8);
      assert.equal(selecting.state, 'selecting');
      assert.equal(selecting.chat_name, 'Resolved group');
      assert.equal(selecting.outbox_id, failed.outbox_id);
      assert.equal((await db.queryOne('SELECT receive_id_type FROM weacon_user_bot_outbox WHERE id = ?', [failed.outbox_id])).receive_id_type, 'open_id');
    });
    await t.test('previously delivered group cards still support retry and retain the original Task', async () => {
      const other = await bot(9, 12); await invite(other); await work(other);
      const row = await init(9); await callback(row, 'failed', { error: 'legacy failure' });
      await db.execute("UPDATE weacon_user_bot_outbox SET receive_id_type = 'chat_id', receive_id = feishu_chat_id, delivered_chat_id = feishu_chat_id WHERE id = ?", [row.outbox_id]);
      await db.execute('DELETE FROM weacon_user_bot_group_initializations WHERE id = ?', [row.id]);
      assert.equal((await groupInitializationCardProps(row.outbox_id, other)).retryable, true);
      assert.equal(await act({ ...actionInput(other, 'retry_group_worktree'), chatId: 'oc_9' }), 'accepted');
      await work(other);
      assert.equal((await init(9)).task_id, row.task_id);
      assert.equal((await init(9)).outbox_id, row.outbox_id);
      assert.equal(dispatches.at(-1).payload.retry, true);
    });
    await t.test('explicit HTTP and action-level rejections are retryable failures rather than stuck processing', async () => {
      const other = await bot(10, 12); await invite(other);
      dispatchStatus = 503; await work(other); dispatchStatus = 200;
      assert.equal((await init(10)).state, 'error');
      const failed = await init(10);
      assert.equal((await db.queryOne('SELECT worktree_status FROM weacon_tasks WHERE task_id = ?', [failed.task_id])).worktree_status, 'failed');
      await act(actionInput(other, 'retry_group_worktree'));
      logicalFailure = true; await work(other); logicalFailure = false;
      assert.equal((await init(10)).state, 'error');
      assert.equal((await init(10)).task_id, failed.task_id);
      await act(actionInput(other, 'retry_group_worktree')); await work(other);
      assert.equal((await init(10)).state, 'dispatched');
    });
    await t.test('restart after Task commit resumes its stored envelope exactly once', async () => {
      const other = await bot(11, 12); const queued = await invite(other);
      await db.execute("UPDATE weacon_user_bot_group_initializations SET state = 'working', lease_token = 'lost-worker' WHERE id = ?", [queued.id]);
      const { provisionGroupWorktree } = load('module/user-bot-gateway/group-worktrees.ts');
      await provisionGroupWorktree({ config: other, initialization: await init(11), chatId: 'oc_11', chatName: 'Test group', chatMode: 'group' });
      const committed = await init(11);
      const count = dispatches.length;
      await work(other);
      assert.equal(dispatches.length, count + 1);
      assert.equal((await init(11)).task_id, committed.task_id);
      assert.equal(dispatches.at(-1).actionId, committed.action_id);
      assert.equal((await init(11)).state, 'dispatched');
    });
    await t.test('stale card revisions cannot submit another choice or enqueue another retry', async () => {
      const other = await bot(15); const first = await invite(other);
      const revision = String(first.card_revision);
      assert.equal(await act({ ...actionInput(other, 'refresh_group_templates'), revision }), 'accepted');
      assert.equal(await act({ ...actionInput(other, 'confirm_group_template', 11), revision }), 'ignored');
      assert.equal((await init(15)).state, 'selecting');
      await act(actionInput(other, 'confirm_group_template', 11)); await work(other);
      const running = await init(15); await callback(running, 'failed', { error: 'failed once' });
      const failed = await init(15);
      assert.equal(await act({ ...actionInput(other, 'retry_group_worktree'), revision: String(failed.card_revision) }), 'accepted');
      await work(other); const retry = await init(15); await callback(retry, 'failed', { error: 'failed twice' });
      assert.equal(await act({ ...actionInput(other, 'retry_group_worktree'), revision: String(failed.card_revision) }), 'ignored');
      assert.equal(await act(actionInput(other, 'retry_group_worktree')), 'accepted');
    });
    await t.test('platform script retries persist a recoverable envelope before returning, independent of Bot connectivity', async () => {
      const other = await bot(16, 11); await invite(other); await work(other);
      const first = await init(16); await callback(first, 'done');
      const { retryTaskAutomation } = load('module/tasks/automations.ts');
      const count = dispatches.length;
      await retryTaskAutomation('owner', first.task_id, ['repo:setup.second']);
      const queued = await init(16);
      assert.equal(queued.state, 'queued');
      assert.equal(queued.dispatch_origin, 'platform');
      assert.equal(dispatches.length, count, 'API acceptance must precede dispatch');
      assert.equal((await db.queryOne('SELECT status FROM weacon_tasks WHERE task_id = ?', [first.task_id])).status, 'ready',
        'queuing a manual script retry must not block an already ready Task');
      assert.deepEqual(JSON.parse(queued.action_payload_encrypted).executionKeys, ['repo:setup.second']);
      // Simulate a process death immediately after a worker claimed the persisted job.
      await db.execute("UPDATE weacon_user_bot_group_initializations SET state = 'working', lease_token = 'dead-process', lease_expires_at = DATE_SUB(CURRENT_TIMESTAMP(3), INTERVAL 1 SECOND) WHERE id = ?", [queued.id]);
      await db.execute('UPDATE weacon_user_bots SET conversation_enabled = 0 WHERE id = 16');
      await db.execute('DELETE FROM weacon_user_bot_connections WHERE bot_id = 16');
      await Promise.all([processGroupInitializations([], 'new-process-a'), processGroupInitializations([], 'new-process-b')]);
      assert.equal(dispatches.length, count + 1);
      assert.equal(dispatches.at(-1).actionId, queued.action_id);
      assert.equal((await init(16)).state, 'dispatched');
      await callback(await init(16), 'failed', { error: 'script failed' });
      // The exact transient failure from review must settle back to a retryable state.
      await retryTaskAutomation('owner', first.task_id, 'repo:setup.second');
      throwBeforeDispatch = true; await processGroupInitializations([], 'new-process'); throwBeforeDispatch = false;
      assert.equal((await init(16)).state, 'error');
      await retryTaskAutomation('owner', first.task_id, 'repo:setup.second');
      await processGroupInitializations([], 'new-process');
      assert.equal((await init(16)).state, 'dispatched');
    });
    await t.test('platform worktree retries atomically reserve the Task and persist the original retry request', async () => {
      const other = await bot(17, 11); await invite(other); await work(other);
      const first = await init(17); await callback(first, 'failed', { error: 'clone failure' });
      const { retryFailedTaskCreate } = load('module/tasks/create-retry.ts');
      const count = dispatches.length;
      const accepted = await retryFailedTaskCreate(first.task_id);
      assert.equal(accepted.accepted, true);
      assert.equal(dispatches.length, count);
      const queued = await init(17);
      assert.equal(queued.state, 'queued');
      assert.equal(queued.action_id, accepted.actionId);
      assert.equal((await db.queryOne('SELECT task_create_action_id FROM weacon_tasks WHERE task_id = ?', [first.task_id])).task_create_action_id, queued.action_id);
      await processGroupInitializations([], 'restored-process');
      assert.equal(dispatches.at(-1).payload.retry, true);
      assert.equal(dispatches.at(-1).payload.managedConfigs[0].frozen, 'initial snapshot');
      assert.equal(dispatches.at(-1).actionId, queued.action_id);
      assert.equal((await init(17)).task_id, first.task_id);
    });
    await t.test('missing User Bot defaults select DevBox and AI Agent per group, then survive retry and default changes', async () => {
      const other = { ...await bot(21), worktreeAgentId: null, worktreeProvider: null };
      const first = await invite(other);
      assert.equal(first.state, 'selecting');
      assert.equal(first.task_id, null);
      const props = await groupInitializationCardProps(first.outbox_id, other);
      assert.deepEqual(props.selection.devboxes.map((item) => item.id).sort(), ['agent-a', 'agent-b']);
      assert.deepEqual(props.selection.providers.map((item) => item.id), CHAT_PROVIDERS);
      assert.equal(props.selection.templateRequired, true);
      const input = { ...actionInput(other, 'confirm_group_template', 11), agentId: 'agent-b', provider: 'pi' };
      assert.equal(await act({ ...input, operatorOpenId: 'ou_other' }), 'forbidden');
      await act({ ...input, agentId: null });
      assert.equal((await init(21)).state, 'selecting');
      await act({ ...input, provider: null });
      assert.equal((await init(21)).state, 'selecting');
      await act({ ...input, agentId: 'foreign-devbox' });
      assert.equal((await init(21)).state, 'selecting');
      await act({ ...input, provider: 'invalid' });
      assert.equal((await init(21)).state, 'selecting');
      assert.equal((await init(21)).task_id, null);
      await act(input);
      assert.equal((await init(21)).selected_agent_id, 'agent-b');
      assert.equal((await init(21)).selected_provider, 'pi');
      await work(other);
      const row = await init(21);
      assert.equal(row.state, 'dispatched');
      assert.equal(dispatches.at(-1).agentId, 'agent-b');
      const { getGroupWorktreeBinding } = load('module/user-bot-gateway/group-worktrees.ts');
      assert.equal((await getGroupWorktreeBinding(other.id, 'oc_21')).worktree_provider, 'pi');
      await callback(row, 'failed', { error: 'fetch failed' });
      await act(actionInput(other, 'retry_group_worktree'));
      await work({ ...other, worktreeAgentId: 'agent-a', worktreeProvider: 'codex' });
      assert.equal(dispatches.at(-1).agentId, 'agent-b');
      assert.equal((await init(21)).task_id, row.task_id);
      await callback(await init(21), 'done');
      assert.equal((await getGroupTurnReadiness(other, 'oc_21')).ready, true);
      assert.equal(other.worktreeAgentId, null);
      assert.equal(other.worktreeProvider, null);
      assert.equal(other.repositoryTemplateId, null);
      assert.equal((await db.queryOne('SELECT worktree_agent_id FROM weacon_user_bots WHERE id = 21')).worktree_agent_id, null);
    });
    await t.test('each missing-default combination shows only missing fields and reuses the configured template', async () => {
      for (const [id, agentId, provider] of [[22, null, 'codex'], [23, 'agent-a', null], [24, null, null]]) {
        const other = { ...await bot(id, 11), worktreeAgentId: agentId, worktreeProvider: provider };
        const row = await invite(other);
        assert.equal(row.state, 'selecting');
        const props = await groupInitializationCardProps(row.outbox_id, other);
        assert.equal(props.selection.templateRequired, false);
        assert.equal(Boolean(props.selection.devboxes), !agentId);
        assert.equal(Boolean(props.selection.providers), !provider);
        await act({ ...actionInput(other, 'confirm_group_template'), agentId: 'agent-b', provider: 'pi' });
        await work(other);
        assert.equal((await init(id)).state, 'dispatched');
        assert.equal(dispatches.at(-1).agentId, agentId || 'agent-b');
      }
    });
    await t.test('DevBox access is checked again between confirmation and provisioning; failed selections can be changed', async () => {
      const other = { ...await bot(25, 11), worktreeAgentId: null, worktreeProvider: null };
      await invite(other);
      await act({ ...actionInput(other, 'confirm_group_template'), agentId: 'agent-b', provider: 'pi' });
      await db.execute("UPDATE weacon_agents SET owner_sso_id = 'other' WHERE agent_id = 'agent-b'");
      await work(other);
      assert.equal((await init(25)).state, 'error');
      assert.equal((await init(25)).task_id, null);
      await act(actionInput(other, 'reselect_group_template'));
      const props = await groupInitializationCardProps((await init(25)).outbox_id, other);
      assert.deepEqual(props.selection.devboxes.map((item) => item.id), ['agent-a']);
      await act({ ...actionInput(other, 'confirm_group_template', 11), agentId: 'agent-a', provider: 'codex' });
      await work(other);
      assert.equal((await init(25)).state, 'dispatched');
      await db.execute("UPDATE weacon_agents SET owner_sso_id = 'owner' WHERE agent_id = 'agent-b'");
    });
    await t.test('a deleted default template can be replaced from the same selection card', async () => {
      await db.execute("INSERT INTO weacon_requirement_templates (id, team_id, created_by, name, repo_config) VALUES (15, 1, 'owner', 'Temporary default', ?)", [repos]);
      const other = { ...await bot(26, 15), worktreeProvider: null, worktreeAgentId: null };
      const first = await invite(other);
      assert.equal(first.state, 'selecting');
      assert.equal((await groupInitializationCardProps(first.outbox_id, other)).selection.templateRequired, false);

      await db.execute('DELETE FROM weacon_requirement_templates WHERE id = 15');
      const updated = { ...other, repositoryTemplateId: null };
      assert.equal(await act(actionInput(updated, 'refresh_group_templates')), 'accepted');
      const props = await groupInitializationCardProps(first.outbox_id, updated);
      assert.equal(props.selection.templateRequired, true);
      assert.deepEqual(props.selection.options.map((option) => option.id), [12, 11]);
      assert.equal((await init(26)).state, 'selecting');

      const confirm = { ...actionInput(updated, 'confirm_group_template', 11), agentId: 'agent-a', provider: 'codex' };
      assert.equal(await act(confirm), 'accepted');
      const queued = await init(26);
      assert.equal(queued.state, 'queued');
      assert.equal(Number(queued.template_id), 11);
      assert.equal(queued.outbox_id, first.outbox_id);
    });
    await t.test('template deletion, membership changes and observer roles are revalidated at confirmation', async () => {
      const other = await bot(12); await invite(other);
      await db.execute("UPDATE weacon_team_members SET role = 'observer' WHERE team_id = 2");
      await act(actionInput(other, 'confirm_group_template', 12));
      assert.equal((await init(12)).state, 'selecting');
      await db.execute("UPDATE weacon_team_members SET role = 'member' WHERE team_id = 2");
      await db.execute('DELETE FROM weacon_requirement_templates WHERE id = 12');
      await act(actionInput(other, 'confirm_group_template', 12));
      assert.equal((await init(12)).state, 'selecting');
      assert.equal((await init(12)).task_id, null);
    });
  } finally {
    await pool.end();
    await connection.query(`DROP DATABASE \`${database}\``);
    await connection.end();
  }
});
