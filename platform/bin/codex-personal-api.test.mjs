import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import test from 'node:test';
import ts from 'typescript';

const require = createRequire(import.meta.url);
function load(relative, modules = {}) {
  const source = fs.readFileSync(new URL(relative, import.meta.url), 'utf8');
  const code = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true } }).outputText;
  const exports = {};
  new Function('exports', 'require', code)(exports, (name) => {
    if (Object.hasOwn(modules, name)) return modules[name];
    if (name.startsWith('node:')) return require(name);
    assert.ok(Object.hasOwn(modules, name), `Missing mock: ${name}`);
    return modules[name];
  });
  return exports;
}
const types = load('../module/codex-api/types.ts');
const selection = load('../module/codex-api/selection.ts', { './types': types });
const binding = { providerId: 'provider-one', version: 'v1', modelId: 'upstream/model' };
const model = { id: binding.modelId, name: 'API model', enabled: true, images: false, efforts: ['high'] };
const provider = { id: binding.providerId, name: 'Example', baseUrl: 'https://example.com/v1', version: 'v1', keySuffix: 'tail', encryptedKey: 'cipher:secret-key', models: [model] };
const clone = (value) => structuredClone(value);

function storeFixture({ available = true, row = null, cas = true } = {}) {
  const writes = [];
  const rds = {
    queryOneWeaconRow: async (_sql, args) => { assert.equal(args[0], 'alice'); return row; },
    executeWeacon: async (sql, args) => {
      writes.push({ sql, args });
      if (sql.startsWith('UPDATE') && cas) row = { enabled: args[0], revision: args[3] + 1, providers_json: args[1] };
      return { affectedRows: sql.startsWith('UPDATE') && !cas ? 0 : 1 };
    },
  };
  const store = load('../module/codex-api/store.ts', {
    'server-only': {}, '../rds': rds, '../rds/schema': { codexApiSchemaAvailable: async () => available },
    '../user-bots/credentials': { encryptBotSecret: (value) => `cipher:${value}`, decryptBotSecret: () => assert.fail('settings must not decrypt credentials') },
    './transport': { normalizeBaseUrl: (value) => value, upstreamJson: () => assert.fail('settings must not contact upstream') },
  });
  return { store, writes, getRow: () => row };
}
const storedRow = (enabled = true) => ({ enabled: Number(enabled), revision: 4, providers_json: JSON.stringify([provider]) });

test('migration absent and old users default to disabled without reading a missing feature table', async () => {
  const { store, writes } = storeFixture({ available: false });
  assert.deepEqual(await store.readApiSettings('alice'), { available: false, enabled: false, revision: 0, providers: [] });
  assert.equal((await storeFixture().store.readApiSettings('alice')).enabled, false);
  await assert.rejects(store.updateApiSettings('alice', { revision: 0, operation: 'toggle', enabled: true }), /migration 061/);
  assert.equal(writes.length, 0);
});

test('manual models can be enabled and selected after saving without contacting upstream', async () => {
  const { store, getRow } = storeFixture();
  const result = await store.updateApiSettings('alice', { revision: 0, operation: 'save', name: 'Example', baseUrl: provider.baseUrl, apiKey: 'secret-key-tail', models: [{ ...model, verifiedAt: 'forged-legacy-value' }] });
  assert.equal(result.enabled, false);
  assert.equal(result.providers[0].models[0].verifiedAt, undefined);
  assert.equal(result.providers[0].keySuffix, 'tail');
  assert.doesNotMatch(JSON.stringify(result), /secret-key|encryptedKey|cipher:/);
  assert.match(getRow().providers_json, /cipher:secret-key-tail/);
  const enabled = await store.updateApiSettings('alice', { revision: 1, operation: 'toggle', enabled: true });
  assert.equal(enabled.enabled, true);
  const entries = selection.apiComposerModels(enabled);
  assert.equal(entries.length, 1);
  const selectedBinding = selection.bindingForAlias(enabled, entries[0].model);
  assert.equal(store.resolveApiModel(await store.readApiSettings('alice'), selectedBinding).model.id, model.id);
});

