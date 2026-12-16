import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import ts from 'typescript';
import { buildLocalChatDiscovery } from '../module/local-chats/discovery-policy.mjs';

function load(file, modules = {}) {
  const exports = {};
  const source = readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
  const code = ts.transpileModule(source, { compilerOptions: {
    module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX,
  } }).outputText;
  new Function('exports', 'require', code)(exports, (name) => {
    assert.ok(Object.hasOwn(modules, name), `unexpected import ${name}`);
    return modules[name];
  });
  return exports;
}

const { NotificationStore, completionLocations } = load('app/lib/notificationStore.ts', {
  './basePath': { withBase: (url) => `/prefix${url}` },
  './devboxChatGroups': load('app/lib/devboxChatGroups.ts'),
});
const deferred = () => { let resolve; const promise = new Promise((done) => { resolve = done; }); return { promise, resolve }; };
const response = (body, status = 200) => ({ ok: status === 200, json: async () => body });
const summary = (chatId, taskId, throughId, agentId = 'devbox') => ({ chatId, taskId, agentId, throughId });
const snapshot = (chatCompletions, items = [], unread = chatCompletions.length) => ({
  ok: true, items, unread, chatCompletions,
  throughId: Math.max(0, ...items.map((item) => item.id), ...chatCompletions.map((chat) => chat.throughId)),
});

test('native browser fetch is invoked without binding the store as its receiver', async () => {
  let calls = 0;
  const store = new NotificationStore(async function () {
    assert.equal(this, undefined);
    calls++;
    return response(snapshot([]));
  });
  await store.refresh();
  assert.equal(store.getSnapshot().loaded, true);
  await store.markRead([1]);
  assert.equal(calls, 2);
});

test('parent dots include chats outside the bell window and clear only when the last child is read', async () => {
  const first = { ...summary('old-chat', 'task', 1), requirementId: 7 };
  const second = { ...summary('other-chat', 'task', 2), requirementId: 7 };
  const recent = Array.from({ length: 30 }, (_, index) => ({ id: index + 3, read_at: 'read' }));
  let data = snapshot([first, second], recent);
  const store = new NotificationStore(async (url, options) => {
    assert.ok(url.startsWith('/prefix/api/notifications'));
    if (options.method === 'POST') {
      const { chatId } = JSON.parse(options.body);
      data = snapshot(data.chatCompletions.filter((row) => row.chatId !== chatId), recent);
    }
    return response(data);
  });
  await store.refresh();
  let locations = completionLocations(store.getSnapshot().chatCompletions);
  assert.ok(locations.chatIds.has('old-chat'));
  assert.ok(locations.taskIds.has('task'));
  assert.ok(locations.agentIds.has('devbox'));
  assert.ok(locations.requirementIds.has(7));
  await store.markChatRead('old-chat', 1);
  locations = completionLocations(store.getSnapshot().chatCompletions);
  assert.ok(!locations.chatIds.has('old-chat'));
  assert.ok(locations.taskIds.has('task'));
  assert.ok(locations.requirementIds.has(7), 'reading one child keeps the requirement dot');
  await store.markChatRead('other-chat', 2);
  locations = completionLocations(store.getSnapshot().chatCompletions);
  assert.equal(locations.taskIds.size, 0);
  assert.equal(locations.agentIds.size, 0);
  assert.equal(locations.requirementIds.size, 0);
});

test('a poll started before acknowledgement cannot restore stale dots or the unread count', async () => {
  const stale = deferred();
  const store = new NotificationStore(async (_url, options) => options.method === 'POST'
    ? response(snapshot([])) : stale.promise);
  const refresh = store.refresh();
  await store.markRead([3]);
  stale.resolve(response(snapshot([summary('chat', 'task', 3)])));
  await refresh;
  assert.equal(store.getSnapshot().unread, 0);
  assert.deepEqual(store.getSnapshot().chatCompletions, []);
});

test('slow successful polls are shared instead of invalidated by each polling tick', async () => {
  const first = deferred(); let calls = 0;
  const store = new NotificationStore(() => { calls++; return first.promise; });
  const initial = store.refresh();
  // Multiple interval, focus and broadcast triggers arrive while the GET is still pending.
  for (let tick = 0; tick < 4; tick++) assert.equal(store.refresh(), initial);
  assert.equal(calls, 1);
  first.resolve(response(snapshot([summary('new', 'task', 20)])));
  await initial;
  assert.equal(store.getSnapshot().loaded, true);
  assert.equal(store.getSnapshot().chatCompletions[0].chatId, 'new');
  await store.refresh();
  assert.equal(calls, 2);
});

