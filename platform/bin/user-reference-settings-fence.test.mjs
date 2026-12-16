import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import test from 'node:test';
import ts from 'typescript';

function load(file, modules = {}) {
  const source = fs.readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
  const code = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const exports = {};
  new Function('exports', 'require', code)(exports, (name) => modules[name] ?? {});
  return exports;
}

function mergePatch(target, patch) {
  const next = { ...target };
  for (const [key, value] of Object.entries(patch)) {
    if (value === null) delete next[key];
    else if (typeof value === 'object' && !Array.isArray(value)) next[key] = mergePatch(next[key] ?? {}, value);
    else next[key] = value;
  }
  return next;
}

function fixture(initial = {}) {
  let settings = { model: 'before', collaborationMode: 'default',
    subagentFullAccess: false, subagentPermissionAt: 'latest', chatStatusLifecycle: { actionId: 'latest' }, ...initial };
  const saved = [];
  let cleanups = 0;
  const execute = async (sql, args) => {
    if (sql.includes('JSON_SET(')) {
      assert.match(sql, /'\$\.userReferencesDeleting', true/);
      settings.userReferencesDeleting = true;
      settings.userReferenceDeletionAttempts = JSON.parse(args[0]);
    } else {
      assert.match(sql, /settings_json = JSON_MERGE_PATCH\(/);
      const serverPatch = {};
      // Evaluate the conditional API projection before the unconditional
      // server fields. Native chats must still accept model/effort updates.
      const conditional = /IF\(JSON_TYPE\(JSON_EXTRACT\(settings_json, '\$\.(\w+)'\)\) = 'OBJECT',\s*(JSON_OBJECT\([\s\S]*?\)), JSON_OBJECT\(\)\)/;
      assert.match(sql, conditional);
      const projectedSql = sql.replace(conditional, (_all, field, projection) =>
        settings[field] && typeof settings[field] === 'object' && !Array.isArray(settings[field]) ? projection : 'JSON_OBJECT()');
      // Interpret the real SQL projection rather than hardcoding protected fields.
      for (const [, field, source] of projectedSql.matchAll(/'(\w+)', JSON_EXTRACT\(settings_json, '\$\.(\w+)'\)/g)) {
        serverPatch[field] = structuredClone(settings[source] ?? null);
      }
      settings = mergePatch(JSON.parse(args[0]), serverPatch);
      saved.push(structuredClone(settings));
    }
    return { affectedRows: 1 };
  };
  const transaction = { execute, queryOne: async () => ({ settings_json: JSON.stringify(settings) }) };
  const rds = { executeWeacon: execute, withWeaconTransaction: (fn) => fn(transaction) };
  const registry = load('module/tasks/registry.ts', {
    '../rds': rds, './session-state-store.mjs': { createSessionStateStore: () => ({}) },
  });
  const lifecycle = load('module/tasks/user-session-reference-lifecycle.ts', {
    'node:crypto': crypto,
    '../rds': rds, '../rds/schema': { userSessionReferenceSchemaAvailable: async () => true },
    './user-session-reference-store': { scheduleUserSessionReferenceCleanup: async () => { cleanups++; } },
  });
  return { registry, lifecycle, saved, settings: () => structuredClone(settings), cleanups: () => cleanups };
}

for (const writer of ['owner', 'by-id']) {
  test(`${writer}: stale model, plan and send snapshots cannot clear a concurrent deletion fence`, async () => {
    const f = fixture();
    const stale = f.settings();
    await f.lifecycle.beginUserReferenceChatDeletion('chat');
    const attempts = f.settings().userReferenceDeletionAttempts;
    assert.equal(f.cleanups(), 1);
    const save = (settings) => writer === 'owner'
      ? f.registry.updateChatSettings('owner', 'chat', settings)
      : f.registry.updateChatSettingsById('chat', settings);
    await Promise.all([
      save({ ...stale, model: 'after' }),
      save({ ...stale, collaborationMode: 'plan' }),
      save({ ...stale, cwdPath: 'repo', cwdRepo: 'repo', userReferencesDeleting: false, userReferenceDeletionAttempts: [] }),
    ]);
    assert.equal(f.saved.length, 3);
    for (const settings of f.saved) {
      assert.equal(settings.userReferencesDeleting, true);
      assert.deepEqual(settings.userReferenceDeletionAttempts, attempts);
      assert.equal(settings.subagentFullAccess, false);
      assert.equal(settings.subagentPermissionAt, 'latest');
      assert.deepEqual(settings.chatStatusLifecycle, { actionId: 'latest' });
    }
    assert.equal(f.settings().userReferencesDeleting, true);
    assert.equal(f.settings().cwdPath, 'repo');
  });

  test(`${writer}: composer input cannot create the server-owned deletion fence`, async () => {
    const f = fixture();
    const snapshot = { ...f.settings(), model: 'after', userReferencesDeleting: true, userReferenceDeletionAttempts: ['spoofed'],
      chatTreeDeleting: { id: 'forged', expiresAt: Date.now() + 60_000 } };
    if (writer === 'owner') await f.registry.updateChatSettings('owner', 'chat', snapshot);
    else await f.registry.updateChatSettingsById('chat', snapshot);
    assert.equal(Object.hasOwn(f.settings(), 'userReferencesDeleting'), false);
    assert.equal(Object.hasOwn(f.settings(), 'userReferenceDeletionAttempts'), false);
    assert.equal(Object.hasOwn(f.settings(), 'chatTreeDeleting'), false);
    assert.equal(f.settings().model, 'after');
  });

  test(`${writer}: a stale composer snapshot cannot replace the active branch deletion lease`, async () => {
    const lease = { id: 'actual', expiresAt: Date.now() + 60_000 };
    const f = fixture({ chatTreeDeleting: lease });
    const snapshot = { model: 'after', chatTreeDeleting: { id: 'forged', expiresAt: 0 } };
    if (writer === 'owner') await f.registry.updateChatSettings('owner', 'chat', snapshot);
    else await f.registry.updateChatSettingsById('chat', snapshot);
    assert.deepEqual(f.settings().chatTreeDeleting, lease);
    assert.equal(f.settings().model, 'after');
  });

  test(`${writer}: stale background writes retain the selected API source, model and effort`, async () => {
    const binding = { providerId: 'provider', version: 'v1', modelId: 'model-one' };
    const f = fixture({ model: 'weacon-api:provider:model-one', effort: 'high', codexApi: binding, codexSourceLocked: true });
    const stale = { model: 'native-model', effort: 'ultra', collaborationMode: 'plan', codexSourceLocked: false };
    if (writer === 'owner') await f.registry.updateChatSettings('owner', 'chat', stale);
    else await f.registry.updateChatSettingsById('chat', stale);
    assert.equal(f.settings().model, 'weacon-api:provider:model-one');
    assert.equal(f.settings().effort, 'high');
    assert.deepEqual(f.settings().codexApi, binding);
    assert.equal(f.settings().codexSourceLocked, true);
    assert.equal(f.settings().collaborationMode, 'plan');
    assert.equal(f.settings().subagentFullAccess, false);
  });

  test(`${writer}: native preferences remain editable without forging a personal source`, async () => {
    const f = fixture();
    const input = { model: 'other-native', effort: 'low', codexSourceLocked: true,
      codexApi: { providerId: 'forged', version: 'v1', modelId: 'forged' } };
    if (writer === 'owner') await f.registry.updateChatSettings('owner', 'chat', input);
    else await f.registry.updateChatSettingsById('chat', input);
    assert.equal(f.settings().model, 'other-native');
    assert.equal(f.settings().effort, 'low');
    assert.equal(f.settings().codexApi, undefined);
    assert.equal(f.settings().codexSourceLocked, undefined);
  });
}
