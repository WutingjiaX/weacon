import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import ts from 'typescript';
import { buildChatSearchVisibility } from '../module/search/visibility.mjs';

let DatabaseSync;
try { ({ DatabaseSync } = await import('node:sqlite')); } catch { /* Built-in SQLite requires Node 22+. */ }

function load(path, modules) {
  const input = readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
  const { outputText } = ts.transpileModule(input, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  });
  const exports = {};
  new Function('exports', 'require', outputText)(exports, (name) => {
    assert.ok(Object.hasOwn(modules, name), `Unmocked dependency ${name}`);
    return modules[name];
  });
  return exports;
}

const alice = { ssoId: 'alice', email: 'alice@example.com' };
const guest = { ssoId: 'guest', email: 'guest@example.com' };

function fixture(hasSchema = true, hasMessageSchema = true) {
  const db = new DatabaseSync(':memory:');
  db.function('JSON_CONTAINS', (array, value) => Number(JSON.parse(array).includes(JSON.parse(value))));
  db.exec(`
    CREATE TABLE weacon_task_chats (chat_id TEXT PRIMARY KEY, task_id TEXT, owner_sso_id TEXT,
      chat_kind TEXT DEFAULT 'task-chat', title TEXT, provider TEXT DEFAULT 'codex');
    CREATE TABLE weacon_tasks (task_id TEXT PRIMARY KEY, name TEXT, agent_id TEXT, workspace_kind TEXT, requirement_id INTEGER);
    CREATE TABLE weacon_agents (agent_id TEXT PRIMARY KEY, owner_sso_id TEXT, active_chats TEXT, runtime_report_at TEXT);
    CREATE TABLE weacon_users (sso_id TEXT PRIMARY KEY, name TEXT, username TEXT, email TEXT);
    CREATE TABLE weacon_requirements (id INTEGER PRIMARY KEY, deleted_at TEXT, team_id INTEGER);
    CREATE TABLE weacon_teams (id INTEGER PRIMARY KEY, archived_at TEXT, created_by TEXT);
    CREATE TABLE weacon_team_members (team_id INTEGER, user_id TEXT, role TEXT);
    CREATE TABLE weacon_devbox_team_shares (agent_id TEXT, team_id INTEGER);
    CREATE TABLE weacon_chat_collaborations (chat_id TEXT PRIMARY KEY, source_owner_sso_id TEXT, target_owner_sso_id TEXT);
    CREATE TABLE weacon_chat_creation_links (target_chat_id TEXT PRIMARY KEY, source_chat_id TEXT, creation_kind TEXT, created_at TEXT);
    CREATE TABLE weacon_chat_message_attributions (chat_id TEXT, source_chat_id TEXT, source_task_id TEXT, message_id TEXT,
      actor_sso_id TEXT, action_id TEXT, source TEXT, created_at TEXT, PRIMARY KEY(chat_id, message_id));
    CREATE INDEX idx_chat_lineage_source ON weacon_chat_message_attributions (source_chat_id, chat_id);
    CREATE TABLE weacon_chat_operation_requests (chat_id TEXT, request_id TEXT, message_id TEXT, actor_sso_id TEXT,
      operation TEXT, status TEXT, PRIMARY KEY(actor_sso_id, request_id));
    CREATE TABLE weacon_chat_message_queue (chat_id TEXT, message_id TEXT PRIMARY KEY, action_id TEXT, status TEXT, dispatched_at TEXT);
    CREATE TABLE weacon_chat_message_deliveries (chat_id TEXT, message_id TEXT, attempt_id TEXT, source_queue_id TEXT, status TEXT,
      PRIMARY KEY(chat_id, message_id));
    CREATE INDEX idx_chat_creation_source ON weacon_chat_creation_links (source_chat_id, created_at, target_chat_id);
    INSERT INTO weacon_agents VALUES ('laptop-a', 'alice', '["root"]', datetime('now', '-1 minute')),
      ('laptop-b', 'bob', '["foreign-owner","hidden"]', CURRENT_TIMESTAMP);
    INSERT INTO weacon_users VALUES ('alice', ' Alice ', 'alice-user', 'alice@example.com'), ('bob', ' ', 'bob-user', 'bob@example.com');
    INSERT INTO weacon_tasks VALUES
      ('task-a', 'Task A', 'laptop-a', 'task', NULL),
      ('task-b', 'Task B', 'laptop-b', 'task', NULL),
      ('task-team', 'Team Task', 'laptop-b', 'task', 100);
    INSERT INTO weacon_teams VALUES (7, NULL, 'bob');
    INSERT INTO weacon_team_members VALUES (7, 'alice@example.com', 'member');
    INSERT INTO weacon_requirements VALUES (100, NULL, 7);
  `);
  const chat = db.prepare('INSERT INTO weacon_task_chats (chat_id, task_id, owner_sso_id, chat_kind, title) VALUES (?, ?, ?, ?, ?)');
  const link = db.prepare('INSERT INTO weacon_chat_creation_links VALUES (?, ?, ?, ?)');
  const addChat = (id, task = 'task-a', owner = 'alice', kind = 'task-chat') => chat.run(id, task, owner, kind, `Chat ${id}`);
  const addLink = (source, target, kind = 'cli_create', created = '2026-12-08 10:00:00.000') => link.run(target, source, kind, created);
  for (const id of ['root', 'local', 'isolated', 'beyond-hidden']) addChat(id);
  addChat('foreign-owner', 'task-b');
  addChat('team', 'task-team', 'bob');
  addChat('hidden', 'task-b', 'bob');
  addChat('temporary', 'task-a', 'alice', 'temporary-chat');
  addChat('external', 'task-a', 'alice', 'local-chat');
  addLink('root', 'foreign-owner', 'cli_create', '2026-12-08 10:00:00.200');
  addLink('root', 'local', 'agent_mention', '2026-12-08 10:00:00.100');
  addLink('foreign-owner', 'team', 'subagent_dispatch', '2026-12-08 10:00:00.300');
  addLink('root', 'hidden');
  addLink('hidden', 'beyond-hidden');
  addLink('root', 'temporary');
  addLink('root', 'external');

  function send(source, target, id, status = 'accepted', operation = 'send') {
    db.prepare(`INSERT INTO weacon_chat_message_attributions
      SELECT ?, chat_id, task_id, ?, 'alice', ?, 'cli', '2026-12-09 11:00:00.000'
      FROM weacon_task_chats WHERE chat_id = ?`).run(target, id, id, source);
    if (status) db.prepare("INSERT INTO weacon_chat_operation_requests VALUES (?, ?, ?, 'alice', ?, ?)").run(target, id, id, operation, status);
  }
  const relationReads = [];
  const query = async (sql, args) => {
    if (sql.includes('weacon_chat_creation_links')) relationReads.push(sql);
    return db.prepare(sql.replaceAll('CURRENT_TIMESTAMP - INTERVAL 30 SECOND', "datetime('now', '-30 second')")).all(...args);
  };
  const queryOne = async (sql, args) => (await query(sql, args))[0] ?? null;
  const server = load('module/tasks/chat-lineage.ts', {
    'server-only': {},
    '../rds': { withWeaconTransaction: async (read) => read({ query, queryOne }) },
    '../rds/schema': {
      chatCreationLinksSchemaAvailable: async () => hasSchema,
      ensureDevboxSharingSchema: async () => {},
      ensureAgentRuntimeSnapshotSchema: async () => {},
      ensureChatLineageMessageSchema: async () => { if (!hasMessageSchema) throw new Error('missing migration'); },
    },
    '../search/visibility.mjs': { buildChatSearchVisibility },
    '../teams/http': { teamActorIds: (identity) => [identity.ssoId, identity.email] },
    './registry': {
      getChatForViewer: async (_ssoId, id) => db.prepare('SELECT * FROM weacon_task_chats WHERE chat_id = ?').get(id) ?? null,
      getTaskForViewer: async (_ssoId, id) => db.prepare('SELECT * FROM weacon_tasks WHERE task_id = ?').get(id) ?? null,
    },
  });
  return { db, server, addChat, addLink, send, relationReads };
}

