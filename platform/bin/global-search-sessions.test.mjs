import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import ts from 'typescript';
import * as visibility from '../module/search/visibility.mjs';

let DatabaseSync;
try { ({ DatabaseSync } = await import('node:sqlite')); } catch { /* Node 18 has no built-in SQL engine. */ }

function load(file, modules = {}) {
  const output = ts.transpileModule(fs.readFileSync(new URL(`../module/search/${file}.ts`, import.meta.url), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const exports = {};
  new Function('exports', 'require', output)(exports, (key) => {
    if (key === 'server-only') return {};
    assert.ok(key in modules, `unexpected import ${key}`);
    return modules[key];
  });
  return exports;
}
const metadataQuery = load('metadata-query', { './visibility.mjs': visibility });
const formatting = load('metadata-format');
const alice = { ssoId: 'alice', username: 'Alice', email: 'alice@example.com' };

function service(queryWeaconRows) {
  return load('sessions', { '../rds': { queryWeaconRows }, './metadata-format': formatting, './metadata-query': metadataQuery });
}

function fixture() {
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE weacon_agents (agent_id TEXT, owner_sso_id TEXT);
    CREATE TABLE weacon_tasks (task_id TEXT, agent_id TEXT, owner_sso_id TEXT, name TEXT, workspace_kind TEXT);
    CREATE TABLE weacon_task_chats (chat_id TEXT, task_id TEXT, owner_sso_id TEXT, session_id TEXT,
      title TEXT, provider TEXT, updated_at TEXT, chat_kind TEXT NOT NULL DEFAULT 'task-chat');
    INSERT INTO weacon_agents VALUES ('bob-devbox', 'bob');
    INSERT INTO weacon_agents VALUES ('carol-devbox', 'carol');`);
  const calls = [];
  const sessions = service(async (sql, params) => { calls.push({ sql, params }); return db.prepare(sql).all(...params); });
  const add = (chatId, sessionId, { owner = 'bob', provider = 'codex', workspace = 'local',
    updated = '2026-11-14T01:00:00Z', agent = `${owner}-devbox` } = {}) => {
    const taskId = `task-${chatId}`;
    db.prepare('INSERT INTO weacon_tasks VALUES (?, ?, ?, ?, ?)').run(taskId, agent, owner, `${owner} task`, workspace);
    db.prepare('INSERT INTO weacon_task_chats (chat_id, task_id, owner_sso_id, session_id, title, provider, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(chatId, taskId, owner, sessionId, `${owner} conversation`, provider, updated);
  };
  return { db, add, calls, ...sessions };
}

test('Session lookup binds literal input and bounds SQL independently of callers', () => {
  const sessions = service(async () => []);
  const input = "a%_!' OR 1=1 --";
  const query = sessions.sessionSearchQuery(input, 500);
  assert.equal(query.sql.match(/\?/g).length, query.params.length);
  assert.ok(!query.sql.includes(input));
  assert.deepEqual(query.params, ["%a!%!_!!' or 1=1 --%", input.toLowerCase(), "a!%!_!!' or 1=1 --%"]);
  assert.match(query.sql, /LIMIT 31$/);
  assert.match(sessions.sessionSearchQuery('a', -10).sql, /LIMIT 2$/);
  assert.match(sessions.sessionSearchQuery('a', Number.NaN).sql, /LIMIT 31$/);
  assert.ok(!/owner_sso_id|team_id|collaboration|settings_json|SELECT \*/.test(query.sql));
});

test('empty queries and missing login identity never enumerate native session IDs', async () => {
  const sessions = service(async () => { assert.fail('must not query'); });
  assert.deepEqual(await sessions.searchSessions(alice, '  '), { results: [], hasMore: false, warnings: [] });
  assert.deepEqual(await sessions.searchSessions({ ssoId: '' }, 'native'), { results: [], hasMore: false, warnings: [] });
});

test('Alice finds Bob and Carol sessions across local, managed and feature workspaces without owner/team discovery',
  { skip: !DatabaseSync && 'built-in SQLite requires Node 22+' }, async (t) => {
    const f = fixture(); t.after(() => f.db.close());
    f.add('bob-local', 'native-bob-local');
    f.add('bob-managed', 'native-bob-managed', { provider: 'claude-code', workspace: 'task' });
    f.add('carol-feature', 'native-carol-feature', { owner: 'carol', provider: 'traex', workspace: 'feature' });
    f.add('empty', ''); f.add('null', null);
    f.add('temporary', 'native-private-temporary');
    f.db.exec("UPDATE weacon_task_chats SET chat_kind = 'temporary-chat' WHERE chat_id = 'temporary'");
    f.add('missing-devbox', 'native-orphan', { agent: 'removed-devbox' });
    const page = await f.searchSessions(alice, 'native');
    assert.deepEqual(page.results.map((row) => row.id).sort(), ['bob-local', 'bob-managed', 'carol-feature']);
    for (const result of page.results) {
      assert.equal(result.type, 'session');
      assert.equal(result.href, `/tasks?task=task-${result.id}&chat=${result.id}`);
      assert.equal(result.teamId, undefined);
      assert.equal(result.chat, undefined, 'a Session hit must not become an expandable Chat group');
    }
    assert.match(page.results.find((row) => row.id === 'bob-managed').subtitle, /Claude Code/);
    assert.equal(JSON.stringify(page).includes('owner_sso_id'), false);
    assert.equal(page.hasMore, false);
    assert.deepEqual(f.calls[0].params, ['%native%', 'native', 'native%']);
  });

test('partial IDs match literally, duplicate native IDs remain distinct Chat links, and exact hits rank first',
  { skip: !DatabaseSync && 'built-in SQLite requires Node 22+' }, async (t) => {
    const f = fixture(); t.after(() => f.db.close());
    f.add('old-exact', 'native-match', { updated: '2020-01-01T00:00:00Z' });
    f.add('same-id-other-owner', 'native-match', { owner: 'carol', updated: '2020-01-02T00:00:00Z' });
    f.add('prefix', 'native-match-longer');
    f.add('contains', 'before-native-match');
    f.add('literal', 'native_%!'); f.add('not-wildcard', 'native-XYZ');
    const expected = ['same-id-other-owner', 'old-exact', 'prefix', 'contains'];
    const page = await f.searchSessions(alice, 'NATIVE-MATCH');
    assert.deepEqual(page.results.map((row) => row.id), expected);
    assert.deepEqual([...page.results].reverse().sort((a, b) => formatting.compareSearchResults(a, b, 'NATIVE-MATCH')).map((row) => row.id),
      expected, 'merging the all-category response must retain native-ID ranking');
    assert.deepEqual((await f.searchSessions(alice, '_%!')).results.map((row) => row.id), ['literal']);
  });

test('global Session results are capped and report more matches instead of silently truncating',
  { skip: !DatabaseSync && 'built-in SQLite requires Node 22+' }, async (t) => {
    const f = fixture(); t.after(() => f.db.close());
    for (let i = 0; i < 35; i++) f.add(`chat-${i}`, `native-${i}`);
    const page = await f.searchSessions(alice, 'native-', 500);
    assert.equal(page.results.length, 30);
    assert.equal(page.hasMore, true);
    assert.deepEqual(page.hasMoreTypes, ['session']);
    const smaller = await f.searchSessions(alice, 'native-', 1);
    assert.equal(smaller.results.length, 1);
    assert.equal(smaller.hasMore, true);
  });

test('Session results encode Chat links and expose only sharing metadata', async () => {
  const sessions = service(async () => [{ chat_id: 'chat /1', task_id: 'task &1', session_id: 'native-1',
    title: '  ', task_name: 'Bob task', provider: 'codex', owner_sso_id: 'bob', settings_json: 'SECRET',
    updated_at: '2026-11-14 01:00:00' }]);
  const page = await sessions.searchSessions(alice, 'native');
  assert.equal(page.results[0].href, '/tasks?task=task%20%261&chat=chat%20%2F1');
  assert.equal(page.results[0].title, '未命名 Chat');
  assert.equal(page.results[0].snippet, 'Session ID：native-1');
  assert.equal(page.results[0].updatedAt, '2026-11-14T01:00:00.000Z');
  assert.equal(JSON.stringify(page).includes('SECRET'), false);
});
