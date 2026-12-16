import assert from 'node:assert/strict';
import fs from 'node:fs';
import crypto from 'node:crypto';
import test from 'node:test';
import ts from 'typescript';

function load(file, modules) {
  const compiled = ts.transpileModule(fs.readFileSync(new URL('../' + file, import.meta.url), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  modules['./subagent-injection-control'] ??= { dispatchSubagentResult: (_id, dispatch) => dispatch() };
  modules['@/module/tasks/subagent-injection-control'] ??= { captureSubagentInjectionPause: (_id, value) => value, dispatchUserTurn: (_id, dispatch) => dispatch() };
  const exports = {};
  new Function('exports', 'require', compiled)(exports, (name) => modules[name] ?? {});
  return exports;
}

function harness() {
  const mainId = crypto.randomUUID();
  const row = { subagent_chat_id: 'codex-child', main_chat_id: mainId, status: 'dispatched', answer: null, injected: 0, label: '检查' };
  const state = { row, accept: false, failWrite: false, actions: [], writes: 0, draining: Promise.resolve() };
  const store = {
    getSubagentRunByChatId: async () => ({ ...row }),
    updateSubagentSession: async () => assert.fail('startup failure has no child native session'),
    markSubagentRunFailed: async (_id, answer) => {
      if (state.failWrite) throw new Error('DB unavailable');
      state.writes++;
      if (row.status === 'dispatched') Object.assign(row, { status: 'failed', answer });
    },
    markSubagentRunDone: async () => assert.fail('failure must stay failed'),
    listPendingInjections: async () => !row.injected && row.status === 'failed' && row.answer ? [{ ...row }] : [],
    markSubagentRunInjected: async () => { row.injected = 1; },
  };
  state.newInjector = () => load('module/tasks/subagent-inject.ts', {
    'node:crypto': crypto,
    '../agents/registry': {
      getAgent: async () => ({}),
      dispatchAction: async (_id, action, options) => { state.actions.push({ action, options }); return { ok: state.accept }; },
    },
    './registry': {
      getChatById: async () => ({ chat_id: mainId, task_id: 'task', owner_sso_id: 'owner', provider: 'claude-code', session_id: 'main-native' }),
      getTaskForChatOwner: async () => ({ agent_id: 'agent' }),
    },
    './app-server': { chatSettings: () => ({}) },
    './providers': { providerAction: () => 'task-chat-send' },
    './subagent-policy': { subagentFullAccess: () => false, prepareSubagentTurn: async () => false },
    './subagent-runs': store,
    './subagent-turns': { listPendingResumeInjections: async () => [] },
  });
  const injector = state.newInjector();
  state.callback = load('module/tasks/subagent-callback.ts', {
    './registry': { getChatById: async () => ({ settings_json: { subagentDispatchActionId: 'original' } }) },
    './app-server': { chatSettings: (value) => value },
    './subagent-runs': store,
    './subagent-inject': { drainMainChat: (id) => { state.draining = injector.drainMainChat(id); return state.draining; } },
  }).settleSubagentCallback;
  return state;
}

test('Codex startup failure reaches its Claude main once, survives busy/reload, and keeps the failure reason', async () => {
  const h = harness();
  await h.callback('codex-child', 'original', 'chat-failed', { error: 'spawn codex ENOENT <missing> & unavailable' });
  await h.draining;
  assert.equal(h.row.status, 'failed');
  assert.match(h.row.answer, /spawn codex ENOENT/);
  assert.equal(h.row.injected, 0, 'busy main must retain the failure');
  const first = h.actions[0];
  assert.equal(first.action.type, 'task-chat-send');
  assert.equal(first.action.payload.sessionId, 'main-native');
  assert.match(first.action.payload.text, /Subagent 执行失败：spawn codex ENOENT &lt;missing&gt; &amp; unavailable/);
  h.accept = true;
  const restarted = h.newInjector();
  await restarted.drainMainChat(h.row.main_chat_id);
  assert.equal(h.row.injected, 1);
  assert.equal(h.actions[1].action.payload.subagentInjectionId, first.action.payload.subagentInjectionId);
  assert.notEqual(h.actions[1].options.actionId, first.options.actionId);
  await h.callback('codex-child', 'original', 'chat-failed', { error: 'duplicate' });
  await h.draining;
  await h.callback('codex-child', 'manual-followup', 'chat-done', { answer: 'manual result' });
  await h.draining;
  assert.equal(h.actions.length, 2);
  assert.equal(h.writes, 1);
  assert.match(h.row.answer, /ENOENT/);
});

test('failed DB writes retry via the callback and terminal retries trigger pending delivery', async () => {
  const h = harness();
  h.failWrite = true;
  await assert.rejects(h.callback('codex-child', 'original', 'chat-failed', { error: 'auth failed' }), /DB unavailable/);
  assert.equal(h.row.status, 'dispatched');
  assert.equal(h.actions.length, 0);
  h.failWrite = false;
  await h.callback('codex-child', 'original', 'chat-failed', { error: 'auth failed' });
  await h.draining;
  assert.equal(h.row.injected, 0);
  h.accept = true;
  await h.callback('codex-child', 'original', 'chat-failed', { error: 'duplicate' });
  await h.draining;
  assert.equal(h.row.injected, 1);
  assert.match(h.row.answer, /auth failed/);
  assert.equal(h.writes, 1);
});

test('unrelated child failure cannot settle the original dispatch; stop and missing error have clear results', async () => {
  for (const [payload, expected] of [[{ interrupted: true }, 'Subagent 已停止。'], [{ error: '  ' }, 'Subagent 执行失败：未知错误']]) {
    const h = harness();
    await h.callback('codex-child', 'manual-followup', 'chat-failed', { error: 'unrelated' });
    assert.equal(h.row.status, 'dispatched');
    assert.equal(h.writes, 0);
    await h.callback('codex-child', 'original', 'chat-failed', payload);
    await h.draining;
    assert.equal(h.row.answer, expected);
  }
});

test('failure persistence and recovery queries include deliverable failures while excluding legacy/rejected rows', async () => {
  const writes = [], reads = [];
  const store = load('module/tasks/subagent-runs.ts', {
    '../rds': {
      executeWeacon: async (...args) => { writes.push(args); },
      queryWeaconRows: async (...args) => { reads.push(args); return [{ main_chat_id: 'main' }]; },
    },
    '../rds/schema': { ensureAgentRuntimeSchema: async () => {} },
  });
  await store.markSubagentRunFailed('async-child', 'spawn codex ENOENT');
  await store.markSubagentRunFailed('synchronous-rejection');
  for (const [sql] of writes) {
    assert.match(sql, /SET status = 'failed', answer = \? WHERE subagent_chat_id = \? AND status = 'dispatched'/);
  }
  assert.deepEqual(writes.map(([, args]) => args), [['spawn codex ENOENT', 'async-child'], [null, 'synchronous-rejection']]);
  await store.listPendingInjections('main');
  assert.deepEqual(await store.listRecoverableSubagentMainIds(), ['main']);
  for (const [sql] of reads) {
    assert.match(sql, /\(status = 'done' OR \(status = 'failed' AND answer IS NOT NULL\)\) AND injected = 0/);
  }
  assert.match(reads[0][0], /WHERE main_chat_id = \? AND \(/);
  assert.deepEqual(reads[0][1], ['main']);
});

test('explicit Agent result initializes an empty main Chat, retries the same delivery and leaves failures out of the model', async () => {
  const mainId = crypto.randomUUID();
  const childId = crypto.randomUUID();
  const initialSessionId = crypto.randomUUID();
  const main = { chat_id: mainId, task_id: 'task', owner_sso_id: 'owner', provider: 'claude-code', session_id: null };
  const child = { chat_id: childId, chat_kind: 'agent-chat' };
  const row = { subagent_chat_id: childId, main_chat_id: mainId, status: 'done', answer: 'Check complete.', label: 'Review',
    prompt: 'Check startup.', injected: 0 };
  const actions = [];
  let ready = false, reservations = 0;
  const api = load('module/tasks/subagent-inject.ts', {
    'node:crypto': crypto,
    '../agents/registry': { getAgent: async () => ({}), dispatchAction: async (_id, action, options) => {
      actions.push({ action, options });
      return ready ? { ok: true } : { ok: false, status: 409, body: { error: 'main chat already has an active turn' } };
    } },
    './registry': {
      getChatById: async (id) => id === mainId ? { ...main } : child,
      getTaskForChatOwner: async () => ({ agent_id: 'device' }),
      reserveChatSession: async (_chatId, sessionId) => { reservations++; main.session_id = sessionId; return true; },
      getTaskRequirementPrompt: async () => 'Requirement context',
    },
    './chat-context-prompt': { buildWeaconChatContextSystemPrompt: () => 'Trusted Chat context' },
    './app-server': { chatSettings: () => ({}) },
    './providers': { providerAction: () => 'task-chat-send' },
    './subagent-policy': { subagentFullAccess: () => false, prepareSubagentTurn: async () => false },
    './subagent-runs': {
      listPendingInjections: async () => row.injected ? [] : [row],
      markSubagentRunInjected: async () => { row.injected = 1; },
    },
    './subagent-turns': { listPendingResumeInjections: async () => [] },
    './agent-chats': {
      readAgentChatRef: async () => ({ main_chat_id: mainId, source_message_id: 'user-message', initiator_sso_id: 'actor' }),
      agentChatFirstSessionId: () => initialSessionId,
      agentMentionHasDeliveredResult: async () => false,
    },
  });
  await api.drainMainChat(mainId);
  assert.equal(row.injected, 0);
  assert.equal(reservations, 1);
  assert.equal(actions[0].action.payload.resume, false);
  assert.equal(actions[0].action.payload.sessionId, initialSessionId);
  assert.equal(actions[0].action.payload.agentMentionTurn, true);
  assert.match(actions[0].action.payload.requirementSystemPrompt, /Trusted Chat context/);
  assert.match(actions[0].action.payload.text, /agent-message-id="user-message"/);
  assert.match(actions[0].action.payload.text, /Check startup[\s\S]*Check complete/);
  ready = true;
  await api.drainMainChat(mainId);
  assert.equal(row.injected, 1);
  assert.equal(actions.length, 2);
  assert.equal(reservations, 1);
  assert.equal(actions[1].action.payload.resume, false);
  assert.equal(actions[1].action.payload.subagentInjectionId, actions[0].action.payload.subagentInjectionId);
  assert.notEqual(actions[1].options.actionId, actions[0].options.actionId);
  assert.equal(actions[1].options.agentChatActorSsoId, 'actor');
  Object.assign(row, { status: 'failed', answer: 'failed', injected: 0 });
  await api.drainMainChat(mainId);
  assert.equal(row.injected, 1);
  assert.equal(actions.length, 2);
});