test('returns the visible root and branches in creation order across Tasks', { skip: !DatabaseSync }, async () => {
  const { db, server } = fixture();
  try {
    const graph = await server.readChatLineage(alice, 'foreign-owner');
    assert.equal(graph.rootChatId, 'root');
    assert.equal(graph.currentChatId, 'foreign-owner');
    assert.deepEqual(graph.nodes.map(({ chatId, taskName }) => [chatId, taskName]), [
      ['root', 'Task A'], ['local', 'Task A'], ['foreign-owner', 'Task B'], ['team', 'Team Task'],
    ]);
    assert.deepEqual(graph.nodes.map(({ devboxOwnerName, runState }) => [devboxOwnerName, runState]), [
      ['Alice', 'stale'], ['Alice', 'idle'], ['bob-user', 'running'], ['bob-user', 'idle'],
    ]);
    assert.doesNotMatch(JSON.stringify(graph), /owner_sso_id|hidden|active_chats|runtime_report_at/);
    assert.deepEqual(graph.edges, [
      { sourceChatId: 'root', targetChatId: 'local', kind: 'agent_mention' },
      { sourceChatId: 'root', targetChatId: 'foreign-owner', kind: 'cli_create' },
      { sourceChatId: 'foreign-owner', targetChatId: 'team', kind: 'subagent_dispatch' },
    ]);
    assert.equal(graph.truncated, false);
  } finally {
    db.close();
  }
});

