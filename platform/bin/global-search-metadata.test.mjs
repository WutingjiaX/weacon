import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import ts from 'typescript';
import * as visibility from '../module/search/visibility.mjs';

function load(name, dependencies = {}) {
  const source = fs.readFileSync(new URL(`../module/search/${name}.ts`, import.meta.url), 'utf8');
  const output = ts.transpileModule(source, { compilerOptions: {
    module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022,
  } }).outputText;
  const exports = {};
  new Function('exports', 'require', output)(exports, (id) => {
    if (id === 'server-only') return {};
    assert.ok(id in dependencies, `unexpected import ${id}`);
    return dependencies[id];
  });
  return exports;
}

const queries = load('metadata-query', { './visibility.mjs': visibility });
const formatting = load('metadata-format');
const actor = { ssoId: 'alice', email: 'alice@example.com', username: 'Alice' };

test('metadata SQL binds literal wildcard input, authorizes before LIMIT and bounds each category', () => {
  const input = '项目%_!\' OR 1=1 --';
  for (const type of ['task', 'chat', 'schedule', 'requirement']) {
    const statement = queries.metadataQuery(type, ['alice', 'alice@example.com'], input, 500);
    assert.equal(statement.sql.match(/\?/g).length, statement.params.length);
    assert.ok(!statement.sql.includes(input));
    assert.match(statement.sql, /WHERE[\s\S]*ORDER BY[\s\S]*LIMIT 31$/);
    assert.ok(statement.params.some((value) => String(value).includes('项目!%!_!!')));
    assert.ok(!statement.sql.includes('SELECT *'));
    assert.ok(!/system_prompt|app_secret/i.test(statement.sql));
  }
  const schedule = queries.metadataQuery('schedule', ['alice'], '定时', 4);
  assert.match(schedule.sql, /schedule.owner_sso_id IN \(\?\)/);
  assert.match(schedule.sql, /schedule.deleted_at IS NULL/);
  assert.match(schedule.sql, /LIMIT 5$/);
  assert.equal(queries.metadataQuery('chat', [], 'secret', 10), null);
});

test('discoverable chat ACL excludes arbitrary URL capability and requires active explicit sharing', () => {
  const predicate = visibility.buildChatSearchVisibility([' alice ', 'alice', 'alice@example.com']);
  assert.equal(predicate.params.length, predicate.sql.match(/\?/g).length);
  assert.match(predicate.sql, /chat.owner_sso_id IN/);
  assert.match(predicate.sql, /agent.owner_sso_id IN/);
  assert.match(predicate.sql, /search_share.agent_id = agent.agent_id/);
  assert.match(predicate.sql, /search_team.archived_at IS NULL/);
  assert.match(predicate.sql, /search_member.role IN \('admin', 'member'\)/);
  assert.match(predicate.sql, /collaboration.source_owner_sso_id IN/);
  assert.match(predicate.sql, /collaboration.target_owner_sso_id IN/);
  assert.match(predicate.sql, /requirement.deleted_at IS NULL AND team.archived_at IS NULL/);
  assert.match(predicate.sql, /search_requirement_member.user_id IN/);
  assert.ok(!predicate.sql.includes('task.owner_sso_id'));
  assert.deepEqual(visibility.buildChatSearchVisibility([]), { sql: '0 = 1', params: [] });
});

test('snippets show bounded literal context and date conversion preserves UTC', () => {
  const text = `${'前'.repeat(400)}needle${'后'.repeat(400)}`;
  const snippet = formatting.searchSnippet(text, 'NEEDLE');
  assert.ok(snippet.startsWith('…') && snippet.endsWith('…'));
  assert.ok(snippet.includes('needle'));
  assert.ok(snippet.length <= 242);
  assert.equal(formatting.searchUpdatedAt('2026-10-21 01:02:03.000'), '2026-10-21T01:02:03.000Z');
  assert.equal(formatting.searchUpdatedAt('invalid'), undefined);
});

