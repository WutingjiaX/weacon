import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import ts from 'typescript';

const source = fs.readFileSync(new URL('../app/components/TaskRightPanel.tsx', import.meta.url), 'utf8');
const start = source.indexOf('  async function mutateFile(');
const mutation = ts.transpile(source.slice(start, source.indexOf('  const fileContextMenuItems =', start)), { target: ts.ScriptTarget.ES2022 });

// Execute the real handler with a deferred transport and mutable current selection.
function fixture(selected = 'repo/other.txt') {
  let finish;
  const state = { path: selected, loading: false, file: { ok: true }, content: 'unsaved edits', saved: 'original' };
  const env = {
    readOnly: false, taskId: 'fixture', mutationBusy: { current: false }, fileRequestRef: { current: 1 },
    currentFileRef: { current: { path: selected, loading: false } },
    message: { error: (error) => assert.fail(error) }, withBase: (value) => value,
    setFileMutating() {}, setMutationRefresh() {}, onFileSaved() {},
    setTreeMutationRefresh: () => { state.fullRefresh = true; },
    setExpandedPaths() {}, setSearchExpandedPaths() {},
    refreshDeletedDirectory: async (parent) => { state.refreshedDirectory = parent; },
    setFileLoading: (value) => { state.loading = value; },
    setSelectedPath: (value) => { state.path = value; },
    setFile: (value) => { state.file = typeof value === 'function' ? value(state.file) : value; },
    setEditorContent: (value) => { state.content = value; },
    setSavedContent: (value) => { state.saved = value; },
    openFile: async (value) => { state.path = value; state.reloaded = true; },
    fetch: () => new Promise((resolve) => { finish = () => resolve({ ok: true, json: async () => ({ ok: true }) }); }),
  };
  return {
    state, env,
    run: new Function('env', `with (env) { ${mutation}; return mutateFile; }`)(env),
    finish: () => finish(),
    select: (value, loading = false) => {
      env.fileRequestRef.current += 1;
      env.currentFileRef.current = { path: value, loading };
      state.path = value;
    },
  };
}

test('creation does not invalidate the pending read of a sibling file', async () => {
  const f = fixture('repo/current.txt');
  f.env.currentFileRef.current.loading = true;
  const pending = f.run('create', 'repo', 'new.txt');
  f.finish(); await pending;
  assert.equal(f.env.fileRequestRef.current, 1);
  assert.equal(f.state.path, 'repo/current.txt');
});

test('rename reconciles a target selected during dispatch and preserves unsaved edits', async () => {
  const f = fixture();
  const pending = f.run('rename', 'repo/target.txt', 'renamed.txt');
  f.select('repo/target.txt');
  f.finish(); await pending;
  assert.equal(f.state.path, 'repo/renamed.txt');
  assert.equal(f.state.content, 'unsaved edits');
  assert.equal(f.state.saved, 'original');
});

test('rename restarts an in-flight read using the new path', async () => {
  const f = fixture();
  const pending = f.run('rename', 'repo/target.txt', 'renamed.txt');
  f.select('repo/target.txt', true);
  f.finish(); await pending;
  assert.equal(f.state.path, 'repo/renamed.txt');
  assert.equal(f.state.reloaded, true);
});

test('directory deletion clears a descendant selected during dispatch', async () => {
  const f = fixture();
  const pending = f.run('delete', 'repo/folder');
  f.select('repo/folder/target.txt', true);
  f.finish(); await pending;
  assert.equal(f.state.path, null);
  assert.equal(f.state.file, null);
  assert.equal(f.state.content, '');
});

test('a selection moved away during dispatch is left untouched', async () => {
  const f = fixture('repo/target.txt');
  const pending = f.run('delete', 'repo/target.txt');
  f.select('repo/other.txt');
  const readId = f.env.fileRequestRef.current;
  f.finish(); await pending;
  assert.equal(f.state.path, 'repo/other.txt');
  assert.equal(f.env.fileRequestRef.current, readId);
});

test('deletion refreshes only the containing directory, including worktree root files', async () => {
  for (const [target, parent] of [['repo/src/file.txt', 'repo/src'], ['root.txt', '']]) {
    const f = fixture();
    const pending = f.run('delete', target);
    f.finish();
    await pending;
    assert.equal(f.state.refreshedDirectory, parent);
    assert.equal(f.state.fullRefresh, undefined);
    assert.equal(f.state.path, 'repo/other.txt');
  }
});

test('API path validation preserves whitespace and rejects ambiguous separators', () => {
  const route = fs.readFileSync(new URL('../app/api/tasks/[taskId]/files/route.ts', import.meta.url), 'utf8');
  const start = route.indexOf('function safeChildPath(');
  const js = ts.transpile(route.slice(start, route.indexOf('function workspacePath(', start)), { target: ts.ScriptTarget.ES2022 });
  const parse = new Function('path', `${js}; return safeChildPath;`)(path);
  assert.equal(parse('repo/report '), 'repo/report ');
  assert.equal(parse(' repo/ report '), ' repo/ report ');
  assert.throws(() => parse('repo/a\\b'));
  assert.throws(() => parse('../outside'));
});

test('observer file mutations return before transport and preserve the current content', async () => {
  const f = fixture();
  f.env.readOnly = true;
  f.env.fetch = () => assert.fail('observer must not send a file mutation');
  for (const operation of ['create', 'rename', 'delete']) await f.run(operation, 'repo/file', 'name');
  assert.equal(f.state.content, 'unsaved edits');
});