test('lineage follows fresh DevBox reports and keeps visible chats with missing owner profiles', { skip: !DatabaseSync }, async () => {
  const { db, server } = fixture();
  try {
    db.exec(`DELETE FROM weacon_users WHERE sso_id = 'bob';
      UPDATE weacon_agents SET runtime_report_at = NULL WHERE agent_id = 'laptop-b'`);
    const first = await server.readChatLineage(alice, 'root');
    const child = first.nodes.find((node) => node.chatId === 'foreign-owner');
    assert.equal(child.devboxOwnerName, null);
    assert.equal(child.runState, 'stale');
    db.exec(`UPDATE weacon_agents SET active_chats = '["team"]', runtime_report_at = CURRENT_TIMESTAMP WHERE agent_id = 'laptop-b'`);
    const next = await server.readChatLineage(alice, 'root');
    assert.equal(next.nodes.find((node) => node.chatId === 'foreign-owner').runState, 'idle');
    assert.equal(next.nodes.find((node) => node.chatId === 'team').runState, 'running');
  } finally {
    db.close();
  }
});

test('a shared link shows topology without disclosing other Chat capabilities or profiles', { skip: !DatabaseSync }, async () => {
  const { db, server, addLink, addChat } = fixture();
  try {
    db.exec("INSERT INTO weacon_tasks VALUES ('local-task', 'Local', 'laptop-a', 'local', NULL)");
    addChat('local-workspace', 'local-task');
    addLink('foreign-owner', 'local-workspace');
    const graph = await server.readChatLineage(guest, 'foreign-owner', 2);
    assert.equal(graph.currentChatId, 'foreign-owner');
    assert.equal(graph.nodes.length, 4);
    assert.deepEqual(graph.nodes.filter((node) => !node.restricted), [
      { chatId: 'foreign-owner', taskId: 'task-b', taskName: 'Task B', title: 'Chat foreign-owner', provider: 'codex' },
    ]);
    for (const node of graph.nodes.filter((node) => node.restricted)) {
      assert.deepEqual(Object.keys(node).sort(), ['chatId', 'restricted']);
      assert.match(node.chatId, /^restricted:\d+$/);
    }
    const ids = new Set(graph.nodes.map((node) => node.chatId));
    assert.equal(ids.size, 4);
    assert.equal(graph.edges.length, 3);
    assert.ok(graph.edges.every((edge) => ids.has(edge.sourceChatId) && ids.has(edge.targetChatId)));
    assert.ok(graph.edges.some((edge) => edge.sourceChatId === graph.rootChatId && edge.targetChatId === graph.currentChatId));
    assert.ok(graph.edges.some((edge) => edge.sourceChatId === graph.currentChatId && edge.kind === 'subagent_dispatch'));
    assert.doesNotMatch(JSON.stringify(graph), /"root"|hidden|local|temporary|external|team|task-a|Alice|bob-user|runState|devboxOwnerName/);
    assert.equal(await server.readChatLineage(guest, graph.rootChatId, 2), null);
    assert.equal(await server.readChatLineage(guest, 'local-workspace', 2), null);
  } finally {
    db.close();
  }
});

