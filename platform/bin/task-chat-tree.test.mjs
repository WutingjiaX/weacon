import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import ts from 'typescript';

let DatabaseSync;
try { ({ DatabaseSync } = await import('node:sqlite')); } catch { /* Built-in SQLite requires Node 22+. */ }

function fixture(hasCreationLinks) {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE weacon_task_chats (
      id INTEGER PRIMARY KEY, chat_id TEXT, task_id TEXT, owner_sso_id TEXT, chat_kind TEXT, parent_chat_id TEXT
    );
    CREATE TABLE weacon_chat_collaborations (chat_id TEXT, source_task_id TEXT, source_owner_sso_id TEXT);
    INSERT INTO weacon_task_chats VALUES
      (1, 'root', 'task', 'alice', 'task-chat', NULL),
      (2, 'legacy-root', 'task', 'alice', 'task-chat', NULL),
      (3, 'other-task', 'external', 'alice', 'task-chat', NULL),
      (4, 'mapped', 'external', 'alice', 'task-chat', 'other-task'),
      (5, 'child', 'task', 'alice', 'agent-chat', NULL),
      (6, 'grandchild', 'task', 'alice', 'task-chat', 'child'),
      (7, 'creation-wins', 'task', 'alice', 'task-chat', 'legacy-root'),
      (8, 'legacy-fallback', 'task', 'alice', 'task-chat', 'legacy-root'),
      (9, 'other-owner', 'task', 'bob', 'task-chat', 'root'),
      (10, 'temporary', 'task', 'alice', 'temporary-chat', 'root'),
      (11, 'temporary-fallback', 'task', 'alice', 'task-chat', 'temporary'),
      (12, 'older-cycle-node', 'task', 'alice', 'task-chat', 'newer-cycle-node'),
      (13, 'newer-cycle-node', 'task', 'alice', 'task-chat', 'older-cycle-node'),
      (14, 'mapped-child', 'external', 'alice', 'task-chat', 'mapped'),
      (16, 'legacy-orphan', 'task', 'alice', 'task-chat', 'deleted-parent'),
      (17, 'orphan-descendant', 'task', 'alice', 'task-chat', 'legacy-orphan');
    INSERT INTO weacon_chat_collaborations VALUES ('mapped', 'task', 'viewer');
  `);
  if (hasCreationLinks) db.exec(`
    CREATE TABLE weacon_chat_creation_links (target_chat_id TEXT PRIMARY KEY, source_chat_id TEXT, creation_kind TEXT NOT NULL);
    INSERT INTO weacon_chat_creation_links VALUES
      ('child', 'root', 'agent_mention'), ('creation-wins', 'child', 'cli_create'), ('legacy-fallback', 'other-task', 'cli_create'),
      ('other-owner', 'root', 'subagent_dispatch'), ('temporary-fallback', 'temporary', 'cli_create');
  `);
  const query = async (sql, params) => db.prepare(sql).all(...params);
  const source = fs.readFileSync(new URL('../module/tasks/task-chat-tree.ts', import.meta.url), 'utf8');
  const { outputText } = ts.transpileModule(source, { compilerOptions: {
    module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022,
  } });
  const api = {};
  const modules = {
    'server-only': {}, '../rds': { queryWeaconRows: query },
    '../rds/schema': { chatCreationLinksSchemaAvailable: async () => hasCreationLinks },
  };
  new Function('exports', 'require', outputText)(api, (name) => modules[name]);
  return { api, db, query };
}

test('root polling selects direct roots with an effective child flag, including schema fallback', { skip: !DatabaseSync }, async () => {
  for (const hasCreationLinks of [true, false]) {
    const { api, db, query } = fixture(hasCreationLinks);
    try {
      const projection = await api.taskChatRootsProjection('task');
      const rows = await query(`SELECT tc.chat_id ${projection.fields}
          FROM weacon_task_chats tc
          LEFT JOIN weacon_chat_collaborations collaboration ON collaboration.chat_id = tc.chat_id
          ${projection.joins}
         WHERE tc.chat_kind <> 'temporary-chat'
           AND (tc.task_id = ? OR (collaboration.source_task_id = ? AND collaboration.source_owner_sso_id = ?))
           ${projection.predicate} ORDER BY tc.id`,
      [...projection.fieldParams, 'task', 'task', 'viewer', ...projection.predicateParams]);
      assert.deepEqual(rows.map((row) => [row.chat_id, row.tree_parent_chat_id, Boolean(row.tree_has_children)]), [
        ['root', null, true], ['legacy-root', null, true], ['mapped', null, false],
        ...(!hasCreationLinks ? [['child', null, true]] : []),
        ['temporary-fallback', null, false], ['older-cycle-node', null, true],
      ]);

      const board = await api.taskChatBoardProjection('task');
      const boardRows = await query(`SELECT tc.chat_id, tc.owner_sso_id ${board.fields}
          FROM weacon_task_chats tc
          LEFT JOIN weacon_chat_collaborations collaboration ON collaboration.chat_id = tc.chat_id
          ${board.joins}
         WHERE tc.chat_kind <> 'temporary-chat'
           AND (tc.task_id = ? OR (collaboration.source_task_id = ? AND collaboration.source_owner_sso_id = ?))
           ${board.predicate} ORDER BY tc.id`,
      [...board.fieldParams, 'task', 'task', 'viewer', ...board.predicateParams]);
      const { chats, roots } = api.projectTaskChatBoard(boardRows);
      assert.ok(!boardRows.some((row) => row.chat_id === 'legacy-orphan'));
      assert.ok(!chats.some((row) => ['legacy-orphan', 'orphan-descendant'].includes(row.chat_id)));
      assert.deepEqual(roots.map((row) => [row.chat_id, row.tree_parent_chat_id, row.tree_has_children]),
        rows.map((row) => [row.chat_id, row.tree_parent_chat_id, Boolean(row.tree_has_children)]));
      assert.deepEqual(roots[0], { chat_id: 'root', tree_parent_chat_id: null, tree_has_children: true });
      assert.deepEqual(chats.find((row) => row.chat_id === 'other-owner'), { chat_id: 'other-owner', owner_sso_id: 'bob' });
      const tx = { queryOne: async (sql, args) => (await query(sql, args))[0] };
      assert.equal(await api.taskChatHasChildren(tx, 'task', 'grandchild'), false);
      db.exec("INSERT INTO weacon_task_chats VALUES (15, 'late-child', 'task', 'bob', 'task-chat', 'grandchild')");
      assert.equal(await api.taskChatHasChildren(tx, 'task', 'grandchild'), true, 'a later child keeps its parent from being removed');
    } finally {
      db.close();
    }
  }
});

test('one branch contains every visible descendant and paths resolve through the same effective parents', { skip: !DatabaseSync }, async () => {
  const { api, db } = fixture(true);
  try {
    const links = await api.readTaskChatTree('viewer', 'task', { forList: true });
    assert.equal(api.taskChatTreeRoot(links, 'grandchild'), 'root');
    assert.equal(api.taskChatTreeRoot(links, 'creation-wins'), 'root');
    assert.equal(api.taskChatTreeRoot(links, 'legacy-fallback'), 'legacy-root');
    assert.equal(api.taskChatTreeRoot(links, 'other-owner'), 'root');
    assert.equal(api.taskChatTreeRoot(links, 'newer-cycle-node'), 'older-cycle-node');
    assert.equal(api.taskChatTreeRoot(links, 'temporary'), null);
    assert.equal(api.taskChatTreeRoot(links, 'other-task'), null);
    assert.equal(api.taskChatTreeRoot(links, 'mapped'), 'mapped');
    assert.equal(api.taskChatTreeRoot(links, 'mapped-child'), null);
    assert.equal(api.taskChatTreeRoot(links, 'legacy-orphan'), null);
    assert.equal(api.taskChatTreeRoot(links, 'orphan-descendant'), null);
    const deletionLinks = await api.readTaskChatTree('viewer', 'task');
    assert.deepEqual([...api.taskChatTreeBranch(deletionLinks, 'legacy-orphan').keys()], ['legacy-orphan', 'orphan-descendant']);
    const branch = api.taskChatTreeBranch(links, 'root');
    assert.deepEqual([...branch.keys()].sort(), ['child', 'creation-wins', 'grandchild', 'other-owner', 'root']);
    assert.deepEqual([...api.taskChatTreeBranch(links, 'child').keys()].sort(), ['child', 'creation-wins', 'grandchild']);
    assert.deepEqual(branch.get('child'), {
      chat_id: 'child', tree_parent_chat_id: 'root', tree_has_children: true,
    });
    assert.deepEqual(branch.get('grandchild'), {
      chat_id: 'grandchild', tree_parent_chat_id: 'child', tree_has_children: false,
    });
  } finally {
    db.close();
  }
});

test('workspace Agent lineage into the same Task leaves the new Chat outside the source deletion tree', { skip: !DatabaseSync }, async () => {
  const { api, db } = fixture(true);
  try {
    db.exec(`INSERT INTO weacon_task_chats VALUES (20, 'independent', 'task', 'alice', 'agent-chat', NULL);
      INSERT INTO weacon_chat_creation_links VALUES ('independent', 'root', 'agent_workspace_mention');`);
    const links = await api.readTaskChatTree('viewer', 'task');
    assert.equal(api.taskChatTreeRoot(links, 'independent'), 'independent');
    assert.equal(api.taskChatTreeBranch(links, 'root').has('independent'), false);
  } finally { db.close(); }
});