test('a write detaches a stale GET and its cleanup cannot clear the newer pending GET', async () => {
  const first = deferred(); const second = deferred(); let reads = 0;
  const store = new NotificationStore((_url, options) => options.method === 'POST'
    ? Promise.resolve(response(snapshot([]))) : ++reads === 1 ? first.promise : second.promise);
  const stale = store.refresh();
  await store.markRead([1]);
  const fresh = store.refresh();
  assert.equal(reads, 2);
  assert.notEqual(stale, fresh);
  first.resolve(response(snapshot([summary('old', 'task', 1)])));
  await stale;
  assert.equal(store.getSnapshot().unread, 0);
  assert.equal(store.refresh(), fresh);
  assert.equal(reads, 2);
  second.resolve(response(snapshot([summary('new', 'task', 20)])));
  await fresh;
  assert.equal(store.getSnapshot().chatCompletions[0].chatId, 'new');
});

test('a failed GET releases the shared request so the next poll can retry', async () => {
  let calls = 0;
  const store = new NotificationStore(async () => {
    if (++calls === 1) throw new Error('offline');
    return response(snapshot([summary('recovered', 'task', 2)]));
  });
  await store.refresh();
  assert.equal(store.getSnapshot().loaded, false);
  await store.refresh();
  assert.equal(store.getSnapshot().chatCompletions[0].chatId, 'recovered');
});

test('a later turn remains unread and concurrent acknowledgements for the same cutoff are deduplicated', async () => {
  const pending = deferred(); const writes = [];
  const store = new NotificationStore(async (_url, options) => {
    if (options.method !== 'POST') return response(snapshot([summary('chat', 'task', 10)]));
    writes.push(JSON.parse(options.body));
    return pending.promise;
  });
  await store.refresh();
  const first = store.markChatRead('chat', 10);
  const duplicate = store.markChatRead('chat', 10);
  await Promise.resolve();
  assert.equal(first, duplicate);
  assert.deepEqual(writes, [{ chatId: 'chat', throughId: 10 }]);
  pending.resolve(response(snapshot([summary('chat', 'task', 11)])));
  await first;
  assert.equal(store.getSnapshot().chatCompletions[0].throughId, 11);
});

test('failed writes preserve dots and do not prevent a successful retry or later writes', async () => {
  let fail = true; let broadcasts = 0;
  const store = new NotificationStore(async (_url, options) => {
    if (options.method !== 'POST') return response(snapshot([summary('chat', 'task', 4)]));
    if (fail) return response({ ok: false, error: 'offline' }, 500);
    return response(snapshot([]));
  }, () => { broadcasts++; });
  await store.refresh();
  await assert.rejects(store.markChatRead('chat', 4), /offline/);
  assert.equal(store.getSnapshot().chatCompletions.length, 1);
  assert.equal(broadcasts, 0);
  fail = false;
  await store.markChatRead('chat', 4);
  assert.equal(store.getSnapshot().unread, 0);
  assert.equal(broadcasts, 1);
});

test('read mutations are serialized and all-read acknowledges only the observed watermark', async () => {
  const first = deferred(); const bodies = []; let calls = 0;
  const store = new NotificationStore(async (_url, options) => {
    if (options.method !== 'POST') return response(snapshot([summary('chat', 'task', 50)], [{ id: 60 }]));
    bodies.push(JSON.parse(options.body));
    return ++calls === 1 ? first.promise : response(snapshot([]));
  });
  await store.refresh();
  const single = store.markRead([60]); const all = store.markAllRead();
  await Promise.resolve();
  assert.equal(bodies.length, 1);
  await store.refresh();
  first.resolve(response(snapshot([summary('chat', 'task', 50)])));
  await Promise.all([single, all]);
  assert.deepEqual(bodies, [{ ids: [60] }, { all: true, throughId: 60 }]);
});

