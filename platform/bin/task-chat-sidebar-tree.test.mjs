import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import ts from 'typescript';

const exports = {};
const source = readFileSync(new URL('../app/lib/taskChatSidebarTree.ts', import.meta.url), 'utf8');
new Function('exports', ts.transpileModule(source, { compilerOptions: {
  module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022,
} }).outputText)(exports);
const { buildTaskSidebarTree, getTaskSidebarAncestors, limitTaskSidebarRoots, mergeTaskSidebarChats } = exports;
const chat = (id, parent = null, hasChildren = false) => ({ chat_id: id, tree_parent_chat_id: parent, tree_has_children: hasChildren });
const ids = (chats) => chats.map((row) => row.chat_id);

test('root metadata survives merging only the currently listed, nonempty subtrees', () => {
  const root = { ...chat('root', null, true), title: 'polled title' };
  const empty = chat('empty');
  const child = chat('child', 'root');
  const subtrees = {
    root: [{ ...root, title: 'old title' }, child],
    removed: [chat('removed', null, true), chat('removed-child', 'removed')],
    empty: [chat('empty', null, true), chat('old-child', 'empty')],
  };
  assert.deepEqual(mergeTaskSidebarChats([root, empty], subtrees), [root, empty, child]);
  assert.deepEqual([...buildTaskSidebarTree([root, empty], {}).hasChildren], ['root']);
});

test('expanded grandchildren appear only while all ancestors are open and preserve sibling order', () => {
  const chats = [chat('other'), chat('root', null, true), chat('child-b', 'root'), chat('leaf', 'child-a'), chat('child-a', 'root')];
  const tree = buildTaskSidebarTree(chats, { root: true, 'child-a': true });
  assert.deepEqual(ids(tree.visibleChats), ['other', 'root', 'child-b', 'child-a', 'leaf']);
  assert.deepEqual(ids(tree.orderedChats), ids(tree.visibleChats));
  assert.deepEqual(getTaskSidebarAncestors(tree.parentById, 'leaf'), ['root', 'child-a']);
  assert.deepEqual(ids(buildTaskSidebarTree(chats, { 'child-a': true }).visibleChats), ['other', 'root']);
  assert.deepEqual(ids(buildTaskSidebarTree(chats, { root: true }).visibleChats), ['other', 'root', 'child-b', 'child-a']);
});

test('root pagination shows the selected roots and their complete visible branches', () => {
  const chats = [chat('root'), chat('child', 'root'), chat('grandchild', 'child'), chat('other'), chat('other-child', 'other')];
  assert.deepEqual(limitTaskSidebarRoots(chats, 1), { chats: chats.slice(0, 3), hiddenRoots: 1 });
  assert.deepEqual(limitTaskSidebarRoots(chats, 2), { chats, hiddenRoots: 0 });
  assert.deepEqual(limitTaskSidebarRoots(chats, 0), { chats: [], hiddenRoots: 2 });
});

test('promoted roots cut stale descendant branches from earlier snapshots', () => {
  const root = chat('root', null, true);
  const promoted = chat('promoted', null, true);
  const good = chat('good', 'root');
  const leaf = chat('leaf', 'promoted');
  const subtree = [root, chat('promoted', 'root', true), leaf, good, chat('unreachable', 'absent')];
  assert.deepEqual(mergeTaskSidebarChats([root, promoted], { root: subtree }), [root, promoted, good]);
  assert.deepEqual(mergeTaskSidebarChats([root, promoted], { root: subtree, promoted: [promoted, leaf] }), [root, promoted, good, leaf]);
});

test('explicit root overrides the legacy edge, with safe display for orphan and cyclic rows', () => {
  const chats = [
    { ...chat('root'), parent_chat_id: 'legacy-parent' },
    { chat_id: 'legacy-child', parent_chat_id: 'root' },
    chat('orphan', 'absent'), chat('cycle-a', 'cycle-b'), chat('cycle-b', 'cycle-a'),
  ];
  const tree = buildTaskSidebarTree(chats, { root: true, 'cycle-a': true });
  assert.deepEqual(ids(tree.visibleChats), ['root', 'legacy-child', 'orphan', 'cycle-a', 'cycle-b']);
  assert.deepEqual([...tree.parentById], [['legacy-child', 'root'], ['cycle-b', 'cycle-a']]);
  assert.deepEqual([...tree.hasChildren], ['root', 'cycle-a']);
});