function metadataFixture(rows, children = [], sessions = { results: [], hasMore: false, warnings: [] }) {
  const calls = [];
  const sessionCalls = [];
  const metadata = load('metadata', {
    '../rds': { async queryWeaconRows(sql, params) {
      calls.push({ sql, params });
      return sql.includes('search_task_id') ? children : rows;
    } },
    '../rds/schema': { ensureDevboxSharingSchema: async () => {}, ensureTaskRequirementSchema: async () => {}, localChatsSchemaAvailable: async () => false },
    '../teams/http': { teamActorIds: () => ['alice@example.com', 'alice'] },
    './metadata-bots': { searchBotMetadata: async () => ({ results: [], hasMore: false, warnings: [] }) },
    './metadata-format': formatting,
    './metadata-query': queries,
    './sessions': { searchSessions: async (...args) => { sessionCalls.push(args); return sessions; } },
  });
  return { ...metadata, calls, sessionCalls };
}

test('Session ID has its own global category and also participates in all metadata without Task enrichment', async () => {
  const hit = { id: 'bob-chat', type: 'session', title: 'Bob local chat',
    href: '/tasks?task=bob-task&chat=bob-chat', snippet: 'Session ID：native-bob' };
  const f = metadataFixture([], [], { results: [hit], hasMore: true, warnings: [] });
  const direct = await f.searchMetadata(actor, 'native-bob', 'session', 4);
  assert.deepEqual(direct.results, [hit]);
  assert.equal(f.calls.length, 0, 'Session ID lookup must not reuse owner-scoped metadata SQL');
  assert.deepEqual(f.sessionCalls[0], [actor, 'native-bob', 4]);
  const all = await f.searchMetadata(actor, 'native-bob', 'all', 4);
  assert.deepEqual(all.results, [hit]);
  assert.deepEqual(all.hasMoreTypes, ['session']);
  assert.equal(f.sessionCalls.length, 2);
  assert.equal(f.calls.length, 4, 'ordinary categories retain their own queries');
});

test('Chat results use source Task for the initiator and actual Task for other viewers', async () => {
  const f = metadataFixture([
    { id: 'chat /1', title: '协作', task_id: 'remote', task_name: '对方任务', source_task_id: 'source /task', source_owner_sso_id: 'alice' },
    { id: 'chat2', title: '普通', task_id: 'actual', source_task_id: 'someone-source', source_owner_sso_id: 'bob' },
  ]);
  const page = await f.searchMetadata(actor, '协作', 'chat', 1);
  assert.equal(page.hasMore, true);
  assert.equal(page.results.length, 1);
  assert.equal(page.results[0].href, '/tasks?task=source%20%2Ftask&chat=chat%20%2F1');
  const all = await f.searchMetadata(actor, '协作', 'chat', 10);
  assert.equal(all.results[1].href, '/tasks?task=actual&chat=chat2');
  assert.ok(!JSON.stringify(all).includes('source_owner_sso_id'));
});

test('metadata returns only requested category and shared feature Chat links open the requirement', async () => {
  const f = metadataFixture([{ id: 'feature-chat', title: null, task_id: 'hidden-feature-task',
    workspace_kind: 'feature', requirement_id: 42, team_id: 9, updated_at: '2026-10-21 00:00:00' }]);
  const page = await f.searchMetadata(actor, 'feature', 'chat', 10);
  assert.equal(f.calls.length, 1);
  assert.equal(page.results[0].href, '/requirements?requirement=42&chat=feature-chat');
  assert.equal(page.results[0].teamId, 9);
  assert.equal(page.results[0].title, '未命名 Chat');
  assert.deepEqual(await f.searchMetadata(actor, '  ', 'all'), { results: [], hasMore: false, warnings: [] });
});

test('all metadata keeps the same thirty-result limit as individual categories and identifies truncated categories', async () => {
  const f = metadataFixture(Array.from({ length: 31 }, (_, id) => ({ id, title: `match ${id}` })));
  const page = await f.searchMetadata(actor, 'match', 'all');
  assert.equal(f.calls.length, 5, 'Task children use one bounded batch rather than one request per Task');
  assert.ok(f.calls.filter((call) => !call.sql.includes('search_task_id')).every((call) => /LIMIT 31$/.test(call.sql)));
  for (const type of ['task', 'chat', 'schedule', 'requirement']) {
    assert.equal(page.results.filter((result) => result.type === type).length, 30);
  }
  assert.equal(page.hasMore, true);
  assert.deepEqual(page.hasMoreTypes, ['task', 'chat', 'schedule', 'requirement']);
  const single = await f.searchMetadata(actor, 'match', 'task');
  assert.deepEqual(single.results, page.results.filter((result) => result.type === 'task'));
  assert.deepEqual(single.hasMoreTypes, ['task']);
});

