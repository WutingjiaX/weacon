import * as chatMentions from '../app/lib/chatMentions.mjs';
import * as sessionConsistency from '../module/tasks/session-consistency.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import crypto from 'node:crypto';
import test from 'node:test';
import ts from 'typescript';

function load(file, modules = {}) {
  const source = fs.readFileSync(new URL('../' + file, import.meta.url), 'utf8');
  const compiled = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  modules['./subagent-injection-control'] ??= { dispatchSubagentResult: (_id, dispatch) => dispatch() };
  modules['@/module/tasks/subagent-injection-control'] ??= { captureSubagentInjectionPause: (_id, value) => value, dispatchUserTurn: (_id, dispatch) => dispatch() };
  modules['@/module/tasks/chat-request-identity'] ??= { chatRequestIdentity: (_request, browserIdentity) => browserIdentity(), chatRequestOrchestrator: async () => undefined, chatRequestCanAuthorizeOwnerTurn: () => false, chatRequestSource: () => 'web', chatRequestOrigin: () => undefined };
  modules['@/module/tasks/chat-message-origin'] ??= { resolveMessageOrigins: async () => new Map() };
  modules['@/module/tasks/chat-message-attributions'] ??= { recordMessageAttribution: async () => {}, attributeChatEvents: async (_chatId, events) => events, messageActor: async () => undefined };
  modules['./chat-message-attributions'] ??= modules['@/module/tasks/chat-message-attributions'];
  const exports = {};
  new Function('exports', 'require', compiled)(exports, (name) => modules[name] ?? {});
  return exports;
}

function gate() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

function fixture(provider) {
  let settings = { model: 'model-a', effort: 'low', collaborationMode: 'plan', ...(provider === 'traex' ? { modelProviderId: 'provider-a' } : {}) };
  let sessionId = null;
  const task = { task_id: 'task', agent_id: 'agent' };
  const chatId = crypto.randomUUID();
  const chat = () => ({
    chat_id: chatId, task_id: 'task', owner_sso_id: 'owner', provider,
    title: 'Existing title', session_id: sessionId, viewer_access: 'owner',
    settings_json: JSON.stringify(settings),
  });
  const registry = {
    getChatForOperator: async () => chat(),
    getChatById: async () => chat(),
    getTaskForChatOwner: async () => task,
    getTaskRequirementPrompt: async () => null,
    updateChatSettings: async (_owner, _chat, next) => { settings = structuredClone(next); },
    updateChatSession: async (_chat, id) => { sessionId = id; },
    reserveChatSession: async (_chat, id) => {
      if (sessionId) return false;
      sessionId = id;
      return true;
    },
    touchChatUserMessage: async () => {},
  };
  const lock = load('module/tasks/chat-preference-lock.ts');
  const context = async () => ({ chat: chat(), task });
  const models = [
    { id: 'model-a', model: 'model-a', modelProviderId: 'provider-a', supportedReasoningEfforts: [{ reasoningEffort: 'low' }] },
    { id: 'model-b', model: 'model-b', modelProviderId: 'provider-b', supportedReasoningEfforts: [{ reasoningEffort: 'high' }] },
  ];
  const appServer = {
    chatSettings: (value) => typeof value === 'string' ? JSON.parse(value) : value ?? {},
    getInteractiveAppServerContext: context,
    queryAppServerOptions: async () => ({ models, skills: [], chat: chat(), resourceKinds: [] }),
  };
  const workingDirectory = load('module/tasks/chat-working-directory-settings.ts', {
    './registry': registry, './app-server': appServer, './chat-preference-lock': lock,
  });
  const noop = async () => {};
  const modules = {
    'node:crypto': crypto,
    '@/app/lib/chatMentions.mjs': chatMentions,
    'next/server': { NextResponse: { json: (body, init) => ({ ...body, httpStatus: init?.status ?? 200 }) } },
    'next/headers': { cookies: () => ({ get: () => ({ value: 'test-session' }) }) },
    '@/module/auth': { SESSION_COOKIE_NAME: 'session', parseSession: () => ({ ssoId: 'owner' }) },
    '@/module/agents/access': { DevboxAccessError: class extends Error {}, requireDevboxUse: noop },
    '@/module/tasks/registry': registry,
    '@/module/tasks/subagent-policy': { prepareSubagentTurn: async () => false },
    '@/module/tasks/app-server': appServer,
    '@/module/tasks/claude': { getInteractiveChatContext: context },
    '@/module/tasks/chat-preference-lock': lock,
    '@/module/tasks/chat-working-directory-settings': workingDirectory,
    '@/module/tasks/session-consistency.mjs': sessionConsistency,
    '@/module/tasks/codex-model-settings': load('module/tasks/codex-model-settings.ts'),
    '@/module/tasks/traex-model-settings': load('module/tasks/traex-model-settings.ts'),
    '@/module/tasks/providers': { isAppServerProvider: () => true, providerAction: () => 'task-chat-send-' + provider },
    '@/module/tasks/setup-readiness': { blockingSetupFailure: () => null },
    '@/module/tasks/chat-context-prompt': { buildWeaconChatContextSystemPrompt: () => 'context' },
    '@/module/tasks/resources': { resolveReadyResources: async () => [], markResourcesUsed: noop },
    '@/module/analytics/events': {
      analyticsEventId: () => 'event', recordAnalyticsBestEffort: noop,
      markAnalyticsEventSucceededBestEffort: noop, deleteAnalyticsEventBestEffort: noop,
    },
    '@/app/tasks-composer-options': { CODEX_COMPOSER_COMMANDS: [], TRAEX_COMPOSER_COMMANDS: [], PI_COMPOSER_COMMANDS: [], DSH_COMPOSER_COMMANDS: [] },
  };
  const command = load('app/api/tasks/chat/[chatId]/command/route.ts', modules);
  const composer = load('app/api/tasks/chat/[chatId]/composer/route.ts', modules);
  const changeModel = () => command.POST(new Request('http://test/command', {
    method: 'POST', body: JSON.stringify({ command: 'model', args: { model: 'model-b', effort: 'high' } }),
  }), { params: { chatId } });
  return { modules, appServer, changeModel, composer, chatId, settings: () => settings };
}

