import assert from 'node:assert/strict';
import test from 'node:test';
import { flush, gate, hookFixture, load } from './polling-fixture.mjs';

function fixture(loadRows) {
  const hooks = hookFixture();
  hooks.react.useMemo = (factory, deps) => hooks.react.useCallback(factory(), deps);
  const { useTaskChatSubtrees, TASK_CHAT_SUBTREE_POLL_MS } = hooks.load('app/lib/useTaskChatSubtrees.ts', {
    './serializedRefresh': load('app/lib/serializedRefresh.ts'),
  });
  return {
    render: (scopeKey = 'personal') => hooks.render(() => useTaskChatSubtrees({ load: loadRows, scopeKey })),
    timers: hooks.timers,
    tick: hooks.tick,
    pollInterval: TASK_CHAT_SUBTREE_POLL_MS,
    unmount: hooks.unmount,
  };
}

const chat = (chat_id, title = chat_id) => ({ chat_id, title });

test('a root expansion coalesces its initial read before the visible row starts polling', async () => {
  const response = gate(), calls = [];
  const f = fixture((taskId, rootId) => { calls.push([taskId, rootId]); return response.promise; });
  const tree = f.render();
  assert.deepEqual(calls, []);
  assert.deepEqual(tree.branchesByTask, {});
  const request = tree.loadSubtree('task', 'root');
  assert.equal(tree.loadSubtree('task', 'root'), request);
  await flush();
  assert.deepEqual(calls, [['task', 'root']]);
  assert.deepEqual(f.render().branchesByTask.task.root, { loading: true, error: null });

  const rows = [chat('root'), chat('child'), chat('grandchild')];
  response.resolve(rows);
  assert.deepEqual(await request, rows);
  assert.deepEqual(f.render().branchesByTask.task.root, { rows, loading: false, error: null });
  assert.deepEqual(await tree.loadSubtree('task', 'root'), rows);
  assert.equal(calls.length, 1);
  assert.equal(f.timers.size, 0);
  f.unmount();
});

test('polling refreshes only open branches and collapse cancels the timer and in-flight read immediately', async () => {
  const delayedPoll = gate();
  const calls = [];
  const initialRows = [chat('root'), chat('child')];
  const refreshedRows = [...initialRows, chat('new-child')];
  const f = fixture((_taskId, _rootId, signal) => {
    calls.push(signal);
    if (calls.length === 3) return delayedPoll.promise;
    return calls.length === 1 ? initialRows : refreshedRows;
  });
  const tree = f.render();
  await tree.loadSubtree('task', 'root');
  tree.startSubtreePolling('task', 'root');
  tree.startSubtreePolling('task', 'root');
  assert.equal(f.timers.size, 1);
  assert.equal([...f.timers.values()][0].interval, f.pollInterval);
  assert.equal(calls.length, 1);
  await f.tick();
  assert.deepEqual(f.render().branchesByTask.task.root.rows, refreshedRows);
  await f.tick();
  const delayedTimer = [...f.timers.values()][0].fn;
  assert.equal(calls.length, 3);
  assert.equal(f.render().branchesByTask.task.root.loading, false, 'polls keep an existing tree visible without a spinner');

  tree.stopSubtree('task', 'root');
  assert.equal(f.timers.size, 0);
  assert.equal(calls[2].aborted, true);
  await f.tick();
  assert.equal(calls.length, 3);
  tree.startSubtreePolling('task', 'root');
  delayedTimer();
  await flush();
  assert.equal(calls.length, 3, 'a timer queued before collapse cannot run against a reopened branch');
  assert.deepEqual(await tree.loadSubtree('task', 'root', { fresh: true }), refreshedRows);
  delayedPoll.resolve([chat('stale-response')]);
  await flush();
  assert.deepEqual(f.render().branchesByTask.task.root.rows, refreshedRows);
  f.unmount();
  assert.equal(f.timers.size, 0);
});

test('a post-write refresh discards the older reply and preserves local edits during the new read', async () => {
  const old = gate(), fresh = gate(), calls = [];
  const f = fixture((_taskId, _rootId, signal) => {
    calls.push(signal);
    return calls.length === 1 ? old.promise : fresh.promise;
  });
  const tree = f.render();
  const stale = tree.loadSubtree('task', 'root');
  await flush();
  const current = tree.loadSubtree('task', 'root', { fresh: true });
  assert.equal(tree.loadSubtree('task', 'root', { fresh: true }), current);
  assert.equal(tree.loadSubtree('task', 'root'), current);
  assert.equal(calls[0].aborted, true);
  old.resolve([chat('root'), chat('deleted')]);
  assert.equal(await stale, undefined);
  await flush();
  assert.equal(calls.length, 2);
  tree.updateChat('child', (row) => ({ ...row, title: 'renamed' }));
  fresh.resolve([chat('root'), chat('child')]);
  const rows = [chat('root'), chat('child', 'renamed')];
  assert.deepEqual(await current, rows);
  assert.deepEqual(f.render().branchesByTask.task.root.rows, rows);
  f.unmount();
});

test('retry recovers a failed branch and discarding or changing scope prevents stale publication', async () => {
  const old = gate(), calls = [];
  const f = fixture(async (_taskId, _rootId, signal) => {
    calls.push(signal);
    if (calls.length === 1) throw new Error('temporary failure');
    if (calls.length === 3 || calls.length === 4) return old.promise;
    return [chat('root')];
  });
  const personal = f.render();
  await assert.rejects(personal.loadSubtree('task', 'root'), /temporary failure/);
  assert.equal(f.render().branchesByTask.task.root.error, 'temporary failure');
  assert.deepEqual(await personal.loadSubtree('task', 'root'), [chat('root')]);
  const discarded = personal.loadSubtree('task', 'root', { fresh: true });
  await flush();
  personal.discardSubtree('task', 'root');
  assert.equal(calls[2].aborted, true);
  assert.equal(f.render().branchesByTask.task.root, undefined);
  const cancelled = personal.loadSubtree('task', 'root');
  await flush();
  const team = f.render('team');
  assert.equal(calls[3].aborted, true);
  assert.deepEqual(team.branchesByTask, {});
  old.resolve([chat('old-root')]);
  assert.equal(await discarded, undefined);
  assert.equal(await cancelled, undefined);
  assert.equal(await personal.loadSubtree('task', 'root'), undefined);
  assert.deepEqual(await team.loadSubtree('task', 'root'), [chat('root')]);
  f.unmount();
  assert.equal(await team.loadSubtree('task', 'root'), undefined);
});