test('the owner bounds every shared path, even if a visitor can independently see the hidden parent', { skip: !DatabaseSync }, async () => {
  const { db, server } = fixture();
  try {
    const bob = { ssoId: 'bob', email: 'bob@example.com' };
    for (const identity of [alice, guest, bob]) {
      const graph = await server.readChatLineage(identity, 'beyond-hidden', 2);
      assert.deepEqual(graph.nodes.map((node) => node.chatId), ['beyond-hidden']);
      assert.deepEqual(graph.edges, []);
    }
    const graph = await server.readChatLineage(guest, 'foreign-owner', 2);
    assert.ok(graph.edges.some((edge) => edge.kind === 'subagent_dispatch'), 'the owner is a member by email');
    db.exec("DELETE FROM weacon_team_members WHERE user_id = 'alice@example.com'");
    const afterRemoval = await server.readChatLineage(guest, 'foreign-owner', 2);
    assert.equal(afterRemoval.edges.length, 2, 'losing owner membership removes the whole branch');
    db.exec("DELETE FROM weacon_users WHERE sso_id = 'alice'");
    assert.deepEqual((await server.readChatLineage(guest, 'foreign-owner', 2)).edges, []);
  } finally {
    db.close();
  }
});

test('link viewers may open independently visible nodes, and lose them on revocation', { skip: !DatabaseSync }, async () => {
  const { db, server } = fixture();
  try {
    db.exec("INSERT INTO weacon_team_members VALUES (7, 'guest@example.com', 'observer')");
    const graph = await server.readChatLineage(guest, 'foreign-owner', 2);
    assert.deepEqual(graph.nodes.filter((node) => !node.restricted).map((node) => node.chatId), ['foreign-owner', 'team']);
    assert.ok(graph.edges.some((edge) => edge.sourceChatId === 'foreign-owner' && edge.targetChatId === 'team'));
    const teamLink = await server.readChatLineage(guest, 'team', 2);
    assert.equal(teamLink.edges.length, 1, 'the new Chat owner cannot discover the upstream root');
    assert.doesNotMatch(JSON.stringify(teamLink), /foreign-owner|task-b|hidden/);
    db.exec("DELETE FROM weacon_team_members WHERE user_id = 'guest@example.com'");
    const next = await server.readChatLineage(guest, 'foreign-owner', 2);
    assert.equal(next.edges.length, graph.edges.length, 'viewer revocation hides details but keeps the owner-visible path');
    assert.doesNotMatch(JSON.stringify(next), /team|bob-user/);
  } finally {
    db.close();
  }
});

test('normal discovery still cuts off hidden paths and excludes temporary and local Chats', { skip: !DatabaseSync }, async () => {
  const { db, server } = fixture();
  try {
    const nearHidden = await server.readChatLineage(alice, 'beyond-hidden');
    assert.equal(nearHidden.rootChatId, 'beyond-hidden');
    assert.deepEqual(nearHidden.edges, []);
    assert.equal(nearHidden.truncated, false);
    const isolated = await server.readChatLineage(alice, 'isolated');
    assert.equal(isolated.rootChatId, 'isolated');
    assert.deepEqual(isolated.edges, []);
    assert.equal(await server.readChatLineage(alice, 'temporary'), null);
    assert.equal(await server.readChatLineage(alice, 'external'), null);
  } finally {
    db.close();
  }
});

test('reserves the current path when a sibling layer reaches the node limit', { skip: !DatabaseSync }, async () => {
  const { db, server, addChat, addLink } = fixture();
  try {
    for (let index = 0; index < 130; index += 1) {
      addChat(`sibling-${index}`);
      addLink('root', `sibling-${index}`, 'cli_create', '2026-12-08 09:00:00.000');
    }
    const graph = await server.readChatLineage(alice, 'team');
    assert.equal(graph.truncated, true);
    assert.equal(graph.nodes.length, 120);
    assert.equal(graph.edges.length, 119);
    assert.ok(graph.edges.some(({ sourceChatId, targetChatId }) => sourceChatId === 'root' && targetChatId === 'foreign-owner'));
    assert.ok(graph.edges.some(({ sourceChatId, targetChatId }) => sourceChatId === 'foreign-owner' && targetChatId === 'team'));
  } finally {
    db.close();
  }
});

