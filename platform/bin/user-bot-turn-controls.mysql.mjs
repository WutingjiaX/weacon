import { testSocket } from './test-socket.mjs';
if (!testSocket) throw new Error('Run pnpm run test:sql for a disposable MySQL instance');
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import mysql from 'mysql2/promise';
import ts from 'typescript';
import { groupInitializationLoader } from './group-initialization-test-loader.mjs';

test('User Bot controls persist and arbitrate against the real MySQL queue', async t => {
  const root = path.resolve(import.meta.dirname, '..');
  const database = `weacon_turn_controls_test_${randomUUID().replaceAll('-', '')}`;
  const admin = await mysql.createConnection({ socketPath: testSocket, user: 'root', timezone: 'Z' });
  await admin.query(`CREATE DATABASE \`${database}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`);
  const pool = mysql.createPool({ socketPath: testSocket, user: 'root', database, timezone: 'Z', connectionLimit: 10 });
  const adapter = client => ({ query: async (sql, args = []) => (await client.execute(sql, args))[0],
    queryOne: async (sql, args = []) => (await client.execute(sql, args))[0][0] ?? null,
    execute: async (sql, args = []) => (await client.execute(sql, args))[0] });
  const db = adapter(pool);
  const rds = { queryWeaconRows: db.query, queryOneWeaconRow: db.queryOne, executeWeacon: db.execute,
    withWeaconTransaction: async fn => {
      const connection = await pool.getConnection();
      try { await connection.beginTransaction(); const result = await fn(adapter(connection)); await connection.commit(); return result; }
      catch (error) { await connection.rollback(); throw error; } finally { connection.release(); }
    } };
  try {
    await admin.query(`USE \`${database}\``);
    for (const file of readdirSync(path.join(root, 'module/rds/migrations')).filter(f => /^\d+_.*\.sql$/.test(f)).sort()) {
      const sql = readFileSync(path.join(root, 'module/rds/migrations', file), 'utf8');
      for (const statement of sql.split(/;\s*(?:\n|$)/).map(s => s.trim()).filter(Boolean)) await admin.query(statement);
      await db.execute('INSERT INTO weacon_schema_migrations (version,name,checksum) VALUES (?,?,?)',
        [file.split('_')[0], file, createHash('sha256').update(sql).digest('hex')]);
    }
    let providerResult = 'accepted', sends = 0, queries = 0, denyContext = false;
    let stopResult = { ok: true, body: { result: { interrupted: true } } };
    const stopIds = [];
    let stopTransport = null;
    let activeAction = 'running-action', activeRun = 'runtime:turn-1', canSteer = true, stopSends = 0, controlVersion = 1;
    const task = { task_id: 'task', agent_id: 'agent', status: 'ready', archived_at: null };
    const chat = { chat_id: 'chat', task_id: 'task', owner_sso_id: 'owner', provider: 'claude-code',
      session_id: 'session', settings_json: '{}', chat_kind: 'task-chat' };
    let ledger;
    // Execute the production strict cancellation SQL without loading unrelated
    // dispatch/Provider code into this isolated integration fixture.
    const queueSource = readFileSync(path.join(root, 'module/tasks/chat-message-queue.ts'), 'utf8');
    const recoverable = queueSource.match(/^const RECOVERABLE_QUEUE_ENTRY = .+;$/m)?.[0];
    assert.ok(recoverable);
    const cancelSource = recoverable + '\n' + queueSource.slice(queueSource.indexOf('export async function cancelChatMessage'), queueSource.indexOf('/** A proven pre-dispatch'));
    const cancelExports = {};
    new Function('exports','execute','ensureChatMessageQueueSchema','drainChatMessageQueue',
      ts.transpileModule(cancelSource, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText)(
      cancelExports, db.execute, async () => {}, () => {});
    class ChatQueueSteeringError extends Error {}
    const queue = { ...cancelExports, ChatQueueSteeringError,
      steerQueuedChatMessage: async (owner, chatId, queueId, runId, _viewer, messageId) => {
        const receipt = await ledger.reserveChatDelivery({ ownerSsoId: owner, chatId, taskId: 'task', messageId,
          runId, payloadHash: 'hash', sourceQueueId: queueId, resourceIds: [] });
        assert.equal(receipt.created, true, 'only a new receipt may send');
        sends++;
        await ledger.settleChatDelivery({ ownerSsoId: owner, chatId, messageId, status: providerResult });
        return { delivery: providerResult };
      } };
    const overrides = {
      'module/rds': rds, 'module/rds/schema': new Proxy({}, { get: () => async () => true }),
      'module/auth/users': { getUserBySsoId: async () => ({ sso_id: 'owner' }) },
      'module/agents/access': { requireDevboxUse: async () => {} },
      'module/user-bots/credentials': { encryptBotSecret: s => s, decryptBotSecret: s => s },
      'module/user-bot-gateway/logs': { recordUserBotLogBestEffort: () => {}, userBotTraceId: () => 'test-trace' },
      'module/analytics/bot-links': { createTrackedBotLink: () => ({ url: 'https://example.test/chat' }) },
      'module/tasks/claude': { getInteractiveChatContext: async () => { if (denyContext) throw new Error('revoked'); return { chat, task }; } },
      'module/tasks/chat-message-queue': queue,
      'module/tasks/chat-steering': { queryChatSteering: async (owner, chatId, messageId) => {
        queries++;
        const row = await ledger.getChatDelivery(owner, chatId, messageId);
        if (!row) return { delivery: 'unknown' };
        const result = await ledger.settleChatDelivery({ ownerSsoId: owner, chatId, messageId,
          status: row.status === 'accepted' ? 'accepted' : providerResult });
        return { delivery: result.status };
      } },
      'module/user-bot-gateway/digital-employees': { validateDigitalEmployeeMessage: async () => null },
      'module/user-bot-gateway/group-tasks-access': {}, 'module/user-bot-gateway/group-tasks': {},
      'module/agents/registry': { dispatchAction: async (_agent, action, options) => {
        if (action.payload.operation === 'command') {
          stopSends++; stopIds.push(options.actionId);
          assert.equal(action.payload.expectedActionId, activeAction);
          return stopTransport ? stopTransport(action, options) : stopResult;
        }
        return { ok: true, body: { result: { turnControl: { version: controlVersion, actionId: activeAction, runId: activeRun },
          steering: { canSteer, supported: true, runId: activeRun } } } };
      } },
    };
    const load = groupInitializationLoader(overrides);
    ledger = load('module/tasks/chat-delivery-ledger.ts');
    const api = load('module/user-bot-gateway/turn-controls.ts');
    await db.execute("INSERT INTO weacon_user_bots (id,owner_sso_id,app_id,app_secret_encrypted,owner_open_id,conversation_enabled) VALUES (1,'owner','app','secret','ou_owner',1)");
    await db.execute(`INSERT INTO weacon_user_bot_messages
      (id,bot_id,feishu_message_id,feishu_chat_id,sender_open_id,sender_kind,message_type,content_encrypted,
       status,target_task_id,target_chat_id,target_provider,action_id)
      VALUES (1,1,'input-1','group','ou_owner','user','text','hi','running','task','chat','claude-code','running-action')`);
    await db.execute(`INSERT INTO weacon_user_bot_outbox
      (bot_id,source_message_id,idempotency_key,feishu_chat_id,content_encrypted,card_state,platform_url,sent_message_id,status)
      VALUES (1,1,'turn:running-action','group','processing','processing','','card-1','waiting_result')`);
    await db.execute("INSERT INTO weacon_tasks (task_id,owner_sso_id,agent_id,name,repos,status) VALUES ('task','owner','agent','test','[]','ready')");
    await db.execute("INSERT INTO weacon_task_chats (chat_id,task_id,owner_sso_id,settings_json) VALUES ('chat','task','owner','{}')");
    let id = 1;
    async function queued(sender = 'ou_owner') {
      id++;
      const action = `queued-${id}`;
      await db.execute(`INSERT INTO weacon_user_bot_messages
        (id,bot_id,feishu_message_id,feishu_chat_id,sender_open_id,sender_kind,message_type,content_encrypted,
        status,target_task_id,target_chat_id,target_provider,action_id,chat_type)
        VALUES (?,1,?,'group',?,'user','text','hihi','queued_chat','task','chat','claude-code',?,'p2p')`, [id, `input-${id}`, sender, action]);
      await db.execute(`INSERT INTO weacon_user_bot_outbox
        (bot_id,source_message_id,idempotency_key,feishu_chat_id,content_encrypted,card_state,platform_url,sent_message_id,status)
        VALUES (1,?,?,'group','queued','queued','',?,'waiting_result')`, [id, `turn:${action}`, `card-${id}`]);
      await db.execute(`INSERT INTO weacon_chat_message_queue (message_id,action_id,chat_id,task_id,owner_sso_id,prompt_text,payload_json)
        VALUES (?,?,'chat','task','owner','hihi',?)`, [`user-bot:${id}`, action, JSON.stringify({ text: 'hihi', resourceIds: [], mentions: [], origin: 'user-bot' })]);
      const result = { id, card_kind: 'turn', source_message_id: id };
      result.view = await api.turnControlView(result);
      return result;
    }
    const click = (row, operation, extra = {}) => api.enqueueTurnControl({ botId: 1, messageId: `card-${row.source_message_id}`,
      chatId: 'group', operatorOpenId: 'ou_owner', value: { controlId: row.view.id, revision: row.view.revision, operation }, ...extra });
    const ready = () => db.execute('UPDATE weacon_user_bot_turn_controls SET next_attempt_at = NULL, lease_expires_at = NULL');
    const control = row => db.queryOne('SELECT * FROM weacon_user_bot_turn_controls WHERE source_message_id = ?', [row.source_message_id]);

    await t.test('processing/queued cards and both replacement message IDs resolve the same Chat', async () => {
      const store = load('module/user-bot-gateway/store.ts');
      assert.equal((await store.resolveReferencedBotTurn({ botId: 1, chatId: 'group', sentMessageId: 'card-1' })).chatId, 'chat');
      const row = await queued();
      await db.execute('UPDATE weacon_user_bot_outbox SET terminal_message_id=? WHERE source_message_id=?', ['replacement-card', row.id]);
      for (const sentMessageId of [`card-${row.id}`, 'replacement-card']) {
        assert.equal((await store.resolveReferencedBotTurn({ botId: 1, chatId: 'group', sentMessageId })).chatId, 'chat');
      }
      assert.equal(await store.resolveReferencedBotTurn({ botId: 2, chatId: 'group', sentMessageId: 'card-1' }), null);
      await db.execute('UPDATE weacon_user_bot_messages SET target_chat_id=NULL WHERE id=?', [row.id]);
      await assert.rejects(store.resolveReferencedBotTurn({ botId: 1, chatId: 'group', sentMessageId: 'replacement-card' }), /尚未就绪或已失效/);
      await db.execute('UPDATE weacon_user_bot_messages SET target_chat_id=\'chat\' WHERE id=?', [row.id]);
    });

    await t.test('duplicate clicks, wrong Bot/group/card and unauthorized operators', async () => {
      const row = await queued();
      assert.equal(row.view.insert, true);
      for (const extra of [{ botId: 2 }, { chatId: 'other-group' }, { messageId: 'card-1' }]) assert.equal(await click(row, 'cancel', extra), 'stale');
      assert.equal(await click(row, 'cancel', { operatorOpenId: 'stranger' }), 'forbidden');
      const results = await Promise.all([click(row, 'cancel'), click(row, 'cancel')]);
      assert.deepEqual(results.sort(), ['duplicate', 'queued']);
      await api.processTurnControls([1]);
      assert.equal((await control(row)).outcome, 'cancelled');
      assert.equal((await db.queryOne('SELECT status FROM weacon_user_bot_messages WHERE id = ?', [row.id])).status, 'succeeded');
      assert.equal(sends, 0);
    });
    await t.test('dispatch wins the queue race; cancellation cannot claim it', async () => {
      const row = await queued();
      assert.equal(await click(row, 'cancel'), 'queued');
      await db.execute("UPDATE weacon_chat_message_queue SET status='dispatching' WHERE message_id=?", [`user-bot:${row.id}`]);
      await api.processTurnControls([1]);
      assert.equal((await control(row)).status, 'rejected');
      assert.equal((await db.queryOne('SELECT status FROM weacon_chat_message_queue WHERE message_id=?', [`user-bot:${row.id}`])).status, 'dispatching');
    });
    await t.test('pending insert survives a new worker and only queries its original delivery', async () => {
      const row = await queued();
      providerResult = 'pending';
      assert.equal(await click(row, 'insert'), 'queued');
      await api.processTurnControls([1]);
      assert.equal(sends, 1);
      const original = (await control(row)).delivery_message_id;
      await ready();
      await api.processTurnControls([1]);
      assert.equal(sends, 1);
      assert.equal((await control(row)).delivery_message_id, original);
      providerResult = 'accepted';
      await ready();
      const restarted = groupInitializationLoader({ ...overrides, 'module/tasks/chat-delivery-ledger': ledger })('module/user-bot-gateway/turn-controls.ts');
      await Promise.all([restarted.processTurnControls([1]), api.processTurnControls([1])]);
      assert.equal(sends, 1);
      assert.ok(queries >= 2);
      assert.equal((await control(row)).outcome, 'inserted');
      assert.equal((await db.queryOne('SELECT status FROM weacon_chat_message_queue WHERE message_id=?', [`user-bot:${row.id}`])).status, 'cancelled');
      assert.equal((await db.queryOne('SELECT status FROM weacon_user_bot_messages WHERE id=?', [row.id])).status, 'succeeded');
    });
    await t.test('rejection restores the queue and invalidates the old card revision', async () => {
      const row = await queued();
      providerResult = 'rejected';
      assert.equal(await click(row, 'insert'), 'queued');
      await api.processTurnControls([1]);
      assert.equal((await control(row)).status, 'rejected');
      assert.equal((await db.queryOne('SELECT status FROM weacon_chat_message_queue WHERE message_id=?', [`user-bot:${row.id}`])).status, 'queued');
      assert.equal(await click(row, 'insert'), 'stale');
      row.view = await api.turnControlView(row);
      assert.equal(await click(row, 'cancel'), 'queued');
      await api.processTurnControls([1]);
      assert.equal((await control(row)).outcome, 'cancelled');
    });
    await t.test('cross-person inputs and unsupported current runs cannot be inserted', async () => {
      assert.equal((await queued('ou_other')).view.insert, false);
      canSteer = false;
      assert.equal((await queued()).view.insert, false);
      canSteer = true;
      controlVersion = undefined;
      const legacy = await queued();
      assert.equal(legacy.view.insert, false);
      assert.equal(legacy.view.cancel, true);
      assert.equal(await api.turnControlView({ source_message_id: 1, card_kind: 'turn' }), undefined);
      controlVersion = 1;
    });
    await t.test('permissions are rechecked after the button click before Provider I/O', async () => {
      const row = await queued();
      const before = sends;
      assert.equal(await click(row, 'insert'), 'queued');
      denyContext = true;
      await api.processTurnControls([1]);
      denyContext = false;
      assert.equal(sends, before);
      assert.equal((await control(row)).status, 'rejected');
    });
    await t.test('late stop for an old card never dispatches an interrupt for the next run', async () => {
      const row = { source_message_id: 1, card_kind: 'turn' };
      row.view = await api.turnControlView(row);
      assert.equal(row.view.stop, true);
      assert.equal(await click(row, 'stop'), 'queued');
      activeAction = 'next-action'; activeRun = 'runtime:turn-2';
      await api.processTurnControls([1]);
      assert.equal(stopSends, 0);
      assert.equal((await control(row)).outcome, 'ended');
    });
    await t.test('a confirmed interrupt waits for the original terminal callback before showing stopped', async () => {
      const row = await queued();
      activeAction = `queued-${row.id}`; activeRun = 'runtime:turn-3';
      await db.execute("UPDATE weacon_user_bot_messages SET status='running' WHERE id=?", [row.id]);
      await db.execute("UPDATE weacon_user_bot_outbox SET card_state='processing' WHERE source_message_id=?", [row.id]);
      row.view = await api.turnControlView(row);
      assert.equal(row.view.stop, true);
      assert.equal(await click(row, 'stop'), 'queued');
      await api.processTurnControls([1]);
      assert.equal((await control(row)).status, 'pending');
      assert.equal((await api.turnControlView(row)).state, 'confirming');
      await load('module/user-bot-gateway/store.ts').settleBotTurn(activeAction, { error: '当前对话已终止', interrupted: true });
      await ready(); await api.processTurnControls([1]);
      assert.equal((await control(row)).status, 'done');
      assert.equal((await api.turnControlView(row)).state, 'stopped');
      assert.equal(stopSends, 1);
    });
    await t.test('SSE and WS Stop retries escape sealed failures without changing their native target', async () => {
      const transportDb = { ...rds,
        queryOneWeaconRow: async (sql, args) => sql.includes('FROM weacon_ws_connections')
          ? { connection_id: 'connected' } : db.queryOne(sql, args),
        executeWeacon: async (sql, args) => {
          const result = await db.execute(sql, args);
          if (result.affectedRows && sql.includes('INSERT IGNORE INTO weacon_')) {
            const table = sql.includes('weacon_reverse_actions') ? 'weacon_reverse_actions' : 'weacon_ws_actions';
            // Native boundary: complete only freshly enqueued transport rows.
            await db.execute(`UPDATE ${table} SET status=?,response_status=?,response_body=? WHERE action_id=?`,
              [stopResult.ok ? 'completed' : 'failed', stopResult.ok ? 200 : 500, JSON.stringify(stopResult.body), args[0]]);
          }
          return result;
        } };
      const transportLoad = groupInitializationLoader({ ...overrides, 'module/rds': transportDb,
        'module/agents/session-chunk-retention': { isTransientSessionResult: () => false } });
      for (const transport of ['sse', 'ws']) {
        const row = await queued();
        activeAction = `queued-${row.id}`; activeRun = `runtime:retry-${transport}`;
        await db.execute("UPDATE weacon_user_bot_messages SET status='running' WHERE id=?", [row.id]);
        await db.execute("UPDATE weacon_user_bot_outbox SET card_state='processing' WHERE source_message_id=?", [row.id]);
        row.view = await api.turnControlView(row);
        await click(row, 'stop');
        stopTransport = transport === 'sse'
          ? (action, options) => transportLoad('module/agents/reverse-channel.ts').dispatchReverseAction(
              { agent_id: 'agent', connection_status: 'connected', channel_age_seconds: 0 }, action, { ...options, persist: false })
          : (action, options) => transportLoad('module/agents/ws-channel.ts').dispatchWsAction('agent', action, { ...options, persist: false });
        stopResult = { ok: false, status: 500, body: { error: 'transient native failure' } };
        await api.processTurnControls([1]);
        assert.equal((await control(row)).status, 'unknown');
        const firstId = stopIds.at(-1);
        stopResult = { ok: true, body: { result: { interrupted: true } } };
        await ready(); await api.processTurnControls([1]);
        assert.notEqual(stopIds.at(-1), firstId, 'a sealed failed transport row must not suppress retry');
        assert.ok(stopIds.at(-1).length <= 80);
        assert.equal((await control(row)).outcome, 'stopped');
        const table = transport === 'sse' ? 'weacon_reverse_actions' : 'weacon_ws_actions';
        assert.equal((await db.queryOne(`SELECT status FROM ${table} WHERE action_id=?`, [firstId])).status, 'failed');
        assert.equal((await db.queryOne(`SELECT status FROM ${table} WHERE action_id=?`, [stopIds.at(-1)])).status, 'completed');
        stopTransport = null;
      }
    });
    await t.test('replacement delivery acknowledges only the rendered snapshot and preserves pending updates', async () => {
      const store = load('module/user-bot-gateway/store.ts');
      const row = await queued();
      const outbox = await db.queryOne('SELECT id FROM weacon_user_bot_outbox WHERE source_message_id=?', [row.id]);
      await db.execute("UPDATE weacon_user_bot_outbox SET status='sending',card_state='conclusion',content_encrypted='confirming',pending_card_state='conclusion',pending_content_encrypted='cancelled' WHERE id=?", [outbox.id]);
      await store.markBotReplacementDelivered(outbox.id, 'terminal', 'conclusion');
      let saved = await db.queryOne('SELECT * FROM weacon_user_bot_outbox WHERE id=?', [outbox.id]);
      assert.equal(saved.status, 'pending'); assert.equal(saved.content_encrypted, 'cancelled');
      assert.equal(saved.terminal_message_id, 'terminal'); assert.equal(saved.pending_card_state, null);
      await store.markBotReplacementDelivered(outbox.id, 'terminal', 'conclusion');
      assert.equal((await db.queryOne('SELECT status FROM weacon_user_bot_outbox WHERE id=?', [outbox.id])).status, 'sent');
      await db.execute("UPDATE weacon_user_bot_outbox SET card_state='error' WHERE id=?", [outbox.id]);
      await store.markBotReplacementDelivered(outbox.id, 'terminal', 'conclusion');
      assert.equal((await db.queryOne('SELECT status FROM weacon_user_bot_outbox WHERE id=?', [outbox.id])).status, 'pending');
    });
    // Independent globals model separate Platform workers over the same real DB.
    function independentControl(controlRds = rds) {
      const exports = {};
      const compiled = ts.transpileModule(readFileSync(path.join(root, 'module/tasks/subagent-injection-control.ts'), 'utf8'),
        { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
      new Function('exports', 'require', 'globalThis', compiled)(exports,
        name => name === '../rds' ? controlRds : name === 'node:crypto' ? { randomUUID } : {}, {});
      return exports;
    }
    const resetPause = settings => db.execute('UPDATE weacon_task_chats SET settings_json=? WHERE chat_id=\'chat\'', [JSON.stringify({ model: 'retained', ...settings })]);
    const readSettings = async () => {
      const { settings_json } = await db.queryOne("SELECT settings_json FROM weacon_task_chats WHERE chat_id='chat'");
      return typeof settings_json === 'string' ? JSON.parse(settings_json) : settings_json;
    };
    const targeted = (control, id, stop, verdict = 'noop') => control.stopWithTargetedSubagentInjectionsPaused('chat', id, stop, () => verdict);
    await t.test('a stale targeted Stop restores the previous pause and durable continuation receipts', async () => {
      for (const previous of [undefined, 'previous-pause']) {
        await resetPause({ subagentInjectionPauseId: previous,
          ...(previous ? { subagentInjectionResumeRequests: { original: previous } } : {}) });
        const c = independentControl();
        await targeted(c, 'bot-stop:stale', async () => {
          assert.equal((await readSettings()).subagentInjectionPauseId, 'bot-stop:stale');
          return 'run-changed';
        });
        const saved = await readSettings();
        assert.equal(saved.subagentInjectionPauseId, previous);
        assert.deepEqual(saved.subagentInjectionResumeRequests, previous ? { original: previous } : undefined);
        assert.equal(saved.model, 'retained');
        assert.equal(await c.dispatchSubagentResult('chat', async () => 'injected'), previous ? null : 'injected');
      }
    });
    await t.test('a newer cross-worker Stop and user acceptance cannot be undone by stale rollback', async () => {
      await resetPause({});
      const c = independentControl(), newer = independentControl();
      await targeted(c, 'bot-stop:old', async () => {
        await newer.stopWithSubagentInjectionsPaused('chat', async () => {});
      });
      const newest = (await readSettings()).subagentInjectionPauseId;
      assert.ok(newest); assert.notEqual(newest, 'bot-stop:old');
      await resetPause({});
      await targeted(c, 'bot-stop:user-accepted', async () => {
        await newer.dispatchUserTurn('chat', async () => ({ ok: true }), 'bot-stop:user-accepted', 'user-turn');
      });
      assert.equal((await readSettings()).subagentInjectionPauseId, undefined);
    });
    await t.test('rollback keeps prompts captured during Stop resumable, including pending callback receipts', async () => {
      await resetPause({ subagentInjectionPauseId: 'previous' });
      const c = independentControl(), other = independentControl();
      await targeted(c, 'bot-stop:rollback', async () => {
        await other.dispatchUserTurn('chat', async () => ({ ok: false }), 'bot-stop:rollback', 'pending');
      });
      assert.equal((await readSettings()).subagentInjectionResumeRequests.pending, 'previous');
      await other.dispatchUserTurn('chat', async () => ({ ok: true }), 'bot-stop:rollback', 'queued-later');
      assert.equal((await readSettings()).subagentInjectionPauseId, undefined);
      await resetPause({ subagentInjectionPauseId: 'previous', subagentInjectionResumeRequests: { earlier: 'previous' } });
      await targeted(c, 'bot-stop:earlier-ack', async () => {
        await other.acknowledgeSubagentInjectionResume({ chatId: 'chat', taskId: 'task', agentId: 'agent', provider: 'claude-code', actionId: 'earlier' });
      });
      assert.equal((await readSettings()).subagentInjectionPauseId, undefined, 'an early accepted continuation must survive rollback');
    });
    await t.test('a callback straddling rollback atomically clears the restored prior pause', async () => {
      await resetPause({ subagentInjectionPauseId: 'previous', subagentInjectionResumeRequests: { earlier: 'previous' } });
      let releaseFallback, firstAttempt;
      const fallback = new Promise(resolve => { releaseFallback = resolve; });
      const first = new Promise(resolve => { firstAttempt = resolve; });
      let callback;
      const other = independentControl({ ...rds, executeWeacon: async (sql, args) => {
        const result = await db.execute(sql, args);
        if (sql.includes('SET settings_json = JSON_REMOVE(settings_json,') && args[1] === 'previous') {
          assert.equal(result.affectedRows, 0);
          firstAttempt(); await fallback;
        }
        return result;
      } });
      await targeted(independentControl(), 'bot-stop:interleaved', async () => {
        callback = other.acknowledgeSubagentInjectionResume({ chatId: 'chat', taskId: 'task', agentId: 'agent', provider: 'claude-code', actionId: 'earlier' });
        await first;
      });
      assert.equal((await readSettings()).subagentInjectionPauseId, 'previous');
      releaseFallback(); await callback;
      assert.equal((await readSettings()).subagentInjectionPauseId, undefined);
    });
    await t.test('rollback preserves a newly recorded continuation captured before the tentative Stop', async () => {
      await resetPause({ subagentInjectionPauseId: 'previous' });
      const other = independentControl();
      await targeted(independentControl(), 'bot-stop:before', async () => {
        await other.dispatchUserTurn('chat', async () => ({ ok: false }), 'previous', 'prepared-earlier');
      });
      assert.equal((await readSettings()).subagentInjectionResumeRequests['prepared-earlier'], 'previous');
      await other.acknowledgeSubagentInjectionResume({ chatId: 'chat', taskId: 'task', agentId: 'agent', provider: 'claude-code', actionId: 'prepared-earlier' });
      assert.equal((await readSettings()).subagentInjectionPauseId, undefined);
    });
    await t.test('targeted Stop waits for durable metadata and supersedes a deferred legacy write safely', async () => {
      await resetPause({});
      let fail = true, sent = 0;
      const failing = independentControl({ ...rds, withWeaconTransaction: async fn => {
        if (fail) throw new Error('DB unavailable'); return rds.withWeaconTransaction(fn);
      } });
      await assert.rejects(targeted(failing, 'bot-stop:db-failure', async () => { sent++; }), /DB unavailable/);
      assert.equal(sent, 0);
      assert.equal((await readSettings()).subagentInjectionPauseId, undefined);
      fail = false;
      await targeted(failing, 'bot-stop:db-failure', async () => { sent++; });
      assert.equal(sent, 1); assert.equal((await readSettings()).subagentInjectionPauseId, undefined);
      let failLegacy = true;
      const c = independentControl({ ...rds, executeWeacon: async (...args) => {
        if (failLegacy) { failLegacy = false; throw new Error('legacy pause write deferred'); }
        return rds.executeWeacon(...args);
      } });
      await c.stopWithSubagentInjectionsPaused('chat', async () => {});
      await targeted(c, 'bot-stop:latest', async () => {}, 'stopped');
      await c.retryPendingSubagentStops();
      assert.equal((await readSettings()).subagentInjectionPauseId, 'bot-stop:latest');
    });
    await t.test('unknown targeted Stop survives restart without rotating the fence or discarding new receipts', async () => {
      await resetPause({});
      const c = independentControl();
      await targeted(c, 'bot-stop:unknown', async () => {}, 'unknown');
      await independentControl().dispatchUserTurn('chat', async () => ({ ok: false }), 'bot-stop:unknown', 'pending');
      await targeted(independentControl(), 'bot-stop:unknown', async () => {}, 'noop');
      const saved = await readSettings();
      assert.equal(saved.subagentInjectionPauseId, 'bot-stop:unknown');
      assert.equal(saved.subagentInjectionResumeRequests.pending, 'bot-stop:unknown');
      await independentControl().dispatchUserTurn('chat', async () => ({ ok: true }), 'bot-stop:unknown', 'accepted');
      assert.equal((await readSettings()).subagentInjectionPauseId, undefined);
    });
    await t.test('Outbox refresh preserves in-flight leases and records a pending render', async () => {
      await db.execute("UPDATE weacon_user_bot_outbox SET status='sending',lease_expires_at=DATE_ADD(NOW(3),INTERVAL 1 MINUTE),pending_card_state=NULL WHERE source_message_id=1");
      await api.refreshTurnControlCard(1);
      const row = await db.queryOne('SELECT status,lease_expires_at,pending_card_state FROM weacon_user_bot_outbox WHERE source_message_id=1');
      assert.equal(row.status, 'sending'); assert.ok(row.lease_expires_at); assert.equal(row.pending_card_state, 'processing');
    });
    await t.test('deleting a source message cleans its controls for old and new Bot deletion paths', async () => {
      await db.execute('DELETE FROM weacon_user_bot_messages WHERE id=1');
      assert.equal((await db.queryOne('SELECT COUNT(*) AS count FROM weacon_user_bot_turn_controls WHERE source_message_id=1')).count, 0);
    });
  } finally {
    await pool.end();
    await admin.query(`DROP DATABASE \`${database}\``);
    await admin.end();
  }
});
