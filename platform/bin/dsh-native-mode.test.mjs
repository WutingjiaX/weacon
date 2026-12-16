import assert from 'node:assert/strict';
import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import ts from 'typescript';

function load(file, modules) {
  const compiled = ts.transpileModule(fs.readFileSync(new URL('../' + file, import.meta.url), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const exports = {};
  new Function('exports', 'require', compiled)(exports, name => modules[name] ?? {});
  return exports;
}
function fixture() {
  let settings = { collaborationMode: 'plan', model: 'keep-model', chatStatusLifecycle: { actionId: 'turn-one' } };
  const lock = load('module/tasks/chat-preference-lock.ts', {});
  let delayedWrite;
  const db = {
    executeWeacon: async (_sql, [mode, revision]) => { settings = { ...settings, collaborationMode: mode, dshPlanRevision: revision }; },
    withWeaconTransaction: async op => op({
      queryOne: async (_sql, scope) => scope.join(',') === 'chat,task,session,agent' ? { settings_json: JSON.stringify(settings) } : null,
      execute: async (_sql, [mode, cursor]) => {
        if (delayedWrite) await delayedWrite;
        settings = { ...settings, collaborationMode: mode, dshModeCursor: JSON.parse(cursor) };
      },
    }),
  };
  const module = load('module/tasks/native-chat-mode.ts', { '../rds': db, './chat-preference-lock': lock, 'node:crypto': { randomUUID } });
  const event = { agentId: 'agent', actionId: 'turn-one', taskId: 'task', sessionId: 'session', chatId: 'chat', mode: 'default', revision: '', seq: 5 };
  return { ...module, lock, event, settings: () => settings,
    supersede: () => { settings.chatStatusLifecycle = { actionId: 'turn-two' }; },
    delay: promise => { delayedWrite = promise; } };
}

test('native Plan exit persists before the next turn reads settings and retains unrelated preferences', async () => {
  const f = fixture();
  let release;
  f.delay(new Promise(resolve => { release = resolve; }));
  const applying = f.applyDshModeCallback(f.event);
  await new Promise(resolve => setImmediate(resolve));
  let nextSettings;
  const nextTurn = f.lock.withChatPreferenceLock('chat', async () => { nextSettings = structuredClone(f.settings()); });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(nextSettings, undefined);
  release();
  assert.equal(await applying, true); await nextTurn;
  assert.equal(nextSettings.collaborationMode, 'default');
  assert.equal(nextSettings.model, 'keep-model');
});

test('a newer explicit Plan choice fences delayed callbacks even after a plan/default/plan cycle', async () => {
  const f = fixture();
  const first = await f.saveDshPlanPreference('owner', 'chat', 'default');
  const revision = await f.saveDshPlanPreference('owner', 'chat', 'plan');
  assert.notEqual(first, revision);
  assert.equal(await f.applyDshModeCallback(f.event), false);
  assert.equal(await f.applyDshModeCallback({ ...f.event, revision: first }), false);
  assert.equal(f.settings().collaborationMode, 'plan');
  assert.equal(await f.applyDshModeCallback({ ...f.event, revision }), true);
  assert.equal(f.settings().collaborationMode, 'default');
});

test('mode sequence, action and native session scope reject stale progress and terminal replays', async () => {
  const f = fixture();
  assert.equal(await f.applyDshModeCallback(f.event), true);
  for (const patch of [{ seq: 4, mode: 'plan' }, { seq: 5 }, { taskId: 'another-task' },
    { sessionId: 'another-session' }, { agentId: 'another-agent' }, { actionId: 'old-turn' }, { revision: undefined }]) {
    assert.equal(await f.applyDshModeCallback({ ...f.event, ...patch }), false);
  }
  f.supersede();
  assert.equal(await f.applyDshModeCallback({ ...f.event, seq: 20, mode: 'plan' }), false);
  assert.equal(f.settings().collaborationMode, 'default');
});