test('only graph-aware clients receive restricted placeholders, legacy links keep their old shape', { skip: !DatabaseSync }, async () => {
  const { db, server, relationReads, send } = fixture();
  let identity = guest;
  try {
    const { GET } = load('app/api/tasks/chat/[chatId]/lineage/route.ts', {
      'next/server': { NextResponse: { json: (data, options) => Response.json(data, options) } },
      '@/module/tasks/chat-lineage': server,
      '@/module/teams/http': { currentTeamIdentity: () => identity },
    });
    const read = async (query) => (await GET(new Request('http://localhost/api/tasks/chat/foreign-owner/lineage' + query),
      { params: { chatId: 'foreign-owner' } })).json();
    for (const query of ['', '?v=1', '?v=unknown']) {
      const graph = await read(query);
      assert.deepEqual(graph.nodes, [
        { chatId: 'foreign-owner', taskId: 'task-b', taskName: 'Task B', title: 'Chat foreign-owner', provider: 'codex' },
      ]);
      assert.deepEqual(graph.edges, []);
    }
    assert.equal(relationReads.length, 0);
    const v2 = await read('?v=2');
    assert.equal(v2.nodes.filter((node) => node.restricted).length, 3);
    identity = alice;
    send('foreign-owner', 'isolated', 'one');
    assert.deepEqual(await read(''), await read('?v=2'));
    assert.equal((await read('?v=2')).edges.length, 3);
    assert.equal((await read('?v=3')).edges.length, 4);
  } finally {
    db.close();
  }
});

test('the API distinguishes unauthenticated, missing and schema-unavailable requests', { skip: !DatabaseSync }, async () => {
  const { db, server, relationReads } = fixture(false);
  let identity = null;
  try {
    const { GET } = load('app/api/tasks/chat/[chatId]/lineage/route.ts', {
      'next/server': { NextResponse: { json: (data, options) => Response.json(data, options) } },
      '@/module/tasks/chat-lineage': server,
      '@/module/teams/http': { currentTeamIdentity: () => identity },
    });
    const request = new Request('http://localhost/api/tasks/chat/root/lineage');
    assert.equal((await GET(request, { params: { chatId: 'root' } })).status, 401);
    identity = alice;
    assert.equal((await GET(request, { params: { chatId: 'missing' } })).status, 404);
    const unavailable = await GET(request, { params: { chatId: 'root' } });
    assert.equal(unavailable.status, 503);
    assert.equal(unavailable.headers.get('cache-control'), 'private, no-store');
    assert.equal((await unavailable.json()).code, 'chat_lineage_unavailable');
    assert.deepEqual(relationReads, []);
  } finally {
    db.close();
  }
});

test('v3 walks both directions across Tasks, multiple parents, cycles and overlapping creation/message edges', { skip: !DatabaseSync }, async () => {
  const { db, server, send, addChat, addLink } = fixture();
  try {
    addChat('mac', 'task-b');
    addChat('other');
    addLink('other', 'mac');
    for (const id of ['one', 'two', 'three']) send('isolated', 'mac', id);
    send('local', 'mac', 'four');
    send('mac', 'local', 'five', 'accepted', 'steer');
    send('mac', 'root', 'six');
    send('root', 'local', 'seven');
    send('other', 'isolated', 'eight');
    for (const entry of ['isolated', 'mac', 'root', 'other', 'foreign-owner']) {
      const graph = await server.readChatLineage(alice, entry, 3);
      assert.equal(graph.truncated, false);
      assert.equal(graph.nodes.length, 7);
      assert.equal(new Set(graph.nodes.map(node => node.chatId)).size, 7);
      assert.equal(graph.edges.length, 10);
      assert.deepEqual(graph.edges.filter(e => e.kind === 'message').map(e =>
        [e.sourceChatId, e.targetChatId, e.messageCount].join('/')).sort(),
      ['isolated/mac/3', 'local/mac/1', 'mac/local/1', 'mac/root/1', 'other/isolated/1', 'root/local/1']);
      assert.ok(graph.edges.some(e => e.sourceChatId === 'root' && e.targetChatId === 'local' && e.kind === 'agent_mention'));
      if (entry === 'mac') assert.equal(graph.rootChatId, 'other');
    }
    assert.deepEqual((await server.readChatLineage(alice, 'isolated', 2)).edges, []);
  } finally { db.close(); }
});