for (const provider of ['codex', 'traex', 'dsh']) {
  test(provider + ': first-send completion preserves a model saved while dispatch was pending', async () => {
    const f = fixture(provider);
    const entered = gate();
    const dispatchGate = gate();
    let dispatchedSettings;
    f.modules['@/module/agents/registry'] = { dispatchAction: async (_agent, action) => {
      dispatchedSettings = action.payload.settings;
      entered.resolve();
      await dispatchGate.promise;
      return { ok: true, status: 200, actionId: 'action', body: { result: { sessionId: 'thread' } } };
    } };
    const send = load('app/api/tasks/chat/send/route.ts', f.modules);
    const sending = send.POST(new Request('http://test/send', {
      method: 'POST', body: JSON.stringify({ chatId: f.chatId, text: 'hello', cwdPath: 'repo' }),
    }));
    await entered.promise;
    assert.equal((await f.changeModel()).ok, true);
    assert.equal(f.settings().model, 'model-b');
    dispatchGate.resolve();
    assert.equal((await sending).ok, true);
    assert.equal(dispatchedSettings.model, 'model-a', 'the already dispatched turn retains its selection');
    if (provider === 'traex') assert.equal(dispatchedSettings.modelProviderId, 'provider-a');
    assert.deepEqual(f.settings(), {
      model: 'model-b', effort: 'high', collaborationMode: 'plan', cwdPath: 'repo', cwdRepo: undefined,
      ...(provider === 'traex' ? { modelProviderId: 'provider-b' } : {}),
    });
  });

  test(provider + ': reload during a pending save waits and returns the committed settings', async () => {
    const f = fixture(provider);
    const entered = gate();
    const saveGate = gate();
    const optionsRead = gate();
    const query = f.appServer.queryAppServerOptions;
    let calls = 0;
    f.appServer.queryAppServerOptions = async () => {
      if (++calls === 1) { entered.resolve(); await saveGate.promise; }
      else optionsRead.resolve();
      return query();
    };
    const saving = f.changeModel();
    await entered.promise;
    let returned = false;
    const reading = f.composer.GET(new Request('http://test/composer'), { params: { chatId: f.chatId } })
      .then((result) => { returned = true; return result; });
    await optionsRead.promise;
    await Promise.resolve();
    assert.equal(returned, false, 'composer must not return a pre-save snapshot');
    saveGate.resolve();
    assert.equal((await saving).ok, true);
    const result = await reading;
    assert.equal(result.settings.model, 'model-b');
    assert.equal(result.settings.effort, 'high');
    if (provider === 'traex') assert.equal(result.settings.modelProviderId, 'provider-b');
    assert.equal(result.settings.collaborationMode, 'plan');
  });
}