test('all-read uses the server watermark even when its newest ID is outside the bell window', async () => {
  let acknowledged;
  const store = new NotificationStore(async (_url, options) => {
    if (options.method !== 'POST') return response({ ...snapshot([], [{ id: 60 }], 1), throughId: 99 });
    acknowledged = JSON.parse(options.body);
    return response(snapshot([]));
  });
  await store.refresh();
  await store.markAllRead();
  assert.deepEqual(acknowledged, { all: true, throughId: 99 });
});

function readRoute(identity = { ssoId: 'viewer' }) {
  const calls = [];
  const registry = Object.fromEntries(['markRead', 'markAllRead', 'markChatCompletionsRead'].map((name) => [name,
    async (...args) => { calls.push([name, ...args]); }]));
  registry.getNotificationSnapshot = async (owner) => { assert.equal(owner, identity.ssoId); return snapshot([]); };
  const api = load('app/api/notifications/read/route.ts', {
    'next/server': { NextResponse: { json: (body, init = {}) => ({ body, status: init.status ?? 200 }) } },
    'next/headers': { cookies: () => ({ get: () => ({ value: 'session' }) }) },
    '@/module/auth': { SESSION_COOKIE_NAME: 'session', parseSession: () => identity },
    '@/module/notifications/registry': registry,
  });
  return { post: (body) => api.POST({ json: async () => body }), calls };
}

test('read API scopes chat acknowledgements to the session owner and keeps legacy ids/all requests', async () => {
  const route = readRoute();
  for (const body of [{ chatId: 'chat', throughId: 12, ownerSsoId: 'victim' }, { ids: [9] }, { all: true }, { all: true, throughId: 20 }]) {
    const result = await route.post(body);
    assert.equal(result.status, 200);
    assert.deepEqual(result.body.chatCompletions, []);
  }
  assert.deepEqual(route.calls, [
    ['markChatCompletionsRead', 'viewer', 'chat', 12], ['markRead', 'viewer', [9]],
    ['markAllRead', 'viewer', undefined], ['markAllRead', 'viewer', 20],
  ]);
  assert.equal((await readRoute(null).post({ all: true })).status, 401);
});

test('read API rejects invalid or missing chat watermarks without writing', async () => {
  const route = readRoute();
  for (const body of [null, [], 'bad', { chatId: 'chat' }, { chatId: '' , throughId: 1 },
    { chatId: 'chat', throughId: -1 }, { chatId: 'chat', throughId: 1.5 },
    { chatId: 'chat', throughId: '2' }, { all: true, throughId: 0 }]) {
    assert.equal((await route.post(body)).status, 400);
  }
  assert.equal(route.calls.length, 0);
});

test('registry queries all unread completions with owner isolation and bounds the acknowledgement', async () => {
  const queries = []; const writes = [];
  const registry = load('module/notifications/registry.ts', {
    'server-only': {}, 'node:crypto': {}, '../tasks/providers': {},
    '../local-chats/discovery-policy.mjs': { buildLocalChatDiscovery },
    '../rds/schema': { ensureReliabilitySchema: async () => {}, localChatsSchemaAvailable: async () => false },
    '../rds': {
      queryWeaconRows: async (sql, args) => { queries.push({ sql, args }); return [{ ...summary('chat', 'task', '12'), requirementId: '7' }]; },
      queryOneWeaconRow: async (sql, args) => { queries.push({ sql, args }); return { n: '31', throughId: '100' }; },
      executeWeacon: async (sql, args) => { writes.push({ sql, args }); },
    },
  });
  assert.deepEqual(await registry.listUnreadChatCompletions('viewer'), [{ ...summary('chat', 'task', 12), requirementId: 7, taskPinned: false }]);
  assert.match(queries[0].sql, /task\.requirement_id AS requirementId/);
  assert.match(queries[0].sql, /n\.owner_sso_id = \? AND n\.read_at IS NULL AND n\.stage = 'chat-done'/);
  assert.doesNotMatch(queries[0].sql, /LIMIT/i);
  assert.match(queries[0].sql, /JOIN weacon_task_chats/);
  assert.deepEqual(queries[0].args, ['viewer']);
  await registry.markChatCompletionsRead('viewer', 'chat', 12);
  assert.match(writes[0].sql, /owner_sso_id = \? AND chat_id = \? AND stage = 'chat-done'/);
  assert.match(writes[0].sql, /read_at IS NULL AND id <= \?/);
  assert.deepEqual(writes[0].args, ['viewer', 'chat', 12]);
  const current = await registry.getNotificationSnapshot('viewer');
  assert.equal(current.unread, 31);
  assert.equal(current.throughId, 100);
  const countQuery = queries.find(({ sql }) => sql.includes('COUNT(*)'));
  assert.match(countQuery.sql, /MAX\(id\) AS throughId/);
  assert.match(countQuery.sql, /owner_sso_id = \? AND read_at IS NULL/);
  assert.deepEqual(countQuery.args, ['viewer']);
});

