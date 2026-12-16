import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import ts from 'typescript';
import { buildLocalChatDiscovery } from '../module/local-chats/discovery-policy.mjs';

let DatabaseSync;
try { ({ DatabaseSync } = await import('node:sqlite')); } catch { /* Node 18 compatibility. */ }

function load(file, modules = {}) {
  const source = fs.readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
  const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  const exports = {};
  new Function('exports', 'require', compiled)(exports, (name) => {
    assert.ok(Object.hasOwn(modules, name), `unexpected dependency ${name}`);
    return modules[name];
  });
  return exports;
}
const order = load('app/lib/taskTreeOrder.ts');
const model = load('app/lib/composerChatTree.ts', { './taskTreeOrder': order, './basePath': { withBase: (path) => `/weacon${path}` } });
const context = { task: { task_id: 'current', agent_id: 'b', name: 'Current', workspace_kind: 'task', archived_at: '2026-11-01' } };
const chat = (id, overrides = {}) => ({ chat_id: id, title: id, provider: 'codex', session_id: `session-${id}`, created_at: '2026-01-01', ...overrides });

test('current path is promoted without mutating device/task pins or source order', () => {
  const agents = [{ agent_id: 'a', name: '0 First', access_role: 'owner' }, { agent_id: 'b', name: '1 Current', access_role: 'shared' }];
  assert.deepEqual(model.agentNodes(agents, context).map((node) => node.agentId), ['b', 'a']);
  assert.equal(agents[0].agent_id, 'a');
  assert.deepEqual(model.currentTreePath(context), ['agent:b', 'task:current']);
  assert.deepEqual(model.currentTreePath({ ...context, localTreePath: { agentId: 'b', folderId: 'f', taskId: 't' } }), ['agent:b', 'local:b', 'folder:f', 'branch:t']);
});

test('chat ordering preserves parents, pins and recency; self/temporary references are omitted', () => {
  const result = model.chatNodes([
    chat('self'), chat('temp', { chat_kind: 'temporary-chat' }), chat('child', { parent_chat_id: 'parent', created_at: '2026-10-01' }),
    chat('parent'), chat('unsent', { session_id: null, pinned_at: '2026-01-02' }), chat('recent', { last_user_message_at: '2026-08-01' }),
  ], { key: 'task:current', agentId: 'b' }, 'self');
  assert.deepEqual(result.map((node) => node.mention.chatId), ['unsent', 'recent', 'parent', 'child']);
  assert.equal(result[0].mention.enabled, false);
  assert.equal(result[3].child, true);
  assert.equal(new Set(result.map((node) => node.key)).size, result.length);
  assert.deepEqual(order.orderChatsWithSubagents([chat('cycle-a', { parent_chat_id: 'cycle-b' }), chat('cycle-b', { parent_chat_id: 'cycle-a' })]).map((item) => item.chat_id), ['cycle-a', 'cycle-b']);
});

test('expanding a device loads only task metadata and exposes current archived task at the top', async (t) => {
  const paths = [];
  t.mock.method(globalThis, 'fetch', async (path) => {
    paths.push(path);
    return { ok: true, json: async () => ({ ok: true, tasks: [{ task_id: 'pinned', agent_id: 'b', name: 'Pinned', created_at: '2026-01-01', pinned_at: '2026-11-01' }] }) };
  });
  const signal = new AbortController().signal;
  const nodes = await model.loadChatTreeChildren({ kind: 'agent', key: 'agent:b', agentId: 'b', owner: true }, context, 'self', signal);
  assert.deepEqual(nodes.map((node) => node.key), ['task:current', 'task:pinned', 'local:b', 'archive:b']);
  assert.deepEqual(paths, ['/weacon/api/tasks?agentId=b']);
  assert.equal(nodes[0].badge, '当前 Task');
});

test('local layers read complete pagination, keep the same scope, and reject repeated cursors', async (t) => {
  const paths = [];
  t.mock.method(globalThis, 'fetch', async (path) => {
    paths.push(path);
    return { ok: true, json: async () => ({ ok: true, items: [{ folderId: paths.length === 1 ? 'first' : 'second', name: 'Folder' }], nextCursor: paths.length === 1 ? '100' : null }) };
  });
  const node = { kind: 'local', key: 'local:b', agentId: 'b' };
  const items = await model.loadChatTreeChildren(node, context, 'self', new AbortController().signal);
  assert.equal(items.length, 2);
  assert.ok(paths.every((path) => path.includes('agentId=b&level=folders&limit=100')));
  assert.ok(paths[1].endsWith('after=100'));
  t.mock.method(globalThis, 'fetch', async () => ({ ok: true, json: async () => ({ ok: true, items: [], nextCursor: '100' }) }));
  await assert.rejects(model.loadChatTreeChildren(node, context, 'self', new AbortController().signal), /分页状态异常/);
});

