import { testSocket } from './test-socket.mjs';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import mysql from 'mysql2/promise';
import ts from 'typescript';

function load(file, modules) {
  const code = ts.transpileModule(fs.readFileSync(new URL('../' + file, import.meta.url), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
  }).outputText;
  const exports = {};
  new Function('exports', 'require', code)(exports, (name) => {
    if (name === 'server-only') return {};
    if (!(name in modules)) throw new Error(`missing test dependency ${name}`);
    return modules[name];
  });
  return exports;
}


test('temporary slots use SQL locks, recover resets and replace exactly one history', { skip: !testSocket, timeout: 60000 }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'weacon-temporary-sql-'));
  const socket = testSocket;
  let pool;
  t.after(async () => {
    await pool?.end();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  let connection;
  for (let i = 0; i < 100; i++) {
    try { connection = await mysql.createConnection({ socketPath: socket, user: 'root', multipleStatements: true }); break; }
    catch { await new Promise((r) => setTimeout(r, 100)); }
  }
  assert.ok(connection);
  await connection.query('CREATE DATABASE temporary_chat_test');
  await connection.changeUser({ database: 'temporary_chat_test' });
  for (const file of ['001_weacon_schema.sql', '017_chat_ai_title.sql', '056_chat_message_deliveries.sql', '069_task_temporary_chats.sql', '070_chat_temporary_chats.sql']) {
    await connection.query(fs.readFileSync(new URL(`../module/rds/migrations/${file}`, import.meta.url), 'utf8'));
  }
  await connection.query(`ALTER TABLE weacon_tasks ADD workspace_kind varchar(32) DEFAULT 'task',
    ADD worktree_status varchar(32) DEFAULT 'ready', ADD archived_at datetime NULL, ADD archive_job_id varchar(64) NULL;
    ALTER TABLE weacon_task_chats ADD chat_kind varchar(32) DEFAULT 'task-chat', ADD status varchar(32) NULL;
    CREATE TABLE weacon_chat_message_queue (chat_id varchar(64), prompt_text text);`);
  await connection.query(`INSERT INTO weacon_tasks (task_id, owner_sso_id, agent_id, name, repos) VALUES
    ('task-a','owner','agent','A','[]'), ('task-b','owner','agent','B','[]');
    INSERT INTO weacon_task_chats (chat_id,task_id,owner_sso_id,title) VALUES ('normal','task-a','owner','normal');`);
  await connection.end();
  pool = mysql.createPool({ socketPath: socket, user: 'root', database: 'temporary_chat_test', connectionLimit: 12 });
  const query = async (sql, params = []) => (await pool.execute(sql, params))[0];
  const transaction = async (fn) => {
    const c = await pool.getConnection();
    const tx = { query: async (sql, params = []) => (await c.execute(sql, params))[0],
      queryOne: async (sql, params = []) => (await c.execute(sql, params))[0][0] ?? null,
      execute: async (sql, params = []) => { const [r] = await c.execute(sql, params); return { affectedRows: r.affectedRows, insertId: r.insertId }; } };
    try { await c.beginTransaction(); const result = await fn(tx); await c.commit(); return result; }
    catch (error) { await c.rollback(); throw error; } finally { c.release(); }
  };
  const store = load('module/tasks/temporary-chat-store.ts', {
    'node:crypto': crypto, '../rds': { withWeaconTransaction: transaction,
      queryOneWeaconRow: async (...args) => (await query(...args))[0] ?? null,
      executeWeacon: async (sql, params) => { const r = await query(sql, params); return { affectedRows: r.affectedRows }; } },
    '../rds/schema': { ensureTemporaryChatSchema: async () => {}, ensureChatTemporarySchema: async () => {}, chatTemporarySchemaAvailable: async () => true },
    './user-session-reference-store': { scheduleUserSessionReferenceCleanup: async () => {} },
    './chat-message-attributions': { deleteChatMessageMetadata: async () => {} },
  });
  const ledger = load('module/tasks/chat-delivery-ledger.ts', {
    'node:crypto': crypto, '../rds': { withWeaconTransaction: transaction, queryWeaconRows: query,
      queryOneWeaconRow: async (...args) => (await query(...args))[0] ?? null },
    '../rds/schema': { ensureChatDeliverySchema: async () => {} },
    './temporary-chat-store': store,
  });
  const input = { taskId: 'task-a', requestId: crypto.randomUUID(), expectedGeneration: 0, provider: 'codex' };
  const race = await Promise.allSettled(Array.from({ length: 8 }, (_, i) => store.beginTemporaryChatReset({ ...input, requestId: i ? crypto.randomUUID() : input.requestId })));
  assert.equal(race.filter((r) => r.status === 'fulfilled').length, 1);
  const winner = await store.getTemporaryChatSlot('task-a');
  const first = { ...input, requestId: winner.reset_request_id };
  assert.equal((await store.beginTemporaryChatReset(first)).pending_chat_id, winner.pending_chat_id);
  await store.failTemporaryChatReset('task-a', first.requestId, 'connection lost');
  assert.equal((await store.getTemporaryChatSlot('task-a')).state, 'cleanup_failed');
  await store.beginTemporaryChatReset(first);
  await Promise.all([store.completeTemporaryChatReset('task-a', first.requestId), store.completeTemporaryChatReset('task-a', first.requestId)]);
  const old = await store.getTemporaryChatSlot('task-a');
  assert.equal(old.generation, 1);
  assert.deepEqual(await store.requireCurrentTemporaryChat(old.chat_id), { generation: 1 });
  assert.equal((await store.beginTemporaryChatReset(first)).state, 'ready', 'a lost success response is idempotent');
  await assert.rejects(store.beginTemporaryChatReset({ ...first, provider: 'claude-code' }), /ID/);
  const oldDelivery = { ownerSsoId: 'owner', taskId: 'task-a', chatId: old.chat_id,
    messageId: 'old-pending', runId: 'old-run', payloadHash: 'hash', temporaryChat: true };
  await ledger.reserveChatDelivery(oldDelivery);
  for (const status of ['unknown', 'accepted']) {
    const delivery = { ...oldDelivery, messageId: `old-${status}` };
    await ledger.reserveChatDelivery(delivery);
    await ledger.settleChatDelivery({ ...delivery, status });
  }
  await ledger.reserveChatDelivery({ ...oldDelivery, chatId: 'normal', messageId: 'normal-pending', temporaryChat: false });
  await query('INSERT INTO weacon_chat_message_queue VALUES (?, ?)', [old.chat_id, 'old queued prompt']);
  await query(`INSERT INTO weacon_chat_resources
    (chat_id,resource_id,owner_sso_id,agent_id,task_id,original_name,media_type,byte_size,sha256)
    VALUES (?, 'old-image','owner','agent','task-a','image.png','image/png',1,?)`, [old.chat_id, '0'.repeat(64)]);
  let release;
  let locked;
  const acquired = new Promise((r) => { locked = r; });
  const writing = transaction(async (tx) => { await store.lockCurrentTemporaryChat(tx, old.chat_id); locked(); await new Promise((r) => { release = r; }); });
  await acquired;
  const next = { ...first, requestId: crypto.randomUUID(), expectedGeneration: 1, provider: 'claude-code' };
  let resetAcquired = false;
  const resetting = store.beginTemporaryChatReset(next).then((v) => { resetAcquired = true; return v; });
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(resetAcquired, false, 'reset must wait for an accepted queue write');
  release(); await writing; await resetting;
  assert.equal((await ledger.getChatDelivery('owner', old.chat_id, 'old-unknown')).status, 'unknown',
    'a reservation or failed native cleanup must not discard the old receipts before commit');
  assert.equal(await store.isCurrentTemporaryChat(old.chat_id), false);
  await assert.rejects(transaction((tx) => store.lockCurrentTemporaryChat(tx, old.chat_id)), /重置/);
  await assert.rejects(ledger.reserveChatDelivery({ ...oldDelivery, messageId: 'reservation-during-reset' }), /替换|重置/);
  const reserved = await store.getTemporaryChatSlot('task-a');
  await query('INSERT INTO weacon_task_chats (chat_id,task_id,owner_sso_id,title) VALUES (?,\'task-a\',\'owner\',\'collision\')', [reserved.pending_chat_id]);
  await assert.rejects(store.completeTemporaryChatReset('task-a', next.requestId), (error) => error.code === 'ER_DUP_ENTRY');
  assert.equal((await query('SELECT * FROM weacon_chat_message_deliveries WHERE chat_id = ?', [old.chat_id])).length, 3,
    'publication failure must roll back receipt cleanup together with the old Chat');
  assert.equal((await ledger.getChatDelivery('owner', old.chat_id, 'old-accepted')).status, 'accepted');
  assert.equal((await store.getTemporaryChatSlot('task-a')).chat_id, old.chat_id);
  await query('DELETE FROM weacon_task_chats WHERE chat_id = ?', [reserved.pending_chat_id]);
  await store.completeTemporaryChatReset('task-a', next.requestId);
  const current = await store.getTemporaryChatSlot('task-a');
  assert.equal(current.generation, 2);
  assert.notEqual(current.chat_id, old.chat_id);
  assert.equal((await query("SELECT * FROM weacon_task_chats WHERE chat_kind = 'temporary-chat'")).length, 1);
  assert.equal((await query('SELECT * FROM weacon_chat_message_queue')).length, 0);
  assert.equal((await query('SELECT * FROM weacon_chat_resources')).length, 0);
  assert.equal((await query("SELECT * FROM weacon_task_chats WHERE chat_id='normal'")).length, 1);
  assert.equal((await query('SELECT * FROM weacon_chat_message_deliveries WHERE chat_id = ?', [old.chat_id])).length, 0,
    'replacement must remove pending, unknown and terminal receipts of the retired Chat');
  assert.deepEqual((await ledger.listUnsettledChatDeliveries()).map((row) => row.message_id), ['normal-pending'],
    'the recovery worker must see other Chats only, not permanently retry retired receipts');
  assert.equal(await ledger.settleChatDelivery({ ...oldDelivery, status: 'accepted' }), null,
    'a recovery request already in flight cannot recreate a removed receipt');
  await assert.rejects(ledger.reserveChatDelivery({ ...oldDelivery, messageId: 'late-old-reservation' }), /替换|重置/,
    'a slow steering preflight must not recreate the retired Chat ledger after replacement');
  assert.equal((await query('SELECT * FROM weacon_chat_message_deliveries WHERE chat_id = ?', [old.chat_id])).length, 0);
  await ledger.reserveChatDelivery({ ...oldDelivery, chatId: current.chat_id, messageId: 'current-pending' });
  await store.completeTemporaryChatReset('task-a', next.requestId);
  assert.ok(await ledger.getChatDelivery('owner', current.chat_id, 'current-pending'),
    'idempotent reset completion must preserve receipts created in the replacement Chat');
  await store.failTemporaryChatReset('task-a', next.requestId, 'late failed attempt');
  assert.equal((await store.getTemporaryChatSlot('task-a')).state, 'ready');
  await assert.rejects(store.beginTemporaryChatReset(first), /变化/);
  const other = { ...first, taskId: 'task-b', requestId: crypto.randomUUID() };
  await store.beginTemporaryChatReset(other);
  await query("UPDATE weacon_tasks SET archived_at=NOW() WHERE task_id='task-b'");
  await assert.rejects(store.completeTemporaryChatReset('task-b', other.requestId), /归档/);
  await query("UPDATE weacon_tasks SET archived_at=NULL,status='deleting' WHERE task_id='task-b'");
  await assert.rejects(store.beginTemporaryChatReset(other), /归档/);
  await assert.rejects(store.completeTemporaryChatReset('task-b', other.requestId), /归档/);
  await query("UPDATE weacon_tasks SET status='ready',archive_job_id='archive-inflight' WHERE task_id='task-b'");
  await assert.rejects(store.beginTemporaryChatReset(other), /归档/);
  await assert.rejects(store.completeTemporaryChatReset('task-b', other.requestId), /归档/);
  assert.equal((await store.getTemporaryChatSlot('task-a')).chat_id, current.chat_id);

  await t.test('two main Chats in one Task have independent histories, resets and delivery ledgers', async () => {
    await query(`INSERT INTO weacon_task_chats (chat_id,task_id,owner_sso_id,title,provider,chat_kind) VALUES
      ('main-a','task-a','owner','A','claude-code','task-chat'), ('main-b','task-a','owner','B','codex','feature-chat')`);
    const request = (mainChatId, provider, expectedGeneration = 0) => ({ taskId: 'task-a', mainChatId,
      provider, expectedGeneration, requestId: crypto.randomUUID() });
    await assert.rejects(store.beginTemporaryChatReset(request('main-a', 'codex')), /主对话/,
      'a child cannot choose a provider different from its main Chat');
    const a = request('main-a', 'claude-code'), b = request('main-b', 'codex');
    const firstResets = await Promise.all([store.beginTemporaryChatReset(a), store.beginTemporaryChatReset(b)]);
    assert.notEqual(firstResets[0].pending_chat_id, firstResets[1].pending_chat_id);
    await Promise.all([store.completeTemporaryChatReset('task-a', a.requestId, a.mainChatId),
      store.completeTemporaryChatReset('task-a', b.requestId, b.mainChatId)]);
    const oldA = await store.getTemporaryChatSlot('task-a', 'main-a');
    const oldB = await store.getTemporaryChatSlot('task-a', 'main-b');
    assert.equal(oldA.generation, 1); assert.equal(oldB.generation, 1);
    assert.deepEqual(await store.requireCurrentTemporaryChat(oldA.chat_id), { generation: 1, mainChatId: 'main-a' });
    assert.deepEqual(await store.requireCurrentTemporaryChat(oldB.chat_id), { generation: 1, mainChatId: 'main-b' });
    assert.equal((await store.getTemporaryChatSlot('task-a')).chat_id, current.chat_id,
      'migration 070 never assigns or replaces the unassigned legacy Task history');
    assert.equal(await store.getTemporaryChatSlot('task-a', 'normal'), null);
    const rows = await query('SELECT chat_id, provider, status FROM weacon_task_chats WHERE chat_id IN (?, ?)', [oldA.chat_id, oldB.chat_id]);
    assert.equal(rows.find((row) => row.chat_id === oldA.chat_id).provider, 'claude-code');
    assert.equal(rows.find((row) => row.chat_id === oldB.chat_id).provider, 'codex');
    assert.ok(rows.every((row) => row.status === null), 'private temporary Chats have no business workflow status');
    const delivery = (chatId) => ({ ownerSsoId: 'owner', taskId: 'task-a', chatId,
      messageId: 'scoped-pending', runId: 'run', payloadHash: 'hash', temporaryChat: true });
    for (const chatId of [oldA.chat_id, oldB.chat_id]) {
      await ledger.reserveChatDelivery(delivery(chatId));
      await query('INSERT INTO weacon_chat_message_queue VALUES (?, ?)', [chatId, `queued for ${chatId}`]);
      await query(`INSERT INTO weacon_chat_resources
        (chat_id,resource_id,owner_sso_id,agent_id,task_id,original_name,media_type,byte_size,sha256)
        VALUES (?, ?,'owner','agent','task-a','image.png','image/png',1,?)`, [chatId, `image-${chatId}`, '0'.repeat(64)]);
    }
    const nextA = request('main-a', 'claude-code', 1);
    const race = await Promise.allSettled(Array.from({ length: 6 }, (_, index) => store.beginTemporaryChatReset(index
      ? request('main-a', 'claude-code', 1) : nextA)));
    assert.equal(race.filter((result) => result.status === 'fulfilled').length, 1, 'only one replacement of main A may reserve generation 2');
    const pending = await store.getTemporaryChatSlot('task-a', 'main-a');
    assert.equal(await store.isCurrentTemporaryChat(oldA.chat_id), false);
    assert.equal(await store.isCurrentTemporaryChat(oldB.chat_id), true, 'resetting A never fences B');
    await assert.rejects(ledger.reserveChatDelivery({ ...delivery(oldA.chat_id), messageId: 'late-a' }), /替换|重置/);
    await ledger.reserveChatDelivery({ ...delivery(oldB.chat_id), messageId: 'during-a-reset' });
    await store.failTemporaryChatReset('task-a', pending.reset_request_id, 'lost reply', 'main-a');
    assert.equal((await store.getTemporaryChatSlot('task-a', 'main-b')).state, 'ready');
    assert.ok(await ledger.getChatDelivery('owner', oldA.chat_id, 'scoped-pending'), 'failed native cleanup retains A receipts');
    await store.completeTemporaryChatReset('task-a', pending.reset_request_id, 'main-a');
    const newA = await store.getTemporaryChatSlot('task-a', 'main-a');
    assert.equal(newA.generation, 2); assert.notEqual(newA.chat_id, oldA.chat_id);
    assert.equal((await store.getTemporaryChatSlot('task-a', 'main-b')).chat_id, oldB.chat_id);
    assert.equal(await ledger.getChatDelivery('owner', oldA.chat_id, 'scoped-pending'), null);
    assert.ok(await ledger.getChatDelivery('owner', oldB.chat_id, 'scoped-pending'));
    assert.equal((await query('SELECT * FROM weacon_chat_message_queue WHERE chat_id = ?', [oldA.chat_id])).length, 0);
    assert.equal((await query('SELECT * FROM weacon_chat_message_queue WHERE chat_id = ?', [oldB.chat_id])).length, 1);
    assert.equal((await query('SELECT * FROM weacon_chat_resources WHERE chat_id = ?', [oldB.chat_id])).length, 1);
    assert.equal(await ledger.settleChatDelivery({ ...delivery(oldA.chat_id), status: 'accepted' }), null,
      'an in-flight recovery of A cannot resurrect its retired receipt');
    await assert.rejects(ledger.reserveChatDelivery({ ...delivery(oldA.chat_id), messageId: 'retired-a' }), /替换|重置/);

    const deletedMainReset = request('main-a', 'claude-code', 2);
    await store.beginTemporaryChatReset(deletedMainReset);
    await transaction(async (tx) => {
      await tx.queryOne('SELECT task_id FROM weacon_tasks WHERE task_id = ? FOR UPDATE', ['task-a']);
      await tx.queryOne('SELECT chat_id FROM weacon_task_chats WHERE chat_id = ? FOR UPDATE', ['main-a']);
      await store.cleanupMainChatTemporary(tx, 'main-a');
      await tx.execute('DELETE FROM weacon_task_chats WHERE chat_id = ?', ['main-a']);
    });
    await assert.rejects(store.completeTemporaryChatReset('task-a', deletedMainReset.requestId, 'main-a'), /主对话已删除/,
      'a slow native reset cannot publish a child after its parent was deleted');
    assert.equal(await store.getTemporaryChatSlot('task-a', 'main-a'), null);
    assert.equal((await query('SELECT * FROM weacon_task_chats WHERE chat_id = ?', [newA.chat_id])).length, 0);
    assert.equal((await store.getTemporaryChatSlot('task-a', 'main-b')).chat_id, oldB.chat_id);
    assert.ok(await ledger.getChatDelivery('owner', oldB.chat_id, 'scoped-pending'));
    await transaction(async (tx) => {
      await tx.queryOne('SELECT task_id FROM weacon_tasks WHERE task_id = ? FOR UPDATE', ['task-a']);
      await store.cleanupTaskChatTemporaries(tx, 'task-a');
    });
    assert.equal((await query('SELECT * FROM weacon_chat_temporary_chats WHERE task_id = ?', ['task-a'])).length, 0);
    for (const table of ['weacon_task_chats', 'weacon_chat_resources', 'weacon_chat_message_queue', 'weacon_chat_message_deliveries']) {
      assert.equal((await query(`SELECT * FROM ${table} WHERE chat_id = ?`, [oldB.chat_id])).length, 0, `Task cleanup removes B from ${table}`);
    }
    assert.equal((await store.getTemporaryChatSlot('task-a')).chat_id, current.chat_id, 'chat-scoped cleanup preserves the legacy slot');
    assert.equal((await query('SELECT * FROM weacon_task_chats WHERE chat_id = ?', ['main-b'])).length, 1,
      'the scope helper only removes temporary child metadata');
  });
});