test('unread tree uses current labels, unique chats, sidebar order and visible local sessions only', async t => {
  const sqlite = await import('node:sqlite').catch(() => null);
  if (!sqlite) return t.skip('built-in SQLite requires Node 22+');
  const db = new sqlite.DatabaseSync(':memory:');
  t.after(() => db.close());
  db.function('SHA2', (text, bits) => text);
  db.exec(`
    CREATE TABLE weacon_notifications (id INTEGER PRIMARY KEY, owner_sso_id TEXT, agent_id TEXT, task_id TEXT, chat_id TEXT, read_at TEXT, stage TEXT DEFAULT 'chat-done');
    CREATE TABLE weacon_agents (agent_id TEXT, owner_sso_id TEXT);
    CREATE TABLE weacon_tasks (id INTEGER PRIMARY KEY, task_id TEXT, agent_id TEXT, name TEXT, pinned_at TEXT, created_at TEXT, workspace_kind TEXT, requirement_id INTEGER, owner_sso_id TEXT);
    CREATE TABLE weacon_task_chats (id INTEGER PRIMARY KEY, chat_id TEXT, task_id TEXT, owner_sso_id TEXT, title TEXT, provider TEXT, chat_kind TEXT, pinned_at TEXT, created_at TEXT, last_user_message_at TEXT, session_id TEXT);
    CREATE TABLE weacon_local_chat_bindings (chat_id TEXT, task_id TEXT, agent_id TEXT, owner_sso_id TEXT, hidden_at TEXT, provider TEXT, native_session_id TEXT, binding_generation TEXT);
    CREATE TABLE weacon_local_task_bindings (task_id TEXT, folder_id TEXT, hidden_at TEXT);
    CREATE TABLE weacon_devbox_keys (id INTEGER, agent_id TEXT, owner_sso_id TEXT, consumed_at TEXT, key_value TEXT);
    INSERT INTO weacon_agents VALUES ('box','viewer'),('shared','other');
    INSERT INTO weacon_tasks VALUES (1,'t','shared','置顶','2026','2025','task',7,'other'),(2,'local','box','本地',NULL,'2026','local',NULL,'viewer');
    INSERT INTO weacon_task_chats (chat_id,task_id,owner_sso_id,title,provider,chat_kind,pinned_at,session_id) VALUES
      ('a','t','viewer','新标题','codex','agent-chat',NULL,NULL),('b','t','viewer','置顶对话','pi','task-chat','2026',NULL),
      ('c','t','viewer','已读','codex','task-chat',NULL,NULL),('d','t','viewer','临时','codex','temporary-chat',NULL,NULL),
      ('e','local','viewer','本地对话','codex','local-chat',NULL,'native'),('f','local','viewer','隐藏','codex','local-chat',NULL,'hidden');
    INSERT INTO weacon_local_task_bindings VALUES ('local','folder',NULL);
    INSERT INTO weacon_local_chat_bindings VALUES ('e','local','box','viewer',NULL,'codex','native',NULL),('f','local','box','viewer','2026','codex','hidden',NULL);
    INSERT INTO weacon_notifications VALUES
      (1,'viewer','shared','t','a',NULL,'chat-done'),(2,'viewer','shared','t','b',NULL,'chat-done'),
      (3,'viewer','shared','t','a',NULL,'chat-done'),(4,'viewer','shared','t','c','2026','chat-done'),
      (5,'viewer','shared','t','d',NULL,'chat-done'),(6,'viewer','box','local','e',NULL,'chat-done'),
      (7,'viewer','box','local','f',NULL,'chat-done'),(8,'other','shared','t','a',NULL,'chat-done'),
      (9,'viewer','shared','t','a',NULL,'chat-failed'),(10,'viewer','box','t','a',NULL,'chat-done');
  `);
  const registry = load('module/notifications/registry.ts', {
    'server-only': {}, 'node:crypto': {}, '../tasks/providers': {},
    '../local-chats/discovery-policy.mjs': { buildLocalChatDiscovery },
    '../rds/schema': { ensureReliabilitySchema: async () => {}, localChatsSchemaAvailable: async () => true },
    '../rds': { queryWeaconRows: async (sql, args) => db.prepare(sql).all(...args) },
  });
  const rows = await registry.listUnreadChatCompletions('viewer');
  assert.deepEqual(rows.map(row => row.chatId), ['b', 'a', 'e']);
  assert.deepEqual(rows[1], { ...summary('a', 't', 3, 'shared'), requirementId: 7, taskName: '置顶',
    taskPinned: true, chatTitle: '新标题', provider: 'codex', chatKind: 'agent-chat' });
  const { byAgent } = completionLocations(rows);
  assert.deepEqual([...byAgent.get('shared').keys()], ['t']);
  assert.deepEqual(byAgent.get('shared').get('t').map(row => row.chatId), ['b', 'a']);
  assert.deepEqual(byAgent.get('box').get('local').map(row => row.chatId), ['e']);
  assert.deepEqual(await registry.listUnreadChatCompletions('other'), []);
});