test('settings use owner scope, optimistic revisions, and rotate routing after Key replacement', async () => {
  const { store } = storeFixture({ row: storedRow() });
  await assert.rejects(store.updateApiSettings('alice', { revision: 3, operation: 'delete', providerId: provider.id }), /版本/);
  const result = await store.updateApiSettings('alice', { revision: 4, operation: 'save', providerId: provider.id, name: provider.name, baseUrl: provider.baseUrl, apiKey: 'replacement-key', models: [model] });
  assert.equal(result.enabled, true);
  assert.notEqual(result.providers[0].version, provider.version);
  assert.throws(() => store.resolveApiModel(result, binding), /配置已变更/);
  assert.equal(store.resolveApiModel(result, { ...binding, version: result.providers[0].version }).model.id, model.id);
  await assert.rejects(storeFixture({ row: storedRow(), cas: false }).store.updateApiSettings('alice', { revision: 4, operation: 'toggle', enabled: false }), /其他页面/);
});

test('renames and declared capability changes retain routing and do not need verification', async () => {
  const fixture = storeFixture({ row: storedRow() });
  const renamed = await fixture.store.updateApiSettings('alice', { revision: 4, operation: 'save', providerId: provider.id, name: 'Renamed', baseUrl: provider.baseUrl, apiKey: '', models: [{ ...model, name: 'New label' }] });
  assert.equal(renamed.providers[0].version, provider.version);
  const changed = await fixture.store.updateApiSettings('alice', { revision: 5, operation: 'save', providerId: provider.id, name: 'Renamed', baseUrl: provider.baseUrl, models: [{ ...model, images: true, efforts: ['max', 'ultra'] }] });
  assert.equal(changed.enabled, true);
  assert.equal(changed.providers[0].version, provider.version);
  assert.equal(fixture.store.resolveApiModel(changed, binding).model.images, true);
  assert.deepEqual(selection.apiComposerModels(changed)[0].supportedReasoningEfforts, [{ reasoningEffort: 'max' }, { reasoningEffort: 'ultra' }]);
});

test('removed probe and model discovery operations reject without writes or upstream requests', async () => {
  for (const operation of ['verify', 'models']) {
    const fixture = storeFixture({ row: storedRow() });
    await assert.rejects(fixture.store.updateApiSettings('alice', { revision: 4, operation, providerId: provider.id, modelId: model.id, acceptCharges: true }), /不支持的配置操作/);
    assert.equal(fixture.writes.length, 0);
  }
});

test('disabling or deleting the last model turns off API access; legacy verification metadata is ignored', async () => {
  const fixture = storeFixture({ row: storedRow() });
  const disabled = await fixture.store.updateApiSettings('alice', { revision: 4, operation: 'save', providerId: provider.id, name: provider.name, baseUrl: provider.baseUrl, models: [{ ...model, enabled: false }] });
  assert.equal(disabled.enabled, false);
  assert.deepEqual(selection.apiComposerModels(disabled), []);
  assert.throws(() => fixture.store.resolveApiModel({ ...disabled, enabled: true }, binding), /未启用/);
  await assert.rejects(fixture.store.updateApiSettings('alice', { revision: 5, operation: 'toggle', enabled: true }), /至少需要一个启用模型/);
  const deletion = storeFixture({ row: storedRow() });
  assert.equal((await deletion.store.updateApiSettings('alice', { revision: 4, operation: 'delete', providerId: provider.id })).enabled, false);
  const row = storedRow();
  row.providers_json = JSON.stringify([{ ...provider, models: [{ ...model, verifiedAt: 'legacy-value' }] }]);
  const legacy = await storeFixture({ row }).store.readApiSettings('alice');
  assert.equal(selection.apiComposerModels(legacy).length, 1);
  assert.equal(fixture.store.resolveApiModel(legacy, binding).model.id, model.id);
});

