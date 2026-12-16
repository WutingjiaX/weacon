import { testSocket } from './test-socket.mjs';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import mysql from 'mysql2/promise';
import ts from 'typescript';
import jwt from 'jsonwebtoken';
import * as titles from '../module/tasks/chat-title-normalize.mjs';
import * as searchVisibility from '../module/search/visibility.mjs';
import * as loginPolicy from '../module/desktop/login-policy.mjs';
import * as discoveryPolicy from '../module/local-chats/discovery-policy.mjs';

function load(file, modules = {}) {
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
const protocol = load('module/local-chats/protocol.ts', { 'node:crypto': crypto, 'node:path': path });
const event = (extra = {}) => ({ protocolVersion: 1, eventId: crypto.randomUUID(), agentId: 'agent', provider: 'codex',
  sessionId: 'native-1', providerHomeKey: 'home-1', locatorId: 'locator-1', cwd: '/home/a/project',
  branchName: 'main', branchKind: 'branch', eventType: 'session-start', sequence: 1, observedAt: new Date().toISOString(), ...extra });

test('local event validation preserves binary identity, full cwd and branch separation', () => {
  assert.equal(protocol.parseLocalChatEvent(event({ cwd: '/home/a/空 格/../项目/' })).cwd, '/home/a/项目');
  assert.notEqual(protocol.identityKey('/Foo'), protocol.identityKey('/foo'));
  assert.notEqual(protocol.identityKey('a', 'b:c'), protocol.identityKey('a:b', 'c'));
  assert.equal(protocol.folderDisplayName('/'), '/');
  assert.equal(protocol.folderDisplayName('C:\\Work\\项目'), '项目');
  assert.equal(protocol.parseLocalChatEvent(event({ provider: 'traex' })).provider, 'traex');
  assert.throws(() => protocol.parseLocalChatEvent(event({ provider: 'unsupported' })));
  for (const changes of [{ cwd: 'relative' }, { ownerSsoId: 'forged' }, { transcriptPath: '/etc/passwd' },
    { branchKind: 'detached', branchKey: 'abcd' }, { sequence: 0 }, { protocolVersion: 2 }, { runtimeState: 'done' }]) {
    assert.throws(() => protocol.parseLocalChatEvent(event(changes)));
  }
});

test('local runtime uses its own evidence lease and never invents a completion', () => {
  assert.deepEqual(protocol.localRuntimeSnapshot('running', new Date(1000), 1001), { running: true, run_state: 'running' });
  assert.deepEqual(protocol.localRuntimeSnapshot('running', new Date(1000), 100_001), { running: false, run_state: 'stale' });
  assert.deepEqual(protocol.localRuntimeSnapshot('unknown', new Date()), { running: false, run_state: 'stale' });
  assert.deepEqual(protocol.localRuntimeSnapshot('ended', new Date()), { running: false, run_state: 'idle' });
});

test('local HTTP rejects oversized or malformed bodies before touching authentication', async () => {
  let authenticated = 0;
  const http = load('module/local-chats/http.ts', { 'next/server': { NextResponse: { json: (body, options) => ({ body, status: options?.status ?? 200 }) } },
    '../agents/registry': { getAgent: async () => { authenticated++; return null; } }, '../devbox/keys': {}, '../rds': {},
    '../rds/schema': {}, './index': {}, './protocol': protocol });
  const oversized = await http.postLocalChatEvent(new Request('http://platform/events', { method: 'POST', body: 'x'.repeat(40_000) }));
  assert.equal(oversized.status, 413);
  const invalid = await http.postLocalChatEvent(new Request('http://platform/events', { method: 'POST', body: JSON.stringify(event({ ownerSsoId: 'forged-owner' })) }));
  assert.equal(invalid.status, 400);
  assert.equal(authenticated, 0);
});


test('isolated SQL local registration: concurrency, resume, tombstones, ordering, binding fence and title CAS', { skip: !testSocket, timeout: 60000 }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'weacon-local-chat-sql-'));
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
  assert.ok(connection, 'isolated DB did not start');
  await connection.query('CREATE DATABASE local_chat_test CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci');
  await connection.changeUser({ database: 'local_chat_test' });
  for (const file of ['001_weacon_schema.sql', '003_task_setup_automations.sql', '008_task_archiving.sql', '011_analytics_events.sql', '017_chat_ai_title.sql', '049_task_pinning.sql', '058_chat_status.sql', '068_local_terminal_chats.sql', '082_desktop_terminal.sql']) {
    await connection.query(fs.readFileSync(new URL(`../module/rds/migrations/${file}`, import.meta.url), 'utf8'));
  }
  await connection.query("ALTER TABLE weacon_tasks ADD workspace_kind varchar(32) DEFAULT 'task'; ALTER TABLE weacon_agents ADD device_type varchar(16) DEFAULT 'local'; ALTER TABLE weacon_task_chats ADD chat_kind varchar(32) DEFAULT 'task-chat'");
  await connection.query(`ALTER TABLE weacon_requirements ADD deleted_at datetime NULL;
    CREATE TABLE weacon_devbox_team_shares (agent_id varchar(64), team_id bigint);
    CREATE TABLE weacon_chat_collaborations (chat_id varchar(64), source_task_id varchar(64), source_owner_sso_id varchar(128), target_owner_sso_id varchar(128));`);
  await connection.query("INSERT INTO weacon_agents (agent_id, ip, port, owner_sso_id) VALUES ('agent', '127.0.0.1', 1, 'owner')");
  await connection.query("INSERT INTO weacon_devbox_keys (key_value, owner_sso_id, agent_id, consumed_at, expires_at) VALUES ('credential', 'owner', 'agent', NOW(), NOW())");
  await connection.end();
  pool = mysql.createPool({ socketPath: socket, user: 'root', database: 'local_chat_test', connectionLimit: 8, timezone: 'Z' });
  const query = async (sql, args = []) => (await pool.execute(sql, args))[0];
  const transaction = async (fn) => {
    const c = await pool.getConnection();
    const tx = { query: async (sql, args = []) => (await c.execute(sql, args))[0],
      queryOne: async (sql, args = []) => (await c.execute(sql, args))[0][0] ?? null,
      execute: async (sql, args = []) => { const [r] = await c.execute(sql, args); return { affectedRows: r.affectedRows, insertId: r.insertId }; } };
    try { await c.beginTransaction(); const value = await fn(tx); await c.commit(); return value; }
    catch (error) { await c.rollback(); throw error; } finally { c.release(); }
  };
  const rds = { withWeaconTransaction: transaction, queryWeaconRows: query, queryOneWeaconRow: async (...args) => (await query(...args))[0] ?? null,
    executeWeacon: async (sql, args = []) => { const [r] = await pool.execute(sql, args); return { affectedRows: r.affectedRows }; } };
  const registry = load('module/tasks/registry.ts', { '../rds': rds, '../rds/schema': {}, './providers': {},
    './chat-fork-store': {}, './session-state-store.mjs': { createSessionStateStore: () => ({}) } });
  let archiveBridge = false;
  let archiveEnabled = false;
  const archiveSchema = { localFolderArchiveBridgeAvailable: async () => archiveBridge, localFolderArchiveSchemaAvailable: async () => archiveEnabled };
  const desktopSchema = { desktopTerminalSchemaAvailable: async () => true, ensureDesktopLoginSchema: async () => {},
    localChatsSchemaAvailable: async () => true };
  const desktopConfig = { sessionSecret: () => 'test-secret-for-desktop-session' };
  const workspaceGuard = load('module/desktop/workspace-guard.ts', { '../rds/schema': desktopSchema });
  const desktopAccess = load('module/local-chats/desktop-access.ts', { '../rds': rds });
  const store = load('module/local-chats/store.ts', { 'node:crypto': crypto, '../tasks/chat-title-normalize.mjs': titles,
    './protocol': protocol, get '../desktop/launches'() { return desktopLaunch; } });
  const desktopLaunch = load('module/desktop/launches.ts', { 'node:crypto': crypto, '../auth/config': desktopConfig,
    '../rds': rds, '../rds/schema': desktopSchema, '../local-chats/protocol': protocol, '../local-chats/store': store,
    '../tasks/create-task-chat': { canCreateTaskChat: task => task.worktree_status === 'ready' }, './login-policy.mjs': loginPolicy,
    './workspace-guard': workspaceGuard });

  const identity = { agentId: 'agent', ownerSsoId: 'owner', bindingKey: 'credential', bindingGeneration: protocol.identityKey('credential') };
  const accept = (e, who = identity) => transaction((tx) => store.acceptLocalChatEvent(tx, protocol.parseLocalChatEvent(e), who,
    (transaction, chatId, title, actionId) => registry.beginChatTitleGeneration(chatId, title, actionId, { local: true, transaction }), archiveBridge));
  const first = event();
  const concurrent = await Promise.all(Array.from({ length: 8 }, () => accept(first)));
  assert.equal(new Set(concurrent.map((r) => r.chatId)).size, 1);
  assert.equal(concurrent.filter((r) => r.created).length, 1);
  assert.equal(concurrent.filter((r) => r.duplicate).length, 7);
  assert.equal((await query('SELECT * FROM weacon_tasks')).length, 1);
  const original = concurrent[0];
  const resumed = await accept(event({ sequence: 3, cwd: '/other/place', branchName: 'feat/new', eventType: 'prompt', firstQuery: '修复支付异常', runtimeState: 'running' }));
  assert.equal(resumed.chatId, original.chatId);
  assert.equal(resumed.taskId, original.taskId);
  assert.ok(resumed.titleGeneration);
  await accept(event({ sequence: 2, eventType: 'stop', runtimeState: 'idle' }));
  const binding = (await query('SELECT * FROM weacon_local_chat_bindings WHERE chat_id = ?', [original.chatId]))[0];
  assert.equal(Number(binding.desktop_mounted), 0, 'legacy registration keeps the default after migration');
  assert.equal(binding.folder_id, original.folderId);
  assert.equal(binding.runtime_state, 'running');
  assert.equal(Number(binding.last_sequence), 3);
  assert.equal(binding.initial_cwd, first.cwd);
  assert.equal(binding.latest_cwd, '/other/place');
  assert.equal((await query('SELECT * FROM weacon_local_folders')).length, 1, 'resume must not create an empty folder');
  const second = await accept(event({ sessionId: 'native-2', firstQuery: '修复支付异常' }));
  assert.equal(second.taskId, original.taskId);
  assert.notEqual(second.chatId, original.chatId);
  const traex = await accept(event({ provider: 'traex', sessionId: 'native-2', firstQuery: 'TraeX 独立首问' }));
  assert.equal(traex.taskId, second.taskId);
  assert.notEqual(traex.chatId, second.chatId, 'native IDs from different providers must not collide');
  assert.equal((await query('SELECT provider, title FROM weacon_task_chats WHERE chat_id = ?', [traex.chatId]))[0].provider, 'traex');
  const titleBefore = (await query('SELECT title FROM weacon_task_chats WHERE chat_id = ?', [original.chatId]))[0].title;
  await query("UPDATE weacon_task_chats SET title = '我的名称', title_source = 'manual' WHERE chat_id = ?", [original.chatId]);
  assert.notEqual(titleBefore, '我的名称');
  await accept(event({ sequence: 4, firstQuery: '迟到首问' }));
  assert.equal(await registry.completeChatTitleGeneration(original.chatId, resumed.titleGeneration.actionId, '迟到AI名称'), false);
  assert.equal((await query('SELECT title FROM weacon_task_chats WHERE chat_id = ?', [original.chatId]))[0].title, '我的名称');
  await assert.rejects(accept({ ...first, cwd: '/changed' }), (e) => e.status === 409);
  await assert.rejects(accept(event(), { ...identity, ownerSsoId: 'intruder' }), (e) => e.status === 401);
  await accept(event({ sessionId: 'other-home-session', providerHomeKey: 'HOME' }));
  await accept(event({ sessionId: 'other-home-session', providerHomeKey: 'home' }));
  const separate = await accept(event({ sessionId: 'case-sensitive', cwd: '/home/A/project' }));
  assert.notEqual(separate.folderId, original.folderId);
  const nonGit = await accept(event({ sessionId: 'nongit', branchKind: 'non_git', branchName: 'default' }));
  const defaultBranch = await accept(event({ sessionId: 'default-branch', branchKind: 'branch', branchName: 'default' }));
  assert.notEqual(nonGit.taskId, defaultBranch.taskId);
  const localIndex = load('module/local-chats/index.ts', { '../rds': rds, '../rds/schema': { ...archiveSchema, ensureLocalChatsSchema: async () => {}, localChatsSchemaAvailable: async () => true },
    '../tasks/registry': registry, '../tasks/chat-title': { generateChatTitle: async () => {} }, '../tasks/bus': { publishChatEvent: () => {} },
    './notifications': { notifyLocalCompletion: async () => {} }, './store': store, './protocol': protocol, './desktop-access': desktopAccess });
  const treePath = load('module/local-chats/tree-path.ts', { '../rds': rds,
    '../rds/schema': { ...archiveSchema, localChatsSchemaAvailable: async () => true } });
  assert.deepEqual(await treePath.getLocalChatTreePath('owner', original.chatId), {
    agentId: 'agent', folderId: original.folderId, taskId: original.taskId, chatId: original.chatId,
  }, 'path follows the original binding even after cwd and branch change');
  assert.equal(await treePath.getLocalChatTreePath('intruder', original.chatId), null);
  assert.equal(await treePath.getLocalChatTreePath('owner', 'missing'), null);
  await localIndex.hideLocalChat('owner', original.chatId);
  assert.equal(await treePath.getLocalChatTreePath('owner', original.chatId), null);
  await localIndex.hideLocalTask('owner', original.taskId);
  assert.equal(await treePath.getLocalChatTreePath('owner', second.chatId), null);
  assert.equal((await accept(event({ sequence: 9 }))).hidden, true);
  const afterHidden = await accept(event({ sessionId: 'new-after-hidden' }));
  assert.equal(afterHidden.taskId, original.taskId);
  const visible = await localIndex.decorateLocalChats(await query('SELECT * FROM weacon_task_chats'));
  assert.ok(visible.some((chat) => chat.chat_id === afterHidden.chatId));
  assert.ok(!visible.some((chat) => chat.chat_id === original.chatId));
  const tree = load('module/local-chats/tree.ts', { '../rds': rds, '../rds/schema': { ...archiveSchema, localChatsSchemaAvailable: async () => true },
    './index': localIndex, './protocol': protocol });
  const firstPage = await tree.listLocalTree('owner', { agentId: 'agent', limit: 1 });
  assert.equal(firstPage.folders.length, 1);
  assert.equal(firstPage.folders[0].cwdAbsolute, '/home/a/project');
  assert.ok(firstPage.nextCursor);
  assert.ok(firstPage.folders[0].tasks.flatMap((branch) => branch.chats).some((chat) => chat.chat_id === afterHidden.chatId));
  assert.ok(!firstPage.folders[0].tasks.flatMap((branch) => branch.chats).some((chat) => chat.chat_id === original.chatId));
  assert.equal((await tree.listLocalTree('owner', { after: firstPage.nextCursor, limit: 1 })).folders[0].cwdAbsolute, '/home/A/project');
  assert.deepEqual((await tree.listLocalTree('intruder')).folders, []);
  assert.deepEqual((await tree.listLocalTree('owner', { agentId: 'wrong-agent' })).folders, []);
  const layerQueries = [];
  const layers = load('module/local-chats/tree-layers.ts', { '../rds': { ...rds, queryWeaconRows: async (sql, args) => {
    layerQueries.push(sql); return query(sql, args);
  } }, '../rds/schema': { ...archiveSchema, localChatsSchemaAvailable: async () => true }, './index': localIndex, './protocol': protocol });
  const folders = await layers.listLocalTreeLayer('owner', { level: 'folders', agentId: 'agent', limit: 1 });
  assert.equal(folders.items[0].folderId, original.folderId);
  assert.ok(!('tasks' in folders.items[0]), 'folder payload must not preload branches');
  assert.equal(layerQueries.length, 1);
  assert.ok(!layerQueries[0].includes('weacon_task_chats'), 'folder query must not read conversations');
  assert.ok(folders.nextCursor);
  assert.equal((await layers.listLocalTreeLayer('owner', { level: 'folders', agentId: 'agent', after: folders.nextCursor, limit: 1 })).items[0].folderId, separate.folderId);
  const branches = await layers.listLocalTreeLayer('owner', { level: 'branches', agentId: 'agent', folderId: original.folderId, limit: 1 });
  assert.equal(branches.items[0].task.task_id, original.taskId);
  assert.ok(!('chats' in branches.items[0]), 'branch payload must not preload conversations');
  assert.ok(branches.nextCursor);
  assert.ok(branches.items[0].chatCount > 0);
  assert.notEqual((await layers.listLocalTreeLayer('owner', { level: 'branches', agentId: 'agent', folderId: original.folderId,
    after: branches.nextCursor, limit: 1 })).items[0].task.task_id, original.taskId);
  const scope = { level: 'chats', agentId: 'agent', folderId: original.folderId, taskId: original.taskId, limit: 1 };
  const chatIds = [];
  let after;
  do {
    const page = await layers.listLocalTreeLayer('owner', { ...scope, after });
    chatIds.push(...page.items.map((chat) => chat.chat_id));
    after = page.nextCursor;
  } while (after);
  assert.ok(chatIds.includes(afterHidden.chatId));
  assert.ok(!chatIds.includes(original.chatId), 'hidden conversations must not appear on any page');
  assert.equal(new Set(chatIds).size, chatIds.length);
  assert.equal(branches.items[0].chatCount, chatIds.length);
  for (const [owner, changes] of [['intruder', {}], ['owner', { agentId: 'wrong-agent' }],
    ['owner', { folderId: separate.folderId }], ['owner', { taskId: 'missing' }]]) {
    assert.deepEqual((await layers.listLocalTreeLayer(owner, { ...scope, ...changes })).items, []);
  }
  for (const changes of [{ level: 'invalid' }, { agentId: undefined }, { folderId: undefined }, { taskId: undefined },
    { limit: 101 }, { after: 'bad' }, { after: '' }]) {
    await assert.rejects(layers.listLocalTreeLayer('owner', { ...scope, ...changes }), (error) => error.status === 400);
  }
  const discovery = load('module/local-chats/discovery.ts', { '../rds': rds,
    '../rds/schema': { ...archiveSchema, localChatsSchemaAvailable: async () => true }, './discovery-policy.mjs': discoveryPolicy });
  const picker = await discovery.listLocalMentionableChats('owner');
  assert.ok(picker.some((chat) => chat.chat_id === afterHidden.chatId), 'visible local chats must be discoverable across managed Tasks');
  assert.ok(!picker.some((chat) => chat.chat_id === original.chatId), 'hidden local chats stay out of the picker');
  assert.deepEqual(await discovery.listLocalMentionableChats('intruder'), []);
  const mentionRegistry = load('module/tasks/registry.ts', { '../rds': { queryWeaconRows: async () => [] },
    '../rds/schema': { ensureTaskRequirementSchema: async () => {}, ensureAgentRuntimeSchema: async () => {}, ensureAgentRuntimeSnapshotSchema: async () => {} },
    './session-state-store.mjs': { createSessionStateStore: () => ({}) }, './providers': {}, './chat-fork-store': {},
    '../local-chats/discovery': discovery });
  const allPicker = await mentionRegistry.listMentionableChats('owner', 'unrelated-managed-task');
  assert.ok(allPicker.some((chat) => chat.chat_id === afterHidden.chatId), 'the real picker aggregator includes personal terminal chats');
  assert.deepEqual(await mentionRegistry.listMentionableChats('intruder', 'unrelated-managed-task'), []);
  const legacyDiscovery = load('module/local-chats/discovery.ts', { '../rds': { queryWeaconRows: () => assert.fail('missing optional migration cannot query new tables') },
    '../rds/schema': { localChatsSchemaAvailable: async () => false }, './discovery-policy.mjs': discoveryPolicy });
  assert.deepEqual(await legacyDiscovery.listLocalMentionableChats('owner'), []);
  const metadataQueries = load('module/search/metadata-query.ts', { './visibility.mjs': searchVisibility });
  const searchQuery = metadataQueries.metadataQuery('chat', ['owner'], '', 30, undefined, true);
  const searchRows = await query(searchQuery.sql, searchQuery.params);
  assert.ok(searchRows.some((chat) => chat.id === afterHidden.chatId));
  assert.ok(!searchRows.some((chat) => chat.id === original.chatId));
  // A DevBox share alone cannot make another person's terminal sessions discoverable.
  await query("INSERT INTO weacon_teams (name, created_by) VALUES ('shared-team', 'intruder')");
  const teamId = (await query("SELECT id FROM weacon_teams WHERE name = 'shared-team'"))[0].id;
  await query('INSERT INTO weacon_devbox_team_shares (agent_id, team_id) VALUES (?, ?)', ['agent', teamId]);
  const otherSearch = metadataQueries.metadataQuery('chat', ['intruder'], '', 30, undefined, true);
  assert.deepEqual(await query(otherSearch.sql, otherSearch.params), []);
  const scanned = [];
  const content = load('module/search/content.ts', { '../rds': rds, '../rds/schema': {
    ensureDevboxSharingSchema: async () => {}, localChatsSchemaAvailable: async () => true },
    '../teams/http': { teamActorIds: (identity) => [identity.ssoId] },
    '../tasks/providers': { isChatProvider: (value) => ['codex', 'claude-code', 'traex'].includes(value) }, './visibility.mjs': searchVisibility,
    '../agents/registry': { dispatchAction: async (_agentId, action) => {
      scanned.push(...action.payload.sessions.map((session) => session.chatId));
      return { ok: true, body: { ok: true, result: { searchVersion: 1, matches: [] } } };
    } },
  });
  await content.searchContent({ ssoId: 'owner' }, 'needle');
  assert.ok(scanned.includes(afterHidden.chatId)); assert.ok(!scanned.includes(original.chatId));
  scanned.length = 0;
  await content.searchContent({ ssoId: 'intruder' }, 'needle');
  assert.deepEqual(scanned, []);
  const task = (await query('SELECT * FROM weacon_tasks WHERE task_id = ?', [original.taskId]))[0];
  assert.equal(task.workspace_kind, 'local'); assert.equal(task.worktree_status, 'unmanaged'); assert.equal(task.setup_status, 'skipped');
  // Real migration stages: no activation before all consumers understand the bridge.
  const folderArchive = load('module/local-chats/folder-archive.ts', {
    '../rds': rds, '../rds/schema': archiveSchema, './protocol': protocol,
  });
  assert.equal(await folderArchive.isLocalFolderArchived('owner', original.folderId), false);
  await assert.rejects(folderArchive.archiveLocalFolder('owner', original.folderId), (e) => e.code === 'LOCAL_FOLDER_ARCHIVE_NOT_READY');
  await query(fs.readFileSync(new URL('../module/rds/migrations/072_local_folder_archive_bridge.sql', import.meta.url), 'utf8'));
  archiveBridge = true;
  assert.equal((await accept(event({ sessionId: 'bridge-session' }))).folderId, original.folderId);
  assert.equal((await layers.listLocalTreeLayer('owner', { level: 'folders', agentId: 'agent' })).items[0].archiveSupported, false);
  await assert.rejects(folderArchive.archiveLocalFolder('owner', original.folderId), (e) => e.status === 409);
  await query(fs.readFileSync(new URL('../module/rds/migrations/073_local_folder_archive_activation.sql', import.meta.url), 'utf8'));
  archiveEnabled = true;
  await assert.rejects(folderArchive.archiveLocalFolder('intruder', original.folderId), (e) => e.status === 404);
  await assert.rejects(folderArchive.archiveLocalFolder('owner', 'missing'), (e) => e.status === 404);
  const archived = await folderArchive.archiveLocalFolder('owner', original.folderId);
  assert.ok(archived.archivedAt);
  assert.equal(archived.folderId, original.folderId);
  assert.deepEqual(await folderArchive.archiveLocalFolder('owner', original.folderId), archived, 'archive retries keep their timestamp');
  assert.equal(await folderArchive.isLocalFolderArchived('owner', original.folderId), true);
  assert.equal(await folderArchive.isLocalFolderArchived('intruder', original.folderId), false);
  assert.ok(!(await layers.listLocalTreeLayer('owner', { level: 'folders', agentId: 'agent' })).items.some(f => f.folderId === original.folderId));
  assert.equal((await tree.listLocalTree('owner', { archived: true })).folders[0].folderId, original.folderId);
  assert.deepEqual(await treePath.getLocalChatTreePath('owner', afterHidden.chatId), {
    agentId: 'agent', folderId: original.folderId, taskId: original.taskId, chatId: afterHidden.chatId, archived: true,
  });
  const archivedBranches = await layers.listLocalTreeLayer('owner', { level: 'branches', agentId: 'agent', folderId: original.folderId, archived: true });
  assert.ok(archivedBranches.items.length > 1, 'all branches move with the folder');
  assert.deepEqual((await layers.listLocalTreeLayer('owner', { level: 'branches', agentId: 'agent', folderId: original.folderId })).items, []);
  const archivedChats = await layers.listLocalTreeLayer('owner', { ...scope, limit: 100, archived: true });
  assert.ok(archivedChats.items.some(c => c.chat_id === afterHidden.chatId));
  assert.ok(!archivedChats.items.some(c => c.chat_id === original.chatId), 'archiving must not reveal hidden chats');
  assert.deepEqual((await layers.listLocalTreeLayer('intruder', { ...scope, archived: true })).items, []);
  const sticky = await accept(event({ sessionId: 'new-after-hidden', sequence: 20, cwd: '/changed/after/archive', eventType: 'prompt' }));
  assert.equal(sticky.folderId, original.folderId);
  assert.equal(sticky.taskId, afterHidden.taskId);
  assert.equal(sticky.chatId, afterHidden.chatId);
  assert.equal((await accept(first)).folderId, original.folderId, 'old receipts must not create a new folder');
  const newBatch = await Promise.all(Array.from({ length: 8 }, (_, i) => accept(event({ sessionId: `after-archive-${i}` }))));
  assert.equal(new Set(newBatch.map(r => r.folderId)).size, 1);
  assert.notEqual(newBatch[0].folderId, original.folderId);
  assert.notEqual(newBatch[0].taskId, original.taskId);
  await folderArchive.archiveLocalFolder('owner', original.folderId);
  assert.equal(await folderArchive.isLocalFolderArchived('owner', newBatch[0].folderId), false, 'retrying an old archive must not affect a successor');
  const race = await Promise.all([
    folderArchive.archiveLocalFolder('owner', newBatch[0].folderId),
    accept(event({ sessionId: 'racing-new-session' })),
  ]);
  assert.ok([newBatch[0].folderId, (await accept(event({ sessionId: 'after-race' }))).folderId].includes(race[1].folderId));
  const active = (await query('SELECT * FROM weacon_local_folders WHERE owner_sso_id = ? AND agent_id = ? AND cwd_key = ? AND archived_at IS NULL',
    ['owner', 'agent', protocol.identityKey(first.cwd)]));
  assert.equal(active.length, 1, 'only one active generation may exist');
  assert.notEqual(active[0].folder_id, newBatch[0].folderId);
  const archivedPage = await layers.listLocalTreeLayer('owner', { level: 'folders', agentId: 'agent', archived: true, limit: 1 });
  assert.equal(archivedPage.items.length, 1); assert.ok(archivedPage.nextCursor);
  const archivedNext = await layers.listLocalTreeLayer('owner', { level: 'folders', agentId: 'agent', archived: true, after: archivedPage.nextCursor, limit: 1 });
  assert.notEqual(archivedPage.items[0].folderId, archivedNext.items[0].folderId);
  await assert.rejects(query(`INSERT INTO weacon_local_folders (folder_id, owner_sso_id, agent_id, display_name, cwd_absolute, cwd_key)
    VALUES ('duplicate-active', 'owner', 'agent', 'project', ?, ?)`, [first.cwd, protocol.identityKey(first.cwd)]), (e) => e.code === 'ER_DUP_ENTRY');
  const http = load('module/local-chats/http.ts', { 'next/server': { NextResponse: { json: (body, options) => ({ body, status: options?.status ?? 200 }) } },
    '../agents/registry': { getAgent: async (agentId) => { const row = (await query('SELECT * FROM weacon_agents WHERE agent_id = ?', [agentId]))[0]; return row ? { ...row, device_type: 'devbox' } : null; } },
    '../devbox/keys': { authenticateBoundAgent: async (key, agentId) => {
      const row = (await query('SELECT * FROM weacon_devbox_keys WHERE key_value = ? AND agent_id = ? AND consumed_at IS NOT NULL', [key, agentId]))[0];
      return { ok: Boolean(row), ownerSsoId: row?.owner_sso_id };
    } }, '../rds': rds, '../rds/schema': { ...archiveSchema, localChatsSchemaAvailable: async () => true,
      localAgentActivationsSchemaAvailable: async () => false }, './index': localIndex, './protocol': protocol, '../desktop/launches': desktopLaunch });
  const req = (url, body, key = 'credential') => new Request(`http://platform/${url}`, {
    headers: { authorization: `Bearer ${key}` }, ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}),
  });
  const capabilities = (await http.localChatStatus(req('status?agentId=agent'))).body;
  assert.equal(capabilities.protocolVersion, 1);
  assert.deepEqual(capabilities.supportedProviders, ['claude-code', 'codex', 'traex', 'pi']);
  const registeredOverHttp = await http.postLocalChatEvent(req('events', event({ sessionId: 'http-session' })));
  assert.equal(registeredOverHttp.status, 200);
  assert.equal(registeredOverHttp.body.ok, true);
  assert.equal((await http.localChatStatus(req('status?agentId=agent', undefined, 'foreign'))).status, 401);
  await t.test('local completion receipts survive notifier restarts and serialize retries across workers', async () => {
    const migration = fs.readFileSync(new URL('../module/rds/migrations/088_local_chat_deliveries.sql', import.meta.url), 'utf8');
    const schema = load('module/rds/schema.ts', { './index': rds });
    await assert.rejects(schema.ensureLocalChatDeliverySchema(), /088/);
    await query(migration);
    await query("INSERT INTO weacon_schema_migrations (version, name, checksum) VALUES ('088', 'local_chat_deliveries', ?)",
      [crypto.createHash('sha256').update(migration).digest('hex')]);
    const events = load('module/analytics/events.ts', { 'node:crypto': crypto, '../rds': rds,
      '../diagnostics/background-logs': { createBackgroundLogQueue: () => ({}) } });
    const links = load('module/analytics/bot-links.ts', { 'node:crypto': crypto, jsonwebtoken: jwt,
      '../auth': { sessionSecret: () => 'test-local-completion-key' }, './events': events });
    const sent = [], interactions = [], tracked = [];
    const { LarkApiError } = load('module/lark/client.ts', { './config': {} });
    let failSend = false, failRegistration = false, rejectContent = false;
    const worker = () => {
      const delivery = load('module/local-chats/completion-delivery.ts', { 'node:crypto': crypto,
        '../analytics/events': events, '../rds': rds, '../rds/schema': schema });
      const notifier = load('module/bot/chat-notifier.ts', {
        'node:crypto': crypto, '../local-chats/completion-delivery': delivery,
        '../analytics/bot-links': { ...links, recordBotPushSent: async input => tracked.push(input) },
        '../auth/users': { getUserBySsoId: async () => ({ email: 'owner@example.test' }) },
        '../lark/cards': { buildChatCompletionCard: () => ({}), withBotReplyForm: () => ({ reply: true }),
          buildChatNotificationFallbackCard: ({ replyEnabled }) => ({ reply: replyEnabled, fallback: true }) },
        '../lark/card-interactions': { createLarkPromptInteraction: async input => {
          if (failRegistration) throw new Error('registration failed');
          interactions.push(input);
        } },
        '../lark/client': { LarkApiError },
        '../lark/messages': { sendCardMessage: async (_openId, card, key) => {
          if (failSend) throw new Error('send failed');
          if (rejectContent && !card.fallback) throw new LarkApiError('test rejection', 230028, 400);
          sent.push({ card, key });
          return 'message-' + sent.length;
        } },
        '../lark/users': { resolveOpenIdByEmail: async () => 'operator' },
        '../notifications/registry': { createChatCompletionNotification: async () => {} },
        '../tasks/chat-callback-runtime': {}, '../tasks/registry': { getChatById: async () => ({
          chat_id: 'chat', task_id: 'task', provider: 'codex', owner_sso_id: 'owner', chat_kind: 'local-chat',
        }) },
        '../scheduled-tasks/registry': {}, './chat-response-images': { prepareChatResponseImages: async () => ({}) },
      });
      return load('module/local-chats/notifications.ts', { './protocol': protocol, '../bot/chat-notifier': notifier });
    };
    const notify = (id, desktop = true) => worker().notifyLocalCompletion('chat',
      event({ eventType: 'native-update', runtimeState: 'idle', completion: { id: id.repeat(64), answer: 'answer' } }), false, desktop);
    const pushId = id => links.stablePushId({ cardType: 'chat_completed',
      idempotencyKey: protocol.identityKey('local-chat-completion', 'chat', id.repeat(64)).slice(0, 40) });

    failSend = true;
    await assert.rejects(notify('a'), /send failed/);
    failSend = false;
    await notify('a');
    await query('UPDATE weacon_local_chat_deliveries SET settled_at = CURRENT_TIMESTAMP(3) - INTERVAL 2 HOUR WHERE push_id = ?', [pushId('a')]);
    await notify('a');
    assert.deepEqual(sent.map(item => item.card), [{}], 'the desktop card is read-only and is not resent');
    assert.equal(tracked.length, 1);

    rejectContent = true;
    failRegistration = true;
    await assert.rejects(notify('b', false), /registration failed/);
    failRegistration = false;
    rejectContent = false;
    await notify('b', false);
    assert.equal(sent.length, 2);
    assert.equal(interactions[0].messageId, 'message-2');
    assert.equal(interactions[0].openId, 'operator');
    assert.deepEqual(sent[1].card, { reply: true, fallback: true });
    assert.deepEqual(interactions[0].card, sent[1].card);
    assert.equal(tracked.length, 2);
    assert.ok((await query('SELECT * FROM weacon_local_chat_deliveries')).every(
      row => row.settled_at && !row.lease_token && !row.operator_open_id));

    await events.recordAnalyticsEvent({ eventId: pushId('c'), correlationId: pushId('c'), eventName: 'bot_push_sent',
      eventSource: 'server', actorSsoId: 'owner', entityType: 'chat', entityId: 'chat', result: 'success',
      properties: { task_id: 'task', card_type: 'chat_completed' } });
    await notify('c');
    assert.equal(sent.length, 2, 'an old Agent retry must not repeat a pre-upgrade push');
    assert.equal(tracked.length, 2);

    await query('DELETE FROM weacon_analytics_events WHERE event_id = ?', [pushId('c')]);
    await notify('c');
    assert.equal(sent.length, 2, 'the imported receipt survives removal of the old analytics event');

    await query(`INSERT INTO weacon_local_chat_deliveries (push_id, owner_sso_id, lease_token, lease_until)
      VALUES (?, 'owner', 'old-lease', CURRENT_TIMESTAMP(3) + INTERVAL 2 MINUTE)`, [pushId('d')]);
    await assert.rejects(notify('d'), /in progress/);
    assert.equal(sent.length, 2, 'an unfinished request must neither send again nor acknowledge success');
    await query('UPDATE weacon_local_chat_deliveries SET lease_until = CURRENT_TIMESTAMP(3) - INTERVAL 1 SECOND WHERE push_id = ?', [pushId('d')]);
    const concurrent = await Promise.allSettled([notify('d'), notify('d')]);
    assert.ok(concurrent.some(item => item.status === 'fulfilled'));
    for (const item of concurrent) if (item.status === 'rejected') assert.match(item.reason.message, /in progress/);
    await notify('d');
    assert.equal(sent.length, 3, 'only one worker can reclaim an expired lease');
  });

  await t.test('desktop PKCE uses the signed browser account and ignores untrusted identity claims', async () => {
    const previousEnvironment = process.env.WEACON_DESKTOP_URL;
    process.env.WEACON_DESKTOP_URL = 'https://desktop.test' + (process.env.NEXT_PUBLIC_BASE_PATH ?? '');
    try {
      const key = desktopConfig.sessionSecret();
      let configuredKey = null;
      const auth = load('module/auth/session.ts', { jsonwebtoken: jwt,
        './config': { SESSION_TTL_SECONDS: 604800, sessionSigningSecret: () => configuredKey } });
      const login = load('module/desktop/login.ts', { '@/module/rds': rds, '@/module/rds/schema': desktopSchema, './login-policy.mjs': loginPolicy });
      const setCookie = () => ({ set(name, value, options) { Object.assign(this, { name, value, options }); } });
      const nextResponse = {
        json: (body, options) => ({ body, status: options?.status ?? 200, cookies: setCookie() }),
        redirect: (url, options) => ({ url, status: options.status, cookies: setCookie() }),
      };

      const routes = load('app/api/auth/desktop/[operation]/route.ts', {
        'next/server': { NextResponse: nextResponse }, '@/module/desktop/login': login,
        '@/module/auth/config': { configuredSessionSecret: () => configuredKey }, '@/module/desktop/login-policy.mjs': loginPolicy,
        '@/module/local-chats/http': http,
        '@/module/auth': {
          ...auth, SESSION_COOKIE_NAME: 'weacon_session', SESSION_TTL_SECONDS: 604800,
          sessionCookiePath: () => process.env.NEXT_PUBLIC_BASE_PATH || '/',
        },
      });
      const start = { params: { operation: 'start' } };
      assert.equal((await routes.GET({}, start)).status, 404);
      configuredKey = key;
      const canonicalUrl = process.env.WEACON_DESKTOP_URL;
      for (const wrongUrl of ['http://desktop.test', 'https://desktop.test/wrong-base', `${canonicalUrl}?wrong=1`]) {
        process.env.WEACON_DESKTOP_URL = wrongUrl;
        assert.equal((await routes.GET({}, start)).status, 404);
      }
      process.env.WEACON_DESKTOP_URL = canonicalUrl;
      const flow = async () => {
        const state = loginPolicy.loginToken();
        const verifier = loginPolicy.loginToken();
        const url = new URL(process.env.WEACON_DESKTOP_URL + '/api/auth/desktop/start');
        url.search = new URLSearchParams({ state, challenge: loginPolicy.pkceChallenge(verifier) });
        const start = await routes.GET({ nextUrl: url }, { params: { operation: 'start' } });
        assert.equal(start.url.origin, 'https://desktop.test');
        assert.equal(start.url.searchParams.get('return_to'), (process.env.NEXT_PUBLIC_BASE_PATH || '') + '/api/auth/desktop/complete?state=' + state);
        return { state, verifier, cookie: start.cookies.value, account: 'account-B' };
      };
      const post = (operation, body, current, origin = 'https://desktop.test') => {
        const req = new Request('https://desktop.test/api/auth/desktop/' + operation, {
          method: 'POST', body: JSON.stringify(body), headers: { origin },
        });
        req.cookies = { get(key) {
          return key === 'weacon_session' ? { value: current.account ? auth.signSession({ ssoId: current.account, username: current.account, email: 'test@example.test' }) : 'invalid' }
            : key === 'weacon_desktop_' + current.state ? { value: current.cookie } : undefined;
        } };
        return routes.POST(req, { params: { operation } });
      };
      const [b, c] = await Promise.all([flow(), flow()]);
      c.account = 'account-C';
      const landingUrl = new URL(process.env.WEACON_DESKTOP_URL + '/api/auth/desktop/complete?state=' + b.state);
      const landing = await routes.GET({ nextUrl: landingUrl, cookies: { has: name => name === 'weacon_desktop_' + b.state } },
        { params: { operation: 'complete' } });
      const landingHtml = await landing.text();
      assert.match(landingHtml, /id="back" hidden>返回 Weacon/);
      assert.match(landingHtml, /window\.location\.assign\(callback\)/);
      assert.match(landing.headers.get('Content-Security-Policy'), /frame-ancestors 'none'/);
      assert.equal(landing.headers.get('Referrer-Policy'), 'no-referrer');
      assert.equal((await post('authorize', { state: b.state, token: 'forged' }, { ...b, cookie: c.cookie })).status, 409);
      assert.equal((await post('authorize', { state: b.state, token: 'forged' }, b, 'https://other.test')).status, 403);
      assert.equal((await post('authorize', { state: b.state, token: 'forged' }, { ...b, account: null })).status, 401);
      const codes = await Promise.all([post('authorize', { state: b.state, token: 'forged' }, b),
        post('authorize', { state: c.state, token: 'forged' }, c),
        post('authorize', { state: b.state, token: 'forged' }, b)]);
      assert.equal(codes.filter(result => result.status === 200).length, 2);
      const params = result => Object.fromEntries(new URL(result.body.callback).searchParams);
      const authB = params(codes.find(result => result.body.callback && params(result).state === b.state));
      const authC = params(codes.find(result => result.body.callback && params(result).state === c.state));
      assert.deepEqual(Object.keys(authB).sort(), ['code', 'state']);
      assert.equal((await post('exchange', { ...authB, verifier: c.verifier }, b)).status, 401);
      assert.equal((await post('exchange', { ...authB, state: c.state, verifier: b.verifier }, b)).status, 401);
      const redeemed = await Promise.all([post('exchange', { ...authB, verifier: b.verifier }, b),
        post('exchange', { ...authC, verifier: c.verifier }, c),
        post('exchange', { ...authB, verifier: b.verifier }, b)]);
      const successful = redeemed.filter(result => result.status === 200);
      assert.deepEqual(successful.map(result => auth.parseSession(result.cookies.value)?.ssoId).sort(), ['account-B', 'account-C']);
      assert.equal(redeemed.filter(result => result.status === 401).length, 1);
      assert.equal(await login.redeemDesktopCode('https://other.test', authC.state, authC.code, c.verifier), null);
      const nativeCookie = successful[0].cookies;
      assert.equal(nativeCookie.name, 'weacon_session');
      assert.deepEqual(nativeCookie.options, { httpOnly: true, secure: true, sameSite: 'lax',
        path: process.env.NEXT_PUBLIC_BASE_PATH || '/', maxAge: 604800 });
      const session = value => routes.GET({ cookies: { get: () => ({ value }) } }, { params: { operation: 'session' } });
      const nativeIdentity = auth.parseSession(nativeCookie.value, true);
      assert.deepEqual((await session(nativeCookie.value)).body.user, { id: nativeIdentity.ssoId });
      assert.equal((await session(auth.signSession(nativeIdentity))).status, 401);

      const codeExpired = await flow();
      const code = params(await post('authorize', { state: codeExpired.state, token: 'forged' }, codeExpired));
      await query('UPDATE weacon_desktop_logins SET code_expires_at = UTC_TIMESTAMP(3) WHERE state_hash = ?',
        [loginPolicy.hashLoginToken(codeExpired.state)]);
      assert.equal((await post('exchange', { ...code, verifier: codeExpired.verifier }, codeExpired)).status, 401);
      const stateExpired = await flow();
      await query('UPDATE weacon_desktop_logins SET expires_at = UTC_TIMESTAMP(3) WHERE state_hash = ?',
        [loginPolicy.hashLoginToken(stateExpired.state)]);
      assert.equal((await post('authorize', { state: stateExpired.state, token: 'forged' }, stateExpired)).status, 409);
    } finally {
      if (previousEnvironment === undefined) delete process.env.WEACON_DESKTOP_URL;
      else process.env.WEACON_DESKTOP_URL = previousEnvironment;
    }
  });
  await t.test('desktop claim is atomic, private, and belongs to the selected managed Task', async () => {
    const savedUrl = process.env.WEACON_DESKTOP_URL;
    const savedEnabled = process.env.WEACON_DESKTOP_TERMINAL_ENABLED;
    process.env.WEACON_DESKTOP_URL = 'https://desktop.test' + (process.env.NEXT_PUBLIC_BASE_PATH ?? '');
    process.env.WEACON_DESKTOP_TERMINAL_ENABLED = '1';
    try {
      const taskId = crypto.randomUUID();
      const secondTaskId = crypto.randomUUID();
      for (const id of [taskId, secondTaskId]) await query(`INSERT INTO weacon_tasks
        (task_id, owner_sso_id, agent_id, name, repos, status, worktree_status, setup_status, setup_blocking)
        VALUES (?, 'owner', 'agent', '明确选择的 Task', '[]', 'ready', 'ready', 'skipped', 0)`, [id]);
      const requestId = crypto.randomUUID();
      const args = { requestId, provider: 'codex' };
      const launch = await desktopLaunch.issueDesktopLaunch('owner', taskId, args);
      assert.deepEqual(await desktopLaunch.issueDesktopLaunch('owner', taskId, args), launch);
      await assert.rejects(desktopLaunch.issueDesktopLaunch('owner', secondTaskId, args), e => e.status === 409);
      await assert.rejects(desktopLaunch.issueDesktopLaunch('intruder', taskId, args), e => e.status === 404);
      const consume = () => desktopLaunch.desktopLaunchFromAgent(identity, { requestId, grant: launch.grant, operation: 'consume' });
      const accepted = await Promise.allSettled([consume(), consume()]);
      assert.equal(accepted.filter(result => result.status === 'fulfilled').length, 1);
      await assert.rejects(transaction(tx => workspaceGuard.assertDesktopWorkspacesIdle(tx, [taskId])),
        workspaceGuard.TaskDesktopTerminalOccupiedError);
      await transaction(tx => workspaceGuard.assertDesktopWorkspacesIdle(tx, [secondTaskId]));
      const probe = (id) => desktopLaunch.desktopLaunchFromAgent(identity, { operation: 'workspace-idle', taskId: id });
      assert.deepEqual(await probe(taskId), { workspaceIdle: false });
      await query("UPDATE weacon_tasks SET status = 'deleting', owner_sso_id = 'shared-user' WHERE task_id = ?", [secondTaskId]);
      assert.deepEqual(await probe(secondTaskId), { workspaceIdle: true });
      await assert.rejects(probe('unknown-task'), e => e.status === 404);
      assert.equal((await desktopLaunch.readDesktopLaunch('owner', taskId, requestId)).phase, 'waiting');
      const hook = event({ desktopRequestId: requestId, sessionId: 'native-desktop', firstQuery: '验证当前 Task' });
      const rows = await Promise.all([accept(hook), accept(hook)]);
      assert.equal(rows[0].chatId, rows[1].chatId);
      assert.equal(rows[0].folderId, null);
      assert.equal(rows[0].taskId, taskId);
      const mounted = (await query('SELECT * FROM weacon_local_chat_bindings WHERE chat_id = ?', [rows[0].chatId]))[0];
      assert.equal(Number(mounted.desktop_mounted), 1);
      assert.ok(mounted.folder_id, 'desktop registration preserves the legacy NOT NULL association');
      assert.equal((await query('SELECT cwd_absolute FROM weacon_local_folders WHERE folder_id = ?', [mounted.folder_id]))[0].cwd_absolute, hook.cwd);
      assert.equal((await query("SELECT IS_NULLABLE FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'weacon_local_chat_bindings' AND COLUMN_NAME = 'folder_id'"))[0].IS_NULLABLE, 'NO');
      await assert.rejects(accept(event({ desktopRequestId: requestId, sessionId: 'other-native' })), e => e.status === 409);
      assert.equal((await desktopLaunch.readDesktopLaunch('owner', taskId, requestId)).chatId, rows[0].chatId);
      const chat = (await query('SELECT * FROM weacon_task_chats WHERE chat_id = ?', [rows[0].chatId]))[0];
      assert.equal(await desktopAccess.canReadMountedNativeChat(chat, 'owner'), true);
      assert.equal(await desktopAccess.canReadMountedNativeChat(chat, 'intruder'), false);
      assert.deepEqual(await localIndex.decorateLocalChats([chat], 'intruder'), []);
      assert.deepEqual((await localIndex.decorateLocalChats([chat], 'owner')).map(row => row.chat_id), [chat.chat_id]);
      assert.ok((await query(searchQuery.sql, searchQuery.params)).some(row => row.id === chat.chat_id));
      assert.ok(!(await query(otherSearch.sql, otherSearch.params)).some(row => row.id === chat.chat_id));
      const resumeRequest = crypto.randomUUID();
      const resume = await desktopLaunch.issueDesktopLaunch('owner', taskId, { requestId: resumeRequest, provider: 'codex', chatId: chat.chat_id });
      const plan = await desktopLaunch.desktopLaunchFromAgent(identity, { requestId: resumeRequest, grant: resume.grant, operation: 'consume' });
      assert.equal(plan.existing.sessionId, hook.sessionId);
      await localIndex.hideLocalChat('owner', chat.chat_id);
      assert.equal(await desktopAccess.canReadMountedNativeChat(chat, 'owner'), false);
      assert.equal((await accept({ ...hook, eventId: crypto.randomUUID() })).hidden, true);
      assert.equal((await query('SELECT COUNT(*) AS n FROM weacon_task_chats WHERE task_id = ?', [taskId]))[0].n, 1);
      for (const request of [requestId, resumeRequest]) {
        await desktopLaunch.desktopLaunchFromAgent(identity, { requestId: request, operation: 'closed' });
      }
      await transaction(tx => workspaceGuard.assertDesktopWorkspacesIdle(tx, [taskId]));
      assert.deepEqual(await probe(taskId), { workspaceIdle: true });
      assert.equal((await desktopLaunch.readDesktopLaunch('owner', taskId, requestId)).phase, 'registered');
    } finally {
      if (savedUrl === undefined) delete process.env.WEACON_DESKTOP_URL;
      else process.env.WEACON_DESKTOP_URL = savedUrl;
      if (savedEnabled === undefined) delete process.env.WEACON_DESKTOP_TERMINAL_ENABLED;
      else process.env.WEACON_DESKTOP_TERMINAL_ENABLED = savedEnabled;
    }
  });
  await query("INSERT INTO weacon_devbox_keys (key_value, owner_sso_id, agent_id, consumed_at, expires_at) VALUES ('new-credential', 'owner', 'agent', NOW(), NOW())");
  assert.equal((await http.localChatStatus(req('status?agentId=agent'))).status, 401, 'a superseded binding key must not stay active');
  assert.equal((await http.localChatStatus(req('status?agentId=agent', undefined, 'new-credential'))).status, 200);
  await query("UPDATE weacon_agents SET owner_sso_id = 'new-owner' WHERE agent_id = 'agent'");
  await assert.rejects(accept(event({ sessionId: 'after-rebind' })), (e) => e.status === 401);
  await assert.rejects(folderArchive.archiveLocalFolder('owner', active[0].folder_id), (e) => e.status === 404);
});