function searchHarness({ agents = [{ agent_id: 'allowed' }], ready = true, rows = [], queryRows } = {}) {
  const calls = [];
  const service = load('module/tasks/chat-tree-search.ts', {
    'server-only': {}, '../agents/access': { listAccessibleAgents: async () => agents },
    '../rds': { queryWeaconRows: async (sql, values) => { calls.push({ sql, values }); return queryRows ? queryRows(sql, values) : rows; } },
    '../rds/schema': { localChatsSchemaAvailable: async () => ready },
    '../local-chats/discovery-policy.mjs': { buildLocalChatDiscovery }, './providers': { providerLabel: (provider) => provider },
  });
  return { ...service, calls };
}

test('search uses server-resolved device ACLs, personal local discovery and parameterized literal patterns', async () => {
  const h = searchHarness();
  await h.searchChatTree({ ssoId: 'viewer' }, 'self', 'a%_\\b', '25');
  assert.equal(h.calls.length, 1);
  const { sql, values } = h.calls[0];
  assert.match(sql, /task.agent_id IN \(\?\)/);
  assert.match(sql, /local_discovery.hidden_at IS NULL/);
  assert.match(sql, /local_branch.hidden_at IS NULL/);
  assert.match(sql, /chat.chat_kind <> 'temporary-chat' AND chat.chat_id <> \?/);
  assert.match(sql, /ORDER BY chat.id ASC LIMIT 51/);
  assert.deepEqual(values.slice(0, 6), ['allowed', 'viewer', 'allowed', 'self', 'viewer', '25']);
  assert.equal(values[6], '%a%\\%%\\_%\\\\%b%');
  assert.ok(!sql.includes('a%_\\b'));
  const empty = searchHarness({ agents: [] });
  assert.deepEqual(await empty.searchChatTree({ ssoId: 'viewer' }, 'self', 'query'), { items: [], nextCursor: null });
  assert.equal(empty.calls.length, 0);
});

test('search pagination is bounded and exposes no session identifiers, credentials or locators', async () => {
  const rows = Array.from({ length: 51 }, (_, id) => ({ id: id + 1, ...chat(`chat-${id}`), task_id: 'task', agent_id: 'allowed', task_name: 'Task', agent_name: 'DevBox' }));
  const h = searchHarness({ rows, ready: false });
  const result = await h.searchChatTree({ ssoId: 'viewer' }, 'self', 'q');
  assert.equal(result.items.length, 50);
  assert.equal(result.nextCursor, '50');
  assert.equal(result.items[0].detail, 'DevBox / Task · codex');
  assert.equal(result.items[0].enabled, true);
  assert.equal(result.items[0].kind, 'chat');
  assert.equal('session_id' in result.items[0], false);
  assert.match(h.calls[0].sql, /task.workspace_kind <> 'local'/);
  await assert.rejects(h.searchChatTree({ ssoId: 'viewer' }, 'self', 'q', '1 OR 1=1'), /无效分页/);
});

test('opt-in mentions search validates source access and cursor before delegating; it never queries files or skills', async () => {
  const calls = [];
  let signedIn = true, allowed = true;
  const fail = () => { throw new Error('unexpected legacy lookup'); };
  const route = load('app/api/tasks/chat/[chatId]/mentions/route.ts', {
    'next/server': { NextResponse: { json: (body, init) => ({ body, status: init?.status ?? 200 }) } },
    'next/headers': { cookies: () => ({ get: () => signedIn ? { value: 'session' } : undefined }) },
    '@/app/lib/skillSearch.mjs': { rankSkills: fail },
    '@/module/auth': { SESSION_COOKIE_NAME: 'session', parseSession: () => ({ ssoId: 'viewer' }) },
    '@/module/agents/files': { queryAgentFiles: fail },
    '@/module/tasks/shared-chat-file-candidates': { querySharedChatFiles: fail, sharedWorktreePath: fail },
    '@/module/agents/access': { DevboxAccessError: class extends Error {} },
    '@/module/tasks/app-server': { chatSettings: fail, queryAppServerOptions: fail },
    '@/module/tasks/claude': { getInteractiveChatContext: async () => {
      if (!allowed) throw new Error('chat not found');
      return { chat: {}, task: {} };
    } },
    '@/module/tasks/registry': { listMentionableChats: fail },
    '@/module/tasks/user-session-reference-sources': { listUserSessionReferenceCandidates: fail },
    '@/module/teams/http': {},
    '@/module/tasks/chat-tree-search': { searchChatTree: async (...args) => { calls.push(args); return { items: [{ id: 'chat:target' }], nextCursor: null }; } },
  });
  const get = (query = '') => route.GET({ url: `https://test/mentions?scope=tasks-tree&q=hello${query}` }, { params: { chatId: 'source' } });
  const result = await get('&after=10&taskId=forged');
  assert.equal(result.status, 200);
  assert.deepEqual(calls, [[{ ssoId: 'viewer' }, 'source', 'hello', '10']]);
  assert.equal((await get('&after=bad')).status, 400);
  allowed = false;
  assert.equal((await get()).body.error, 'chat not found');
  signedIn = false;
  assert.equal((await get()).status, 401);
  assert.equal(calls.length, 1);
});