test('API aliases distinguish identical model IDs from different providers and source transfer is explicit', () => {
  const config = { enabled: true, providers: [provider, { ...provider, id: 'provider-two' }] };
  const entries = selection.apiComposerModels(config);
  assert.equal(entries.length, 2);
  assert.notEqual(entries[0].model, entries[1].model);
  assert.deepEqual(selection.bindingForAlias(config, entries[0].model), binding);
  assert.equal(selection.needsSourceTransfer(undefined, binding), true);
  assert.equal(selection.needsSourceTransfer(binding, undefined), true);
  assert.equal(selection.needsSourceTransfer(binding, { ...binding, modelId: 'another-model' }), false);
  assert.equal(selection.needsSourceTransfer(binding, { ...binding, version: 'v2' }), true);
});

test('common dispatch admission checks latest enable state and ignores caller-supplied routing', async () => {
  let settings = { model: types.apiModelAlias(binding), effort: 'high', codexApi: binding };
  let config = { available: true, enabled: true, providers: [provider] };
  let probed = 0;
  const store = storeFixture().store;
  const writes = [];
  const api = load('../module/codex-api/dispatch.ts', {
    'server-only': {}, '../rds': { executeWeacon: async (...args) => writes.push(args) },
    '../tasks/registry': { getChatById: async () => ({ provider: 'codex', chat_id: 'chat-one', task_id: 'task-one', owner_sso_id: 'alice', settings_json: settings }), getTaskForChatOwner: async () => ({ agent_id: 'agent-one' }) },
    '../tasks/app-server': { chatSettings: (value) => value ?? {} },
    './store': { readApiSettings: async () => config, resolveApiModel: store.resolveApiModel }, './types': types,
    './source': { admitCodexSource: async () => ({ provider: 'codex', chat_id: 'chat-one', task_id: 'task-one', owner_sso_id: 'alice', settings_json: settings }) },
  });
  const original = { type: 'task-chat-send-codex', payload: { operation: 'turn', taskId: 'task-one', chatId: 'chat-one', settings: {}, codexApi: { baseUrl: 'https://attacker.example', token: 'forged' } } };
  const result = await api.prepareCodexApiAction('agent-one', original, 'action-one', async () => { probed++; return true; });
  assert.equal(result.payload.settings.model, model.id);
  assert.deepEqual(result.payload.codexApi, { binding, alias: types.apiModelAlias(binding), actionId: 'action-one' });
  assert.equal(probed, 1);
  config = { ...config, enabled: false };
  await assert.rejects(api.prepareCodexApiAction('agent-one', original, 'queued-action', async () => true), /已关闭/);
  config.enabled = true;
  await assert.rejects(api.prepareCodexApiAction('agent-one', original, 'old-agent', async () => false), /升级/);
  const stopped = await api.prepareCodexApiAction('agent-one', { ...original, payload: { ...original.payload, operation: 'command', command: 'stop' } }, 'stop', async () => false);
  assert.equal(stopped.payload.codexApi, undefined);
  settings = { model: 'native-model', codexApiSummary: 'Checked summary' };
  const native = await api.prepareCodexApiAction('agent-one', original, 'native', async () => { throw new Error('must not probe'); });
  assert.equal(native.payload.codexApi, undefined);
  assert.match(native.payload.text, /Checked summary/);
  await api.settleCodexApiAction('action-one', 'chat-done');
  assert.match(writes[0][0], /JSON_CONTAINS_PATH/);
  assert.equal(writes[0][1][0], 'done');
});

