import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import test from 'node:test';
import ts from 'typescript';

const source = fs.readFileSync(new URL('../app/scheduled-tasks-view.tsx', import.meta.url), 'utf8');
const ast = ts.createSourceFile('view.tsx', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
let triggerSource;
const helpers = [];
function visit(node) {
  if (ts.isFunctionDeclaration(node) && ['reconcileTriggerRequest', 'triggerResultMessage'].includes(node.name?.getText(ast))) helpers.push(node.getText(ast));
  if (ts.isVariableDeclaration(node) && node.name.getText(ast) === 'trigger') triggerSource = node.initializer.getText(ast);
  ts.forEachChild(node, visit);
}
visit(ast);
assert(triggerSource);
const code = ts.transpileModule(helpers.join('\n') + '\nconst trigger = ' + triggerSource, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;

function fixture(options = {}) {
  const calls = [], notifications = [], displayed = [];
  const refs = { current: null };
  const selectedIdRef = { current: 'schedule' };
  const busy = { current: false };
  const savedForm = { current: 'initial saved config' };
  let failed = Boolean(options.failFirst);
  const bindings = {
    selected: { schedule_id: 'schedule' }, dirty: Boolean(options.dirty),
    triggerBusy: busy, triggerRequest: refs, selectedIdRef, savedForm, crypto,
    setTriggering: () => {}, setRuns: (runs) => displayed.push(runs),
    message: { warning: (text) => notifications.push(['warning', text]), success: (text) => notifications.push(['success', text]), error: (text) => notifications.push(['error', text]) },
    api: async (path, init) => {
      calls.push({ path, init });
      await options.wait;
      if (failed) { failed = false; throw new Error('connection lost'); }
      if (init) return { runId: 'run', status: options.status ?? 'queued' };
      if (options.historyFailure) throw new Error('history unavailable');
      return { runs: [{ run_id: 'run' }] };
    },
  };
  const trigger = new Function(...Object.keys(bindings), code + '\nreturn { trigger, reconcileTriggerRequest };')(...Object.values(bindings));
  return { ...trigger, calls, notifications, displayed, selectedIdRef, refs, busy, savedForm };
}

test('unsaved configuration blocks a manual trigger and asks the user to save', async () => {
  const f = fixture({ dirty: true });
  await f.trigger();
  assert.deepEqual(f.calls, []);
  assert.match(f.notifications[0][1], /先保存/);
});

test('retry after an uncertain submission reuses the original request identity', async () => {
  const f = fixture({ failFirst: true });
  await f.trigger();
  assert.equal(f.notifications[0][0], 'error');
  const original = JSON.parse(f.calls[0].init.body).requestId;
  await f.trigger();
  assert.equal(JSON.parse(f.calls[1].init.body).requestId, original);
  assert.deepEqual(Object.keys(JSON.parse(f.calls[1].init.body)), ['requestId']);
  assert.equal(f.calls[1].path, '/api/scheduled-tasks/schedule/trigger');
  assert.equal(f.refs.current, null);
  assert.equal(f.displayed.length, 1);
});

test('double clicking cannot duplicate a submission; late history cannot overwrite another selection', async () => {
  let unblock;
  const f = fixture({ wait: new Promise((resolve) => { unblock = resolve; }) });
  const first = f.trigger();
  await f.trigger();
  assert.equal(f.calls.length, 1);
  f.selectedIdRef.current = 'different-schedule';
  unblock();
  await first;
  assert.equal(f.calls.filter((call) => call.init).length, 1);
  assert.equal(f.displayed.length, 0);
  assert.equal(f.busy.current, false);
});

test('a failed history refresh does not turn an accepted trigger into an error', async () => {
  const f = fixture({ historyFailure: true });
  await f.trigger();
  assert.equal(f.notifications.length, 1);
  assert.equal(f.notifications[0][0], 'success');
  assert.equal(f.displayed.length, 0);
});

test('a new saved configuration creates a new trigger identity after a lost response', async () => {
  const f = fixture({ failFirst: true });
  await f.trigger();
  const previous = JSON.parse(f.calls[0].init.body).requestId;
  f.savedForm.current = 'new saved config';
  await f.trigger();
  assert.notEqual(JSON.parse(f.calls[1].init.body).requestId, previous);
});

test('history confirmation clears a pending identity so the next click is a new run', async () => {
  const f = fixture({ failFirst: true });
  await f.trigger();
  const pending = f.refs.current;
  assert.equal(f.reconcileTriggerRequest(pending, [{ trigger_request_id: 'unrelated' }]), pending);
  f.refs.current = f.reconcileTriggerRequest(pending, [{ trigger_request_id: pending.requestId, status: 'succeeded' }]);
  assert.equal(f.refs.current, null);
  await f.trigger();
  assert.notEqual(JSON.parse(f.calls[1].init.body).requestId, pending.requestId);
});

test('a recovered terminal or uncertain run is displayed truthfully', async () => {
  for (const [status, expected, level] of [
    ['succeeded', /已完成/, 'success'], ['failed', /已失败/, 'warning'], ['unknown', /待确认/, 'warning'],
  ]) {
    const f = fixture({ status });
    await f.trigger();
    assert.equal(f.notifications[0][0], level);
    assert.match(f.notifications[0][1], expected);
    assert.doesNotMatch(f.notifications[0][1], /已提交执行/);
  }
});