test('owned feature Chat stays readable after losing the linked requirement team', async () => {
  const f = metadataFixture([{ id: 'feature-chat', title: 'My Chat', task_id: 'feature-task',
    workspace_kind: 'feature', requirement_id: 42, team_id: null }]);
  const page = await f.searchMetadata(actor, 'My Chat', 'chat');
  assert.equal(page.results[0].href, '/tasks?task=feature-task&chat=feature-chat');
  assert.equal(page.results[0].teamId, undefined);
});

test('Task search exposes each matched field and batches bounded, authorized Chat contexts per Task', async () => {
  const tasks = [
    { id: 'task-1', title: 'search task', snippet: 'description SEARCH', branch_name: 'feat/search', repos: '["search-repo"]' },
    { id: 'task-2', title: 'second search task' },
  ];
  const children = Array.from({ length: 31 }, (_, index) => ({ id: `chat-${index}`, title: `Chat ${index}`,
    task_id: 'task-1', task_name: 'search task', search_task_id: 'task-1' }));
  children.push({ id: 'remote-chat', title: '协作', task_id: 'actual-task', task_name: 'remote',
    source_task_id: 'task-2', source_owner_sso_id: 'alice', search_task_id: 'task-2' });
  const f = metadataFixture(tasks, children);
  const page = await f.searchMetadata(actor, 'search', 'task');
  assert.equal(f.calls.length, 2);
  assert.equal((f.calls[1].sql.match(/LIMIT 31/g) ?? []).length, 2);
  assert.equal(f.calls[1].sql.match(/\?/g).length, f.calls[1].params.length);
  const first = page.results.find((result) => result.id === 'task-1');
  assert.deepEqual(first.matchedFields.map((match) => match.field), ['Task 名称', 'Task 描述', '分支', '仓库']);
  assert.equal(first.chats.length, 30);
  assert.match(page.warnings[0], /最近 30 个可访问 Chat/);
  assert.equal(page.results.find((result) => result.id === 'task-2').chats[0].href, '/tasks?task=task-2&chat=remote-chat');
  assert.equal(JSON.stringify(page).includes('source_owner_sso_id'), false);
});

test('unavailable Chat enrichment preserves Task hits and reports incomplete associations', async () => {
  const f = metadataFixture([{ id: 'task-1', title: 'search task' }], null);
  const page = await f.searchMetadata(actor, 'search', 'task');
  assert.equal(page.results.length, 1);
  assert.equal(page.results[0].chats, undefined);
  assert.match(page.warnings[0], /Chat 关联暂未完成加载/);
});

test('bot names are cached by config version, remain ACL-scoped and never expose credentials', async () => {
  delete globalThis[Symbol.for('weacon.search.bot-metadata')];
  let version = 1;
  let requests = 0;
  const calls = [];
  const bots = load('metadata-bots', {
    '../rds': { async queryWeaconRows(sql, params) {
      calls.push({ sql, params });
      return [{ id: 7, scope: 'team', team_id: 10, app_id: 'cli_robot', app_secret_encrypted: 'ENCRYPTED_SECRET', config_version: version }];
    } },
    '../user-bots/credentials': { decryptBotSecret: () => 'PLAINTEXT_SECRET' },
    '../user-bots/lark-app': { async fetchLarkAppMetadata() {
      requests++;
      return { appId: 'cli_robot', name: '研发机器人', description: '协作助手' };
    } },
    './metadata-format': formatting,
    './metadata-query': queries,
  });
  const page = await bots.searchBotMetadata(['alice'], '研发', 10);
  assert.equal(page.results[0].title, '研发机器人');
  assert.equal(page.results[0].href, '/team-bots?bot=7&team=10');
  assert.equal(page.results[0].teamId, 10);
  await bots.searchBotMetadata(['alice'], '研发机', 10);
  assert.equal(requests, 1, 'typing a new query reuses cached public metadata');
  version++;
  await bots.searchBotMetadata(['alice'], '研发', 10);
  assert.equal(requests, 2, 'credential/config change invalidates the cached version');
  assert.match(calls[0].sql, /bot.scope = 'user' AND bot.owner_sso_id IN/);
  assert.match(calls[0].sql, /team.archived_at IS NULL AND member.user_id IN/);
  assert.ok(!JSON.stringify(page).includes('SECRET'));
  assert.ok(!calls[0].sql.includes('system_prompt'));
  delete globalThis[Symbol.for('weacon.search.bot-metadata')];
});