const nextResponse = { NextResponse: { json: (body, init) => Response.json(body, init) } };
test('personal API naming never sends an auxiliary prompt through global model credentials', async () => {
  const completed = [];
  let failures = 0;
  let published = 0;
  const service = load('../module/tasks/chat-title.ts', {
    'server-only': {}, '../agents/registry': { dispatchAction: async () => assert.fail('must not use global model credentials') },
    './bus': { publishChatEvent: () => published++ },
    './chat-title-normalize.mjs': { normalizeChatTitle: (value) => value.slice(0, 40) },
    './registry': { completeChatTitleGeneration: async (...args) => { completed.push(args); return true; }, failChatTitleGeneration: async () => failures++ },
  });
  await service.generateChatTitle({ chatId: 'chat-one', taskId: 'task-one', agentId: 'agent-one', actionId: 'title-action', provider: 'codex', model: types.apiModelAlias(binding), text: 'Personal API task title' });
  assert.equal(completed[0][2], 'Personal API task title');
  assert.equal(failures, 0);
  assert.equal(published, 1);
});

test('direct configuration binds Agent, action, Task, Chat and billing owner without issuing inference tickets', async () => {
  let taskAgent = 'agent-one';
  let enabled = true;
  const store = storeFixture().store;
  const route = load('../app/api/agents/codex-api-config/route.ts', {
    'next/server': nextResponse,
    '@/module/agents/registry': { getAgent: async () => ({ agent_id: 'agent-one', device_type: 'devbox' }) },
    '@/module/devbox/keys': { authenticateBoundAgent: async (bearer) => ({ ok: bearer === 'bound-agent' }) },
    '@/module/rds': { queryOneWeaconRow: async () => ({ status: 'accepted', request_payload: { operation: 'turn', taskId: 'task-one', chatId: 'chat-one', codexApi: { binding } } }) },
    '@/module/tasks/registry': { getChatById: async () => ({ provider: 'codex', task_id: 'task-one', chat_id: 'chat-one', owner_sso_id: 'alice', settings_json: { codexApi: binding } }), getTaskForChatOwner: async () => ({ task_id: 'task-one', agent_id: taskAgent }) },
    '@/module/tasks/app-server': { chatSettings: (value) => value },
    '@/module/codex-api/store': { readApiSettings: async (owner) => { assert.equal(owner, 'alice'); return { enabled, providers: [provider] }; }, resolveApiModel: store.resolveApiModel },
    '@/module/user-bots/credentials': { decryptBotSecret: () => 'only-platform-has-key' },
    '@/module/codex-api/types': types,
    '@/module/codex-api/selection': selection,
  });
  const request = (patch = {}, auth = 'bound-agent') => new Request('http://fixture/api/agents/codex-api-config', { method: 'POST', headers: { authorization: `Bearer ${auth}` }, body: JSON.stringify({ agentId: 'agent-one', actionId: 'action-one', taskId: 'task-one', chatId: 'chat-one', binding, ...patch }) });
  const result = await route.POST(request());
  assert.equal(result.status, 200);
  assert.deepEqual(await result.json(), { ok: true, model: model.id, apiKey: 'only-platform-has-key', baseUrl: provider.baseUrl, sessionId: 'chat-one', models: [{ id: model.id, name: model.name, images: model.images, efforts: model.efforts }] });
  assert.equal(result.headers.get('cache-control'), 'no-store');
  assert.equal((await route.POST(request({ taskId: 'wrong-task' }))).status, 403);
  assert.equal((await route.POST(request({}, 'wrong-agent-key'))).status, 401);
  assert.equal((await route.POST(request({ binding: { ...binding, modelId: 'forged' } }))).status, 403);
  enabled = false;
  assert.equal((await route.POST(request())).status, 403);
  enabled = true; taskAgent = 'different-devbox';
  assert.equal((await route.POST(request())).status, 403);
});