test('temporary runtime never commits an uncertain reset and reuses its logical identity', async () => {
  const slot = { generation: 0, chat_id: null, pending_chat_id: crypto.randomUUID(), pending_provider: 'codex', state: 'resetting' };
  const actions = [], completed = [], failures = [];
  let attempt = 0;
  const runtime = load('module/tasks/temporary-chat.ts', {
    './providers': { CHAT_PROVIDERS: ['claude-code', 'codex', 'traex', 'pi', 'dsh'] },
    '../agents/registry': { dispatchAction: async (_id, action) => {
      if (action.type === 'aiagent-capabilities') return { ok: true, body: { ok: true, result: { temporaryChat: 1,
        temporaryChatProviders: ['codex'], providers: { codex: { available: true } } } } };
      actions.push(action.payload);
      if (!attempt++) return { ok: false, status: 504 };
      return { ok: true, body: { ok: true, result: { chatId: slot.pending_chat_id, generation: 1, reset: true } } };
    } },
    './registry': { getChatById: async () => null, getChatRuntimeSnapshot: async () => null },
    './temporary-chat-store': { TemporaryChatError: class extends Error {},
      beginTemporaryChatReset: async () => slot, completeTemporaryChatReset: async (...args) => completed.push(args),
      failTemporaryChatReset: async (...args) => failures.push(args), getTemporaryChatSlot: async () => slot },
  });
  const task = { task_id: 'task', name: 'Task', agent_id: 'agent', repos: [] };
  const input = { taskId: 'task', provider: 'codex', expectedGeneration: 0, requestId: crypto.randomUUID() };
  await assert.rejects(runtime.resetTaskTemporaryChat(task, input), /待确认/);
  assert.equal(completed.length, 0); assert.equal(failures.length, 1);
  await runtime.resetTaskTemporaryChat(task, input);
  assert.equal(completed.length, 1);
  assert.deepEqual(actions[0], actions[1]);
  assert.equal(actions[0].previousGeneration, undefined, 'initial generation has no previous native slot');
});