function chatReadHarness(t) {
  const values = []; const effects = []; const handlers = new Map();
  let cursor = 0; let dirty = false; let queued = []; let panelVisible = true;
  const calls = [];
  const state = { chatCompletions: [], markChatRead: async (...args) => { calls.push(args); } };
  const previousWindow = globalThis.window; const previousDocument = globalThis.document;
  const target = {
    addEventListener: (name, listener) => handlers.set(name, listener),
    removeEventListener: (name) => handlers.delete(name),
  };
  globalThis.window = target;
  globalThis.document = { ...target, visibilityState: 'visible', hasFocus: () => true };
  t.after(() => { globalThis.window = previousWindow; globalThis.document = previousDocument; });
  const { useReadChatCompletions } = load('app/lib/NotificationContext.tsx', {
    'react/jsx-runtime': {}, './notificationStore': {},
    react: {
      createContext: (defaultValue) => ({ defaultValue }),
      useContext: (context) => context.defaultValue === true ? panelVisible : ({ ...state, getSnapshot: () => state }),
      useSyncExternalStore: (_subscribe, getSnapshot) => getSnapshot(),
      useState: (initial) => {
        const index = cursor++;
        if (!(index in values)) values[index] = initial;
        return [values[index], (value) => { if (value !== values[index]) { values[index] = value; dirty = true; } }];
      },
      useRef: (current) => (values[cursor++] ??= { current }),
      useEffect: (effect, deps) => {
        const index = cursor++;
        if (!effects[index] || deps.some((dep, i) => dep !== effects[index].deps[i])) {
          queued.push(() => {
            effects[index]?.cleanup?.();
            effects[index] = { deps, cleanup: effect() };
          });
        }
      },
    },
  });
  let currentChat = null;
  let currentThroughId;
  const render = (chatId = currentChat, throughId = currentThroughId) => {
    currentChat = chatId;
    currentThroughId = throughId;
    do {
      cursor = 0; dirty = false; queued = [];
      useReadChatCompletions(chatId, throughId);
      for (const effect of queued) effect();
    } while (dirty);
  };
  return {
    calls, state, render,
    panelVisibility: (visible) => { panelVisible = visible; render(); },
    visibility: (visible, focused = visible) => {
      document.visibilityState = visible ? 'visible' : 'hidden';
      document.hasFocus = () => focused;
      handlers.get('visibilitychange')?.();
      render();
    },
  };
}

test('chat entry acknowledges only after successful content loading and never marks another chat', (t) => {
  const harness = chatReadHarness(t);
  harness.state.chatCompletions = [summary('chat', 'task', 3), summary('other', 'task', 4)];
  harness.render(null); // URL resolving, loading, or a failed history request.
  assert.equal(harness.calls.length, 0);
  harness.render('chat'); // Same hook for URL, refresh, history navigation, and tree clicks.
  assert.deepEqual(harness.calls, [['chat', 3]]);
});