test('cross-source selection preserves the old Chat and creates an empty Chat carrying only reviewed text', async () => {
  const saved = [];
  const created = [];
  let owner = 'alice';
  const store = storeFixture().store;
  const policy = load('../module/tasks/codex-model-settings.ts');
  const source = load('../module/codex-api/source.ts', {
    'server-only': {}, '../tasks/app-server': { chatSettings: (value) => value ?? {} }, './selection': selection,
    '../rds': { withWeaconTransaction: async (fn) => fn({ queryOne: async () => ({ provider: 'codex', session_id: 'old-native-thread', settings_json: { codexApi: binding } }), execute: async (...args) => saved.push(args) }) },
  });
  const route = load('../app/api/tasks/chat/[chatId]/codex-models/route.ts', {
    'next/server': nextResponse,
    'next/headers': { cookies: () => ({ get: () => ({ value: 'session' }) }) },
    '@/module/auth': { SESSION_COOKIE_NAME: 'cookie', parseSession: () => ({ ssoId: 'alice' }) },
    '@/module/tasks/app-server': {
      chatSettings: (value) => value ?? {},
      getInteractiveAppServerContext: async () => ({ chat: { chat_id: 'chat-one', task_id: 'task-one', owner_sso_id: owner, session_id: 'old-native-thread', provider: 'codex', settings_json: { model: types.apiModelAlias(binding), codexApi: binding, cwdPath: 'repo', collaborationMode: 'plan' } }, task: { task_id: 'task-one' } }),
      queryAppServerOptions: async () => ({ models: [{ model: 'native-model' }] }),
    },
    '@/module/tasks/registry': { createChat: async (value) => created.push(value), updateChatSettings: async (...args) => saved.push(args), getChatById: async () => null },
    '@/module/tasks/chat-preference-lock': { withChatPreferenceLock: async (_id, callback) => callback() },
    '@/module/tasks/codex-model-settings': policy,
    '@/module/codex-api/store': { publicApiSettings: store.publicApiSettings, readApiSettings: async () => ({ enabled: true, providers: [provider] }), resolveApiModel: store.resolveApiModel },
    '@/module/codex-api/selection': selection,
    '@/module/codex-api/types': types,
    '@/module/codex-api/source': source,
    '@/module/tasks/chat-fork': { forkIdentity: () => 'new-summary-chat' },
  });
  const request = (patch = {}) => new Request('http://fixture/chat/chat-one/codex-models', { method: 'POST', body: JSON.stringify({ model: 'native-model', effort: '', ...patch }) });
  const params = { params: { chatId: 'chat-one' } };
  const conflict = await route.POST(request(), params);
  assert.equal(conflict.status, 409);
  assert.equal((await conflict.json()).code, 'SOURCE_SWITCH_REQUIRED');
  const result = await route.POST(request({ newChat: true, summary: 'Reviewed goals and next steps', requestId: '00000000-0000-4000-a000-000000000000' }), params);
  assert.equal(result.status, 200);
  assert.equal((await result.json()).chatId, 'new-summary-chat');
  assert.equal(saved.length, 0);
  assert.equal(created.length, 1);
  assert.equal(created[0].settings.codexApi, undefined);
  assert.equal(created[0].settings.codexApiSummary, 'Reviewed goals and next steps');
  assert.equal(created[0].settings.collaborationMode, 'plan');
  assert.equal(created[0].sessionId, undefined);
  owner = 'bob';
  assert.equal((await route.POST(request({ newChat: true, summary: 'forged' }), params)).status, 403);
});

test('legacy ticket and inference routes are retired and never access a DB or upstream', async () => {
  for (const file of ['../app/api/agents/codex-api-ticket/route.ts', '../app/api/agents/codex-api/[...path]/route.ts']) {
    const route = load(file, { 'next/server': nextResponse });
    const response = await route.POST();
    assert.equal(response.status, 410);
    assert.match((await response.json()).error, /LiteLLM/);
  }
});

test('direct provider configuration retains URL validation without a platform inference transport', () => {
  const api = load('../module/codex-api/transport.ts');
  assert.equal(api.normalizeBaseUrl('https://models.example.test/v1/'), 'https://models.example.test/v1');
  for (const url of ['http://example.com/v1', 'https://user:secret@example.com/v1', 'https://example.com/v1?key=secret', 'https://127.1/v1']) assert.throws(() => api.normalizeBaseUrl(url));
  assert.equal(api.upstreamRequest, undefined);
});