test('v3 counts only trusted delivered inputs and deduplicates a queue item converted to steering', { skip: !DatabaseSync }, async () => {
  const { db, server, send } = fixture();
  try {
    for (const status of ['pending', 'unknown', 'rejected', 'queued', null]) send('isolated', 'local', String(status), status);
    send('isolated', 'isolated', 'self');
    send('isolated', 'local', 'fake');
    send('isolated', 'local', 'stale');
    send('isolated', 'local', 'wrong-actor');
    send('isolated', 'local', 'inspect', 'accepted', 'inspect');
    db.exec(`UPDATE weacon_chat_message_attributions SET source = 'web' WHERE message_id = 'fake';
      UPDATE weacon_chat_message_attributions SET source_task_id = 'task-b' WHERE message_id = 'stale';
      UPDATE weacon_chat_operation_requests SET actor_sso_id = 'bob' WHERE message_id = 'wrong-actor';
      INSERT INTO weacon_chat_message_queue VALUES ('local', 'queued', 'queued', 'cancelled', NULL)`);
    const read = () => server.readChatLineage(alice, 'isolated', 3);
    assert.deepEqual((await read()).edges, []);
    send('isolated', 'local', 'fifo', 'queued', 'queue-add');
    send('isolated', 'local', 'steer', null);
    db.exec(`INSERT INTO weacon_chat_message_queue VALUES ('local', 'fifo', 'fifo', 'failed', CURRENT_TIMESTAMP);
      INSERT INTO weacon_chat_message_deliveries VALUES ('local','steer','steer','queued','accepted')`);
    const expected = [{ sourceChatId: 'isolated', targetChatId: 'local', kind: 'message', messageCount: 2 }];
    assert.deepEqual((await read()).edges.filter(e => e.kind === 'message'), expected);
    db.exec("UPDATE weacon_chat_operation_requests SET status = 'accepted' WHERE message_id IN ('queued','fifo')");
    assert.deepEqual((await read()).edges.filter(e => e.kind === 'message'), expected);
  } finally { db.close(); }
});

test('v3 bounds paths by owner visibility and hides restricted identifiers and message counts', { skip: !DatabaseSync }, async () => {
  const { db, server, send } = fixture();
  try {
    send('isolated', 'hidden', 'h');
    send('hidden', 'beyond-hidden', 'b');
    send('temporary', 'isolated', 't');
    send('isolated', 'external', 'e');
    send('team', 'isolated', 'm');
    const graph = await server.readChatLineage(guest, 'isolated', 3);
    assert.equal(graph.nodes.length, 5);
    assert.equal(graph.nodes.filter(n => n.restricted).length, 4);
    assert.equal(graph.edges.length, 4);
    assert.doesNotMatch(JSON.stringify(graph), /messageCount|team|hidden|local|foreign-owner|temporary|external|task-b|bob|alice/i);
    assert.ok(graph.edges.some(e => e.kind === 'message' && e.targetChatId === 'isolated' && e.sourceChatId.startsWith('restricted:')));
    db.exec("DELETE FROM weacon_team_members");
    assert.deepEqual((await server.readChatLineage(guest, 'isolated', 3)).edges, []);
  } finally { db.close(); }
});

test('v3 bounds dense, deep and wide graphs, reserving the current creation path', { skip: !DatabaseSync }, async () => {
  const { db, server, send, addChat, relationReads } = fixture();
  try {
    let previous = 'isolated';
    for (let i = 0; i < 40; i++) {
      addChat('depth' + i);
      send(previous, 'depth' + i, 'deep' + i);
      previous = 'depth' + i;
    }
    const deep = await server.readChatLineage(alice, 'isolated', 3);
    assert.equal(deep.truncated, true);
    assert.equal(deep.nodes.length, 33);
    for (let i = 0; i < 130; i++) {
      addChat('wide' + i);
      send('wide' + i, 'foreign-owner', 'w' + i);
    }
    const wide = await server.readChatLineage(alice, 'foreign-owner', 3);
    assert.equal(wide.truncated, true);
    assert.equal(wide.nodes.length, 120);
    assert.ok(wide.edges.some(e => e.sourceChatId === 'root' && e.targetChatId === 'foreign-owner'));
    for (let i = 0; i < 20; i++) for (let j = 0; j < 20; j++) send('wide' + i, 'wide' + j, 'dense-' + i + '-' + j);
    relationReads.length = 0;
    const dense = await server.readChatLineage(alice, 'foreign-owner', 3);
    const ids = new Set(dense.nodes.map(n => n.chatId));
    assert.equal(dense.truncated, true);
    assert.equal(dense.edges.length, 240);
    assert.ok(dense.edges.every(e => ids.has(e.sourceChatId) && ids.has(e.targetChatId)));
    assert.ok(relationReads.length < 8);
  } finally { db.close(); }
});

test('only v3 requires message schema and its source index', { skip: !DatabaseSync }, async () => {
  const { db, server, relationReads } = fixture(true, false);
  try {
    await assert.rejects(server.readChatLineage(alice, 'root', 3), server.ChatLineageUnavailableError);
    assert.equal(relationReads.length, 0);
    assert.equal((await server.readChatLineage(alice, 'root', 2)).edges.length, 3);
  } finally { db.close(); }
});