test('background chats retain unread replies and acknowledge when the user returns', (t) => {
  const harness = chatReadHarness(t);
  harness.visibility(false);
  harness.state.chatCompletions = [summary('chat', 'task', 8)];
  harness.render('chat');
  assert.equal(harness.calls.length, 0);
  harness.visibility(true, false);
  assert.equal(harness.calls.length, 0);
  harness.visibility(true);
  assert.deepEqual(harness.calls, [['chat', 8]]);
});

test('an already-open foreground chat acknowledges notifications that arrive after the completion event', (t) => {
  const harness = chatReadHarness(t);
  harness.render('chat');
  assert.equal(harness.calls.length, 0);
  harness.state.chatCompletions = [summary('chat', 'task', 9)];
  harness.render();
  assert.deepEqual(harness.calls, [['chat', 9]]);
  harness.render(null); // User left the conversation.
  harness.state.chatCompletions = [summary('chat', 'task', 10)];
  harness.render();
  assert.equal(harness.calls.length, 1);
});

test('a retained hidden preview preserves unread results and acknowledges on reopening without a new poll', (t) => {
  const harness = chatReadHarness(t);
  harness.render('chat');
  harness.panelVisibility(false);
  harness.state.chatCompletions = [summary('chat', 'task', 9)];
  harness.render();
  assert.equal(harness.calls.length, 0);
  harness.panelVisibility(true);
  assert.deepEqual(harness.calls, [['chat', 9]]);
  harness.panelVisibility(false);
  harness.state.chatCompletions = [summary('chat', 'task', 10)];
  harness.render();
  assert.equal(harness.calls.length, 1);
});

test('a visible panel in a background tab waits for both panel visibility and foreground focus', (t) => {
  const harness = chatReadHarness(t);
  harness.visibility(false);
  harness.panelVisibility(false);
  harness.state.chatCompletions = [summary('chat', 'task', 11)];
  harness.render('chat');
  harness.panelVisibility(true);
  assert.equal(harness.calls.length, 0);
  harness.visibility(true);
  assert.deepEqual(harness.calls, [['chat', 11]]);
});

test('a read-only snapshot only acknowledges its proven cutoff, even across later polls', async (t) => {
  const harness = chatReadHarness(t);
  harness.state.chatCompletions = [summary('chat', 'task', 7)];
  harness.render('chat', 0);
  assert.deepEqual(harness.calls, []);
  harness.render('chat', 7);
  await Promise.resolve();
  harness.state.chatCompletions = [summary('chat', 'task', 8)];
  harness.render();
  assert.deepEqual(harness.calls, [['chat', 7]]);
  harness.render('chat', 8);
  assert.deepEqual(harness.calls, [['chat', 7], ['chat', 8]]);
});

test('a native snapshot acknowledges a reply only when its text and turn evidence agree', () => {
  const { chatHistoryPreviewThroughId, chatHistoryPreviewUnavailable } = load('app/lib/chatHistoryPreview.ts');
  const completion = { id: 7, actionId: 'turn', answer: 'same reply', startedAt: '2026-12-02T03:00:00Z', completedAt: '2026-12-02T03:00:06Z' };
  const native = { historySource: 'devbox-session', completion };
  const oldReply = { kind: 'assistant', text: 'same reply', occurredAt: '2026-12-02T02:59:59Z' };
  const currentReply = { ...oldReply, occurredAt: '2026-12-02T03:00:05Z' };
  assert.equal(chatHistoryPreviewThroughId(native, [oldReply], []), 0);
  assert.equal(chatHistoryPreviewThroughId(native, [{ ...currentReply, text: 'different reply' }], []), 0);
  assert.equal(chatHistoryPreviewThroughId(native, [{ ...currentReply, occurredAt: '2026-12-02T03:00:07Z' }], []), 0);
  assert.equal(chatHistoryPreviewThroughId(native, [currentReply], []), 7);
  assert.equal(chatHistoryPreviewThroughId({ ...native, completion: { ...completion, answer: 'same\n reply' } }, [currentReply], [], 'pi'), 7);
  const longAnswer = 'a'.repeat(15_999);
  assert.equal(chatHistoryPreviewThroughId({ ...native, completion: { ...completion, answer: longAnswer } },
    [{ ...currentReply, text: `${longAnswer} continued` }], []), 7);
  assert.equal(chatHistoryPreviewThroughId({ ...native, historySource: 'callbacks' }, [currentReply], []), 0);
  assert.equal(chatHistoryPreviewThroughId({ ...native, completion: { ...completion, startedAt: null } },
    [{ ...currentReply, occurredAt: undefined }], [{ actionId: 'turn', stage: 'chat-done' }]), 7);
  assert.equal(chatHistoryPreviewUnavailable({ historySource: 'callbacks', nativeHistoryUnavailable: true, events: [] }), true);
  assert.equal(chatHistoryPreviewUnavailable({ historySource: 'callbacks', events: [] }), false);
});

