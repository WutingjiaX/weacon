import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import ts from 'typescript';

function fixture(initial = '/tasks') {
  const entries = [initial], calls = [];
  let index = 0;
  const params = () => new URL(entries[index], 'http://localhost').searchParams;
  const router = {
    push(url, options) { entries.splice(index + 1); entries.push(url); index++; calls.push({ mode: 'push', url, options }); },
    replace(url, options) { entries[index] = url; calls.push({ mode: 'replace', url, options }); },
  };
  const browser = {
    get location() { return new URL(entries[index], 'http://localhost'); },
    history: { replaceState(state, _title, url) { entries[index] = url; calls.push({ mode: 'replaceState', url, state }); } },
  };
  const exports = {};
  const source = fs.readFileSync(new URL('../app/tasks-navigation.ts', import.meta.url), 'utf8');
  const modules = { react: { useMemo: (fn) => fn(), useCallback: (fn) => fn },
    'next/navigation': { useRouter: () => router, useSearchParams: params } };
  new Function('exports', 'require', 'window', ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText)(exports, (name) => modules[name], browser);
  return { render: () => exports.useTaskNavigation(), params, calls, entries, href: () => entries[index],
    back: () => { if (index > 0) index--; }, forward: () => { if (index < entries.length - 1) index++; },
    taskChatHref: exports.taskChatHref };
}

test('Task selection writes an explicit board URL and removes stale Chat/resource commands', () => {
  const f = fixture('/tasks?task=old&chat=old-chat&boardTab=overview&resource=image&rightPanelTab=file&filter=pinned');
  f.render().selectTask('task with space');
  assert.equal(f.params().get('task'), 'task with space');
  assert.equal(f.params().get('view'), 'board');
  assert.equal(f.params().get('filter'), 'pinned');
  for (const field of ['chat', 'resource', 'rightPanelTab', 'boardTab']) assert.equal(f.params().has(field), false);
  assert.deepEqual(f.render().selection, { taskId: 'task with space', chatId: null });
  assert.equal(f.render().boardTab, 'work');
  assert.equal(f.calls[0].mode, 'replace');
  f.render().selectTask('task with space');
  assert.equal(f.calls.length, 1, 'selecting the same canonical board does not add history');
});

test('entering a Chat from a board pushes history and Back restores the same Task and Tab', () => {
  const f = fixture('/tasks?task=task&view=board&filter=pinned');
  f.render().selectBoardTab('overview');
  const boardUrl = f.href();
  assert.equal(f.params().get('boardTab'), 'overview');
  assert.equal(f.entries.length, 1, 'Tab selection updates the board entry');
  f.render().selectChat('task', 'chat');
  const chatUrl = f.href();
  assert.equal(f.calls.at(-1).mode, 'push');
  assert.deepEqual(f.render().selection, { taskId: 'task', chatId: 'chat' });
  assert.equal(f.params().has('view'), false); assert.equal(f.params().has('boardTab'), false);
  assert.deepEqual(f.calls.at(-1).options, { scroll: false });
  f.back();
  assert.equal(f.href(), boardUrl);
  assert.deepEqual(f.render().selection, { taskId: 'task', chatId: null });
  assert.equal(f.render().boardTab, 'overview');
  assert.equal(fixture(f.href()).render().boardTab, 'overview', 'refresh and pasted URLs recover the Tab');
  f.forward();
  assert.equal(f.href(), chatUrl);
  assert.deepEqual(f.render().selection, { taskId: 'task', chatId: 'chat' });
});

test('lineage navigation preserves shared links for Back, including cross-Task and same-Task hops', () => {
  const shared = '/tasks?task=shared&chat=entry&rightPanelTab=lineage';
  const f = fixture(shared);
  f.render().selectChat('shared', 'entry', 'lineage');
  assert.equal(f.calls.length, 0, 'reselecting a card only reveals its row');
  f.render().selectChat('other', 'child', 'lineage');
  f.render().selectChat('other', 'grandchild', 'lineage');
  assert.deepEqual(f.calls.map((c) => c.mode), ['push', 'push']);
  f.back();
  assert.equal(f.href(), '/tasks?task=other&chat=child');
  f.back();
  assert.equal(f.href(), shared);
  f.forward();
  assert.equal(f.href(), '/tasks?task=other&chat=child');
});

test('switching the Chat within a Task replaces browser history without navigating away', () => {
  const f = fixture('/tasks?task=task&view=board&boardTab=work&filter=pinned');
  f.render().selectChat('task', 'first');
  f.render().selectChat('task', 'second');
  assert.deepEqual(f.calls.map(({ mode }) => mode), ['push', 'replaceState']);
  assert.equal(f.calls.at(-1).state, null);
  assert.equal(f.entries.length, 2);
  assert.equal(f.params().get('chat'), 'second');
  assert.equal(f.params().get('filter'), 'pinned');
  f.back();
  assert.equal(f.params().get('view'), 'board');
  assert.equal(f.render().boardTab, 'work');
});

test('in-place Chat switching keeps the deployed path and drops the previous Chat focus', () => {
  const f = fixture('/weacon/tasks?task=workspace&chat=first&resource=image&rightPanelTab=file&filter=pinned#message=old');
  f.render().selectChat('workspace', 'second');
  assert.equal(f.href(), '/weacon/tasks?task=workspace&chat=second&filter=pinned');
  assert.equal(f.calls[0].mode, 'replaceState');
  f.render().selectChat('other-task', 'third');
  assert.equal(f.calls[1].mode, 'replace', 'changing the Task still uses the router');
});

test('legacy Task and Chat URLs remain valid and explicit board view wins over a stale Chat id', () => {
  const legacy = fixture('/tasks?task=task');
  assert.deepEqual(legacy.render().selection, { taskId: 'task', chatId: null });
  legacy.render().selectChat('task', 'chat');
  assert.equal(legacy.calls[0].mode, 'push');
  legacy.back(); assert.equal(legacy.href(), '/tasks?task=task');
  assert.deepEqual(fixture('/tasks?task=task&chat=chat').render().selection, { taskId: 'task', chatId: 'chat' });
  assert.deepEqual(fixture('/tasks?task=task&chat=stale&view=board').render().selection, { taskId: 'task', chatId: null });
  assert.deepEqual(fixture('/tasks?view=board&chat=chat').render().selection, { taskId: null, chatId: null });
  assert.equal(fixture('/tasks?task=task&view=board&boardTab=unknown').render().boardTab, 'work');
});

test('changing Tasks resets the Tab, clearing selection removes board state, and Chat links stay compatible', () => {
  const f = fixture('/tasks?task=task&view=board&boardTab=overview&filter=pinned');
  f.render().selectTask('task');
  assert.equal(f.render().boardTab, 'overview');
  f.render().selectTask('another');
  assert.equal(f.params().has('boardTab'), false);
  assert.equal(f.render().boardTab, 'work');
  f.render().clearSelection();
  assert.deepEqual(f.render().selection, { taskId: null, chatId: null });
  for (const field of ['task', 'chat', 'view', 'boardTab']) assert.equal(f.params().has(field), false);
  assert.equal(f.params().get('filter'), 'pinned');
  const count = f.calls.length; f.render().selectBoardTab('overview'); assert.equal(f.calls.length, count);
  assert.equal(f.taskChatHref('task /?', 'chat #'), '/tasks?task=task%20%2F%3F&chat=chat%20%23');
});
