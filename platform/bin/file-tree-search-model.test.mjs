import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import ts from 'typescript';
const source = fs.readFileSync(new URL('../app/components/fileTreeSearchModel.ts', import.meta.url), 'utf8');
const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } }).outputText;
const { mergeSearchTree, mergeDirectoryChildren, refreshDirectoryNodes, findTreeNode, ancestorPaths, descendantMatchCounts, searchEntriesAtScope, mergeSearchEntries } = await import(`data:text/javascript;base64,${Buffer.from(compiled).toString('base64')}`);
const node = (path, children, match = false) => ({ path, name: path.split('/').at(-1), fileType: children ? 'directory' : 'file', children, match });

test('highlight overlay preserves normal siblings and merges deep search ancestors without mutating input', () => {
  const normal = [node('src', [node('src/a.ts')]), node('README.md')];
  const matches = [node('src', [node('src/deep', [node('src/deep/b.ts', undefined, true)])])];
  const result = mergeSearchTree(normal, matches);
  assert.equal(result.length, 2);
  assert.equal(result[0].children.length, 2);
  assert.equal(result[0].children[0].children[0].match, true);
  assert.equal(normal[0].children.length, 1);
});

test('ancestor counts count direct matches only, including files and directory matches', () => {
  assert.deepEqual(ancestorPaths('repo/src/file.ts'), ['repo', 'repo/src']);
  const counts = descendantMatchCounts([{path:'repo',match:false},{path:'repo/src',match:true},{path:'repo/src/file.ts',match:true}]);
  assert.equal(counts.get('repo'), 2);
  assert.equal(counts.get('repo/src'), 1);
  assert.equal(counts.get('repo/src/file.ts'), undefined);
});

test('scope prefix is restored once with every missing ancestor', () => {
  const result = searchEntriesAtScope([{path:'tasks/t/worktree/repo/src/a.ts',relativePath:'a.ts',name:'a.ts',type:'file',match:true}], 'repo/src');
  assert.deepEqual(result.map(entry=>entry.path), ['repo','repo/src','repo/src/a.ts']);
  assert.equal(result.at(-1).match, true);
  assert.equal(result[0].match, false);
});

test('later-page synthetic ancestors cannot erase earlier direct matches', () => {
  const first = searchEntriesAtScope([{path:'',relativePath:'src',name:'src',type:'directory',match:true}], 'repo');
  const second = searchEntriesAtScope([{path:'',relativePath:'src/file.ts',name:'file.ts',type:'file',match:true}], 'repo');
  const merged = mergeSearchEntries(first,second);
  assert.equal(merged.find(entry=>entry.path==='repo/src').match,true);
  assert.equal(merged.filter(entry=>entry.match).length,2);
});

test('directory reads preserve deep matches and descendants added while the read was pending', () => {
  const latest = [node('Task', [node('Task/nested', [node('Task/nested/TaskFile.ts', undefined, true)])], true)];
  const loaded = [node('Task/nested', []), node('Task/other.ts')];
  const result = mergeDirectoryChildren(latest, 'Task', loaded);
  assert.equal(findTreeNode(result, 'Task/nested/TaskFile.ts').match, true);
  assert.equal(findTreeNode(result, 'Task').match, true);
  assert.ok(findTreeNode(result, 'Task/other.ts'));
  assert.equal(latest[0].children.length, 1);
});

test('keyboard lookup resolves the current full node, including nonmatching browsing context', () => {
  const tree = [node('Task', [node('Task/other.ts'), node('Task/TaskFile.ts', undefined, true)], true)];
  assert.equal(findTreeNode(tree, 'Task').children.length, 2);
  assert.equal(findTreeNode(tree, 'Task/other.ts').path, 'Task/other.ts');
  assert.equal(findTreeNode(tree, 'missing'), undefined);
});

test('refreshing one directory drops deleted entries and preserves surviving loaded descendants and siblings', () => {
  const nested = node('repo/keep', [node('repo/keep/file.txt')]);
  const sibling = node('other', [node('other/loaded.txt')]);
  const tree = [node('repo', [node('repo/deleted'), nested]), sibling];
  const refreshed = refreshDirectoryNodes(tree, 'repo', [node('repo/keep', []), node('repo/new.txt')]);
  assert.equal(findTreeNode(refreshed, 'repo/deleted'), undefined);
  assert.ok(findTreeNode(refreshed, 'repo/new.txt'));
  assert.strictEqual(findTreeNode(refreshed, 'repo/keep').children, nested.children);
  assert.strictEqual(refreshed[1], sibling);
  assert.ok(findTreeNode(tree, 'repo/deleted'));
  const root = refreshDirectoryNodes(tree, '', [node('repo', [])]);
  assert.equal(root.length, 1);
  assert.strictEqual(root[0].children, tree[0].children);
});