function collaborationFixture() {
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE weacon_agents (agent_id TEXT, name TEXT, hostname TEXT);
    CREATE TABLE weacon_tasks (task_id TEXT, agent_id TEXT, name TEXT, workspace_kind TEXT);
    CREATE TABLE weacon_task_chats (id INTEGER PRIMARY KEY, chat_id TEXT, task_id TEXT, title TEXT,
      provider TEXT, session_id TEXT, chat_kind TEXT);
    CREATE TABLE weacon_chat_collaborations (chat_id TEXT, source_task_id TEXT, source_owner_sso_id TEXT);
    INSERT INTO weacon_agents VALUES ('allowed', 'Mine', 'mine'), ('shared', 'Shared', 'shared'), ('private', 'Colleague', 'private');
    INSERT INTO weacon_tasks VALUES ('source', 'allowed', 'Source', 'task'), ('shared-source', 'shared', 'Shared source', 'task'),
      ('hidden-source', 'private', 'Private source', 'task'), ('local-source', 'allowed', 'Local', 'local'),
      ('remote', 'private', 'Remote', 'task');`);
  const agents = [{ agent_id: 'allowed' }, { agent_id: 'shared' }];
  const service = searchHarness({ agents, ready: false, queryRows: (sql, values) => db.prepare(sql).all(...values) });
  const add = (id, name, task = 'remote', title = 'match', kind = 'task-chat') => {
    db.prepare('INSERT INTO weacon_task_chats VALUES (?, ?, ?, ?, ?, ?, ?)').run(id, name, task, title, 'codex', 'session', kind);
  };
  const grant = (chat, source = 'source', actor = 'viewer') => {
    db.prepare('INSERT INTO weacon_chat_collaborations VALUES (?, ?, ?)').run(chat, source, actor);
  };
  return { db, agents, add, grant, search: (q = 'match', after) => service.searchChatTree({ ssoId: 'viewer' }, 'self', q, after) };
}

test('real search SQL includes browsable source collaborations without granting their DevBox or sibling chats',
  { skip: !DatabaseSync && 'built-in SQLite requires Node 22+' }, async () => {
    const f = collaborationFixture();
    try {
      f.add(1, 'self', 'source');
      f.add(2, 'native', 'source');
      f.add(3, 'shared-native', 'shared-source');
      f.add(4, 'inquiry'); f.grant('inquiry'); f.grant('inquiry', 'shared-source');
      f.add(5, 'shared-inquiry'); f.grant('shared-inquiry', 'shared-source');
      f.add(6, 'private-sibling');
      f.add(7, 'other-initiator'); f.grant('other-initiator', 'source', 'other-user');
      f.add(8, 'inaccessible-source'); f.grant('inaccessible-source', 'hidden-source');
      f.add(9, 'deleted-source'); f.grant('deleted-source', 'missing-task');
      f.add(10, 'local-source-only'); f.grant('local-source-only', 'local-source');
      f.add(11, 'temporary', 'remote', 'match', 'temporary-chat'); f.grant('temporary');
      const ids = async () => (await f.search()).items.map((item) => item.chatId);
      assert.deepEqual(await ids(), ['native', 'shared-native', 'inquiry', 'shared-inquiry']);
      f.db.exec("DELETE FROM weacon_chat_collaborations WHERE chat_id = 'inquiry'");
      assert.deepEqual(await ids(), ['native', 'shared-native', 'shared-inquiry']);
      f.agents.pop(); // Shared source Task disappears from the caller's browsable devices.
      assert.deepEqual(await ids(), ['native']);
      f.agents.pop();
      assert.deepEqual(await ids(), []);
    } finally { f.db.close(); }
  });

test('real cross-device collaboration search paginates without duplicates or losing matches',
  { skip: !DatabaseSync && 'built-in SQLite requires Node 22+' }, async () => {
    const f = collaborationFixture();
    try {
      for (let id = 1; id <= 55; id += 1) { f.add(id, `remote-${id}`, 'remote', 'page'); f.grant(`remote-${id}`); }
      const first = await f.search('page');
      assert.equal(first.items.length, 50);
      assert.equal(first.nextCursor, '50');
      const last = await f.search('page', first.nextCursor);
      assert.equal(last.items.length, 5);
      assert.equal(last.nextCursor, null);
      assert.equal(new Set([...first.items, ...last.items].map((item) => item.chatId)).size, 55);
    } finally { f.db.close(); }
  });