test('the history API captures only the owner’s unread completion before native history and omits it on fallback', async () => {
  const state = { owner: 'viewer', latest: 7, native: true, sessionId: 'session-id', provider: 'claude-code', settings: null, events: [{ type: 'progress' }] };
  const captures = [];
  const { GET } = load('app/api/tasks/chat/[chatId]/history/route.ts', {
    'next/server': { NextResponse: { json: (body) => body } },
    'next/headers': { cookies: () => ({ get: () => ({ value: 'session' }) }) },
    '@/module/auth': { SESSION_COOKIE_NAME: 'session', parseSession: () => ({ ssoId: 'viewer' }) },
    '@/module/agents/registry': { dispatchAction: async () => {
      state.latest = 8;
      return { ok: state.native, body: { ok: state.native, result: { source: 'antigravity-projection', events: state.events } } };
    } },
    '@/module/tasks/registry': {
      getChatForViewer: async () => ({ chat_id: 'chat', task_id: 'task', owner_sso_id: state.owner, session_id: state.sessionId, provider: state.provider, settings_json: state.settings }),
      getTaskForViewer: async () => ({ agent_id: 'devbox', task_id: 'task' }),
      listChatFailureEvents: async () => [],
      listChatEvents: async () => [],
    },
    '@/module/tasks/providers': { providerAction: () => 'task-chat-send' },
    '@/module/tasks/app-server': load('module/tasks/app-server.ts', {
      'server-only': {},
      '../agents/registry': {},
      './registry': {},
      './providers': {},
    }),
    '@/app/lib/appServerHistory.mjs': { mergeNativeHistoryFailures: (events) => events },
    '@/module/tasks/chat-message-attributions': { attributeChatEvents: async (_id, events) => events },
    '@/module/notifications/registry': { latestUnreadChatCompletion: async (...args) => {
      captures.push(args);
      return { id: state.latest, actionId: 'turn', answer: 'reply' };
    } },
    '@/module/tasks/chat-status-lifecycle': { completedChatTurnBounds: () => ({ startedAt: '2026-12-02T03:00:00Z', completedAt: '2026-12-02T03:00:06Z' }) },
  });
  const readHistory = (query = '?completionWatermark=1') => GET(new Request(`https://weacon.test/history${query}`), { params: { chatId: 'chat' } });
  assert.deepEqual((await readHistory()).completion, { id: 7, actionId: 'turn', answer: 'reply', startedAt: '2026-12-02T03:00:00Z', completedAt: '2026-12-02T03:00:06Z' });
  assert.deepEqual(captures, [['viewer', 'chat']]);
  assert.equal((await readHistory('')).completion, undefined);
  state.owner = 'other';
  state.provider = 'traex';
  state.settings = JSON.stringify({ collaborationMode: 'plan', model: 'private-model' });
  const shared = await readHistory();
  assert.equal(shared.completion, undefined);
  assert.equal(shared.collaborationMode, 'plan');
  assert.equal(shared.settings, undefined);
  assert.equal(shared.settings_json, undefined);
  assert.equal(captures.length, 1);
  state.owner = 'viewer';
  state.native = false;
  const fallback = await readHistory();
  assert.equal(fallback.nativeHistoryUnavailable, true);
  assert.equal(fallback.completion, undefined);
  assert.equal(fallback.collaborationMode, 'plan');
  Object.assign(state, { native: true, sessionId: null, provider: 'antigravity', settings: null, events: [] });
  const unstarted = await readHistory();
  assert.deepEqual(unstarted.events, []);
  assert.equal(unstarted.nativeHistoryUnavailable, undefined);
  assert.equal(unstarted.completion, undefined);
});
