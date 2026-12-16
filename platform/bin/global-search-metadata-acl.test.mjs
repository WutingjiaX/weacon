import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import ts from 'typescript';
import * as visibility from '../module/search/visibility.mjs';

let DatabaseSync;
try { ({ DatabaseSync } = await import('node:sqlite')); } catch { /* Node 18 has no built-in SQL engine. */ }

const exports = {};
new Function('exports', 'require', ts.transpileModule(
  fs.readFileSync(new URL('../module/search/metadata-query.ts', import.meta.url), 'utf8'),
  { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } },
).outputText)(exports, () => visibility);

function fixture() {
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE weacon_teams (id INTEGER, name TEXT, created_by TEXT, archived_at TEXT);
    CREATE TABLE weacon_team_members (team_id INTEGER, user_id TEXT, role TEXT);
    CREATE TABLE weacon_devbox_team_shares (agent_id TEXT, team_id INTEGER);
    CREATE TABLE weacon_agents (agent_id TEXT, owner_sso_id TEXT);
    CREATE TABLE weacon_requirements (id INTEGER, team_id INTEGER, name TEXT, description TEXT, deleted_at TEXT, updated_at TEXT, requirement_set_id INTEGER);
    CREATE TABLE weacon_requirement_sets (id INTEGER, team_id INTEGER, name TEXT);
    CREATE TABLE weacon_tasks (task_id TEXT, owner_sso_id TEXT, agent_id TEXT, name TEXT, description TEXT, requirement_id INTEGER,
      archived_at TEXT, workspace_kind TEXT, branch_name TEXT, repos TEXT, updated_at TEXT);
    CREATE TABLE weacon_task_chats (chat_id TEXT, task_id TEXT, owner_sso_id TEXT, title TEXT, updated_at TEXT, chat_kind TEXT NOT NULL DEFAULT 'task-chat');
    CREATE TABLE weacon_chat_collaborations (chat_id TEXT, source_task_id TEXT, source_owner_sso_id TEXT, target_owner_sso_id TEXT);
    CREATE TABLE weacon_scheduled_tasks (schedule_id TEXT, name TEXT, prompt TEXT, owner_sso_id TEXT, deleted_at TEXT,
      task_id TEXT, requirement_id INTEGER, updated_at TEXT);`);
  const insert = (table, row) => db.prepare(`INSERT INTO ${table} (${Object.keys(row).join(',')}) VALUES (${Object.keys(row).map(() => '?').join(',')})`).run(...Object.values(row));
  for (const [id, archived_at] of [[1, null], [2, null], [3, 'archived'], [4, null]]) {
    insert('weacon_teams', { id, name: `team${id}`, created_by: 'bob', archived_at });
  }
  for (const [team_id, user_id, role] of [[1, 'alice@example.com', 'observer'], [2, 'alice', 'member'], [3, 'alice', 'admin']]) {
    insert('weacon_team_members', { team_id, user_id, role });
  }
  for (const [agent_id, owner_sso_id] of [['own', 'alice'], ['private', 'bob'], ['shared', 'bob'], ['observer-shared', 'bob']]) {
    insert('weacon_agents', { agent_id, owner_sso_id });
  }
  insert('weacon_devbox_team_shares', { agent_id: 'shared', team_id: 2 });
  insert('weacon_devbox_team_shares', { agent_id: 'observer-shared', team_id: 1 });
  for (const [id, team_id, deleted_at] of [[1, 1, null], [2, 3, null], [3, 1, 'deleted'], [4, 4, null]]) {
    insert('weacon_requirements', { id, team_id, deleted_at, name: `requirement${id}`, updated_at: '2026-10-21' });
  }
  const addChat = (chat_id, agent_id = 'private', requirement_id = null, owner_sso_id = 'bob', taskOwner = 'bob') => {
    insert('weacon_tasks', { task_id: chat_id, agent_id, requirement_id, owner_sso_id: taskOwner,
      name: `task-${chat_id}`, workspace_kind: 'task', updated_at: '2026-10-21', repos: '[]' });
    insert('weacon_task_chats', { chat_id, task_id: chat_id, owner_sso_id, title: 'match', updated_at: '2026-10-21' });
  };
  const query = (type, term = 'match', taskId) => {
    const statement = exports.metadataQuery(type, ['alice', 'alice@example.com'], term, 30, taskId);
    return db.prepare(statement.sql).all(...statement.params);
  };
  return { db, insert, addChat, query };
}

test('real SQL enforces owner, DevBox sharing, collaboration and requirement membership and revokes access',
  { skip: !DatabaseSync && 'built-in SQLite requires Node 22+' }, () => {
    const f = fixture();
    try {
      f.addChat('owned-chat', 'private', null, 'alice');
      f.addChat('owned-devbox', 'own');
      f.addChat('temporary', 'own', null, 'alice');
      f.db.exec("UPDATE weacon_task_chats SET chat_kind = 'temporary-chat' WHERE chat_id = 'temporary'");
      f.addChat('shared-devbox', 'shared');
      f.addChat('observer-devbox', 'observer-shared');
      f.addChat('requirement-observer', 'private', 1);
      f.addChat('archived-team', 'private', 2);
      f.addChat('deleted-requirement', 'private', 3);
      f.addChat('nonmember-team', 'private', 4);
      f.addChat('private-chat');
      f.addChat('task-owner-only', 'private', null, 'bob', 'alice');
      f.addChat('collaboration-source');
      f.addChat('collaboration-target');
      f.insert('weacon_chat_collaborations', { chat_id: 'collaboration-source', source_owner_sso_id: 'alice', target_owner_sso_id: 'bob' });
      f.insert('weacon_chat_collaborations', { chat_id: 'collaboration-target', source_owner_sso_id: 'bob', target_owner_sso_id: 'alice' });
      const ids = () => f.query('chat').map((row) => row.id).sort();
      assert.deepEqual(ids(), ['collaboration-source', 'collaboration-target', 'owned-chat', 'owned-devbox', 'requirement-observer', 'shared-devbox']);
      f.db.exec("DELETE FROM weacon_team_members WHERE user_id = 'alice@example.com'; UPDATE weacon_teams SET archived_at = 'archived' WHERE id = 2; DELETE FROM weacon_chat_collaborations;");
      assert.deepEqual(ids(), ['owned-chat', 'owned-devbox']);
    } finally { f.db.close(); }
  });

test('Task child discovery applies Chat ACL and includes only source collaborations owned by the actor',
  { skip: !DatabaseSync && 'built-in SQLite requires Node 22+' }, () => {
    const f = fixture();
    try {
      f.addChat('task-owner-private-chat', 'private', null, 'bob', 'alice');
      assert.equal(f.query('task', 'task-task-owner-private-chat').length, 1);
      assert.deepEqual(f.query('chat', '', 'task-owner-private-chat'), []);
      f.addChat('own-chat', 'private', null, 'alice');
      assert.deepEqual(f.query('chat', '', 'own-chat').map((row) => row.id), ['own-chat']);
      f.addChat('source-task', 'own');
      f.addChat('remote');
      f.insert('weacon_chat_collaborations', { chat_id: 'remote', source_task_id: 'source-task', source_owner_sso_id: 'alice@example.com', target_owner_sso_id: 'bob' });
      assert.deepEqual(f.query('chat', '', 'source-task').map((row) => row.id).sort(), ['remote', 'source-task']);
      assert.deepEqual(f.query('chat', '', 'remote').map((row) => row.id), ['remote']);
      f.db.exec("UPDATE weacon_chat_collaborations SET source_owner_sso_id = 'bob', target_owner_sso_id = 'alice';");
      assert.deepEqual(f.query('chat', '', 'source-task').map((row) => row.id), ['source-task'], 'target actor must not attach another actor’s source Task');
    } finally { f.db.close(); }
  });

test('real metadata service executes a single per-Task-limited batch without leaking private child Chats',
  { skip: !DatabaseSync && 'built-in SQLite requires Node 22+' }, async () => {
    const f = fixture();
    try {
      f.addChat('parent', 'private', null, 'alice', 'alice');
      f.addChat('other', 'private', null, 'alice', 'alice');
      f.addChat('hidden-child', 'private', null, 'bob', 'alice');
      f.db.exec("UPDATE weacon_task_chats SET title = NULL WHERE chat_id = 'parent'");
      f.insert('weacon_chat_collaborations', { chat_id: 'parent', source_task_id: 'parent', source_owner_sso_id: 'alice', target_owner_sso_id: 'bob' });
      const visible = (i) => ({
        chat_id: `extra-${String(i).padStart(2, '0')}`, task_id: 'parent', title: `Extra ${i}`, owner_sso_id: 'alice', updated_at: '2026-10-22',
      });
      const expectedIds = ['parent'];
      for (let i = 0; i < 29; i++) {
        const child = visible(i);
        f.insert('weacon_task_chats', child);
        expectedIds.push(child.chat_id);
      }
      for (let i = 0; i < 34; i++) f.insert('weacon_task_chats', {
        chat_id: `private-${i}`, task_id: 'parent', title: `Private ${i}`, owner_sso_id: 'bob', updated_at: '2026-10-23',
      });
      const compile = (file, modules) => {
        const code = ts.transpileModule(fs.readFileSync(new URL(file, import.meta.url), 'utf8'), {
          compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
        }).outputText;
        const result = {};
        new Function('exports', 'require', code)(result, (key) => {
          assert.ok(Object.hasOwn(modules, key), `unexpected import ${key}`);
          return modules[key];
        });
        return result;
      };
      const calls = [];
      const service = compile('../module/search/metadata.ts', {
        'server-only': {},
        '../rds': { queryWeaconRows: async (sql, params) => { calls.push(sql); return f.db.prepare(sql).all(...params); } },
        '../rds/schema': { ensureTaskRequirementSchema: async () => {}, localChatsSchemaAvailable: async () => false, ensureDevboxSharingSchema: async () => {} },
        '../teams/http': { teamActorIds: () => ['alice', 'alice@example.com'] },
        './metadata-bots': {}, './metadata-query': exports,
        './sessions': {},
        './metadata-format': compile('../module/search/metadata-format.ts', {}),
      });
      const page = await service.searchMetadata({}, 'task-', 'task');
      assert.equal(calls.length, 2);
      const parentIds = (result) => result.results.find((row) => row.id === 'parent').chats.map((row) => row.id);
      assert.deepEqual(parentIds(page), expectedIds);
      assert.deepEqual(page.results.find((row) => row.id === 'other').chats.map((row) => row.id), ['other']);
      assert.deepEqual(page.results.find((row) => row.id === 'hidden-child').chats, []);
      assert.deepEqual(page.warnings, []);

      f.insert('weacon_task_chats', visible(29));
      const truncated = await service.searchMetadata({}, 'task-', 'task');
      assert.deepEqual(parentIds(truncated), expectedIds);
      assert.equal(truncated.warnings.length, 1);
      assert.match(truncated.warnings[0], /最近 30 个可访问 Chat/);
    } finally { f.db.close(); }
  });

test('real SQL treats wildcard characters literally and excludes feature workspaces from Task results',
  { skip: !DatabaseSync && 'built-in SQLite requires Node 22+' }, () => {
    const f = fixture();
    try {
      f.addChat('literal', 'own');
      f.addChat('unrelated', 'own');
      f.addChat('feature', 'own');
      f.db.exec("UPDATE weacon_tasks SET name = 'target%_!' WHERE task_id IN ('literal', 'feature'); UPDATE weacon_tasks SET workspace_kind = 'feature' WHERE task_id = 'feature';");
      assert.deepEqual(f.query('task', '%_!').map((row) => row.id), ['literal']);
    } finally { f.db.close(); }
  });

test('real SQL searches schedule target names only while the target remains readable and keeps schedules private',
  { skip: !DatabaseSync && 'built-in SQLite requires Node 22+' }, () => {
    const f = fixture();
    try {
      f.addChat('private');
      f.addChat('readable', 'private', 1);
      for (const [schedule_id, task_id, owner_sso_id, deleted_at] of [
        ['visible', 'readable', 'alice', null], ['inaccessible-target', 'private', 'alice', null],
        ['other-owner', 'readable', 'bob', null], ['deleted', 'readable', 'alice', 'deleted'],
      ]) f.insert('weacon_scheduled_tasks', { schedule_id, task_id, owner_sso_id, deleted_at, name: 'schedule', updated_at: '2026-10-21' });
      assert.deepEqual(f.query('schedule', 'task-readable').map((row) => row.id), ['visible']);
      assert.deepEqual(f.query('schedule', 'task-private'), []);
      f.db.exec("DELETE FROM weacon_team_members WHERE user_id = 'alice@example.com';");
      assert.deepEqual(f.query('schedule', 'task-readable'), []);
      assert.equal(f.query('schedule', 'schedule').length, 2, 'owner can still find their own schedules after losing target access');
    } finally { f.db.close(); }
  });
