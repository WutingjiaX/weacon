import assert from 'node:assert/strict';
import fs from 'node:fs';
import crypto from 'node:crypto';
import test from 'node:test';
import ts from 'typescript';

function load(file, modules) {
  const source = ts.transpileModule(fs.readFileSync(new URL('../' + file, import.meta.url), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  modules['./subagent-injection-control'] ??= { dispatchSubagentResult: (_id, dispatch) => dispatch() };
  modules['@/module/tasks/subagent-injection-control'] ??= { captureSubagentInjectionPause: (_id, value) => value, dispatchUserTurn: (_id, dispatch) => dispatch() };
  const exports = {};
  new Function('exports', 'require', source)(exports, (name) => modules[name] ?? {});
  return exports;
}
const chatSettings = (value) => typeof value === 'string' ? JSON.parse(value) : value ?? {};
const providerAction = (provider) => provider === 'claude-code' ? 'task-chat-send' : 'task-chat-send-' + provider;
const requestId = '01234567-0123-0123-0123-0123456789ab';
function harness(provider = 'codex') {
  const main = { chat_id: 'main', task_id: 'task', owner_sso_id: 'owner', provider, settings_json: { model: 'parent-model', cwdPath: 'parent' } };
  const child = { chat_id: 'child', task_id: 'task', owner_sso_id: 'owner', provider, parent_chat_id: 'main', session_id: 'original-native', settings_json: { model: 'child-model', cwdPath: 'child-dir', subagentFullAccess: true } };
  const original = { subagent_chat_id: 'child', main_chat_id: 'main', main_task_id: 'task', owner_sso_id: 'owner', status: 'done', answer: 'first-result', injected: 0 };
  const state = { main, child, original, task: { agent_id: 'agent' }, enabled: true, notificationSchema: true, auth: 'bound', agent: {}, supports: true, calls: [], turns: new Map(), outcome: { ok: true, status: 200, body: { ok: true, result: { started: true } } } };
  const route = load('app/api/subagent/resume/route.ts', {
    'next/server': { NextResponse: { json: (body, init) => ({ body, status: init?.status ?? 200 }) } },
    '@/module/agents/registry': { getAgent: async () => state.agent, dispatchAction: async (_id, action, options) => {
      if (action.type === 'aiagent-capabilities') return { ok: true, body: { result: { subchatResume: state.supports ? 1 : 0 } } };
      state.calls.push({ action, options }); return typeof state.outcome === 'function' ? state.outcome() : state.outcome;
    } },
    '@/module/rds/schema': { ensureSubagentNotificationSchema: async () => { if (!state.notificationSchema) throw new Error('migration 060 missing'); } },
    '@/module/devbox/keys': { getBoundAuthForAgent: async () => state.auth },
    '@/module/tasks/registry': { getChatById: async (id) => id === 'main' ? main : child, getTaskForChatOwner: async () => state.task },
    '@/module/tasks/app-server': { chatSettings },
    '@/module/tasks/providers': { providerAction },
    '@/module/tasks/subagent-policy': { subagentFullAccess: (chat) => chatSettings(chat.settings_json).subagentFullAccess !== false },
    '@/module/tasks/subagent-runs': { getSubagentRunByChatId: async () => original },
    '@/module/auth/user-settings': { getSubagentEnabled: async () => state.enabled },
    '@/module/tasks/subagent-turns': {
      reserveSubagentTurn: async (input) => {
        const saved = state.turns.get(input.runId);
        if (saved) {
          if (saved.prompt !== input.prompt) throw new Error('request_id_conflict');
          return { turn: saved, created: false };
        }
        if (original.status === 'dispatched' || [...state.turns.values()].some((v) => ['dispatched', 'unknown'].includes(v.status))) throw new Error('subagent_busy');
        const turn = { ...input, run_id: input.runId, action_id: input.actionId, status: 'unknown', injected: 0 };
        state.turns.set(input.runId, turn); return { turn, created: true };
      },
      finishSubagentTurn: async (id, status, answer, injected) => {
        const row = state.turns.get(id);
        if (['dispatched', 'unknown'].includes(row.status)) Object.assign(row, { status, answer, injected: injected ? 1 : 0 });
      },
      markSubagentTurnDispatched: async (id) => { const row = state.turns.get(id); if (row.status === 'unknown') row.status = 'dispatched'; },
      getSubagentTurnByAction: async (_chat, action) => [...state.turns.values()].find((t) => t.action_id === action),
    },
  });
  state.send = (body = {}, bearer = 'bound') => route.POST(new Request('http://local/resume', { method: 'POST', headers: { authorization: `Bearer ${bearer}` }, body: JSON.stringify({ mainChatId: 'main', subagentId: 'child', requestId, prompt: 'follow up', ...body }) }));
  return state;
}

for (const provider of ['claude-code', 'codex', 'traex', 'pi']) {
  test(`${provider}: resume retains native identity/model/cwd, clamps permissions and deduplicates requests`, async () => {
    const h = harness(provider);
    const reply = await h.send({ permissions: { fullAccess: false, settings: { model: 'parent-changed', cwdPath: 'parent-changed' } } });
    assert.equal(reply.status, 200);
    const { action, options } = h.calls[0];
    assert.equal(action.type, providerAction(provider));
    assert.equal(action.payload.chatId, 'child');
    assert.equal(action.payload.sessionId, 'original-native');
    assert.equal(action.payload.resume, true);
    assert.equal(action.payload.settings.model, 'child-model');
    assert.equal(action.payload.cwdPath, 'child-dir');
    assert.equal(action.payload.fullAccess, false);
    assert.equal(action.payload.subagentEnabled, false);
    assert.equal(action.payload.subagentRequestId, requestId);
    assert.equal(options.actionId, `subagent-resume-${requestId}`);
    if (provider === 'claude-code') assert.equal(action.payload.settings.claudePermissionMode, 'manual');
    await h.send();
    assert.equal(h.calls.length, 1);
    assert.equal(h.original.answer, 'first-result');
    assert.equal(h.original.injected, 0);
    assert.equal((await h.send({ prompt: 'different message' })).status, 409);
    assert.equal((await h.send({ requestId: crypto.randomUUID() })).body.error, 'subagent_busy');
  });
}

for (const [name, mutate, status] of [
  ['disabled', (h) => { h.enabled = false; }, 403],
  ['wrong credential', (h) => { h.auth = 'other-key'; }, 403],
  ['nested main', (h) => { h.main.parent_chat_id = 'parent'; }, 409],
  ['archived task', (h) => { h.task.archived_at = 'now'; }, 409],
  ['different parent', (h) => { h.child.parent_chat_id = 'other-main'; }, 404],
  ['different task', (h) => { h.child.task_id = 'other-task'; }, 404],
  ['different owner', (h) => { h.child.owner_sso_id = 'other-owner'; }, 404],
  ['ordinary chat', (h) => { h.child.parent_chat_id = null; }, 404],
  ['missing native session', (h) => { h.child.session_id = null; }, 409],
  ['old Agent', (h) => { h.supports = false; }, 409],
  ['first round still active', (h) => { h.original.status = 'dispatched'; }, 409],
  ['manual child round active', (h) => { h.agent.active_chats = ['child']; }, 409],
]) {
  test(`resume rejects ${name} without dispatching a child round`, async () => {
    const h = harness(); mutate(h);
    assert.equal((await h.send()).status, status);
    assert.equal(h.calls.length, 0);
  });
}

test('transport uncertainty blocks new rounds and does not replay the same request', async () => {
  const h = harness();
  h.outcome = { ok: false, status: 504, body: { error: 'timeout' } };
  const reply = await h.send();
  assert.equal(reply.status, 202);
  assert.equal(reply.body.status, 'unknown');
  assert.equal((await h.send()).body.status, 'unknown');
  assert.equal(h.calls.length, 1);
  assert.equal((await h.send({ requestId: crypto.randomUUID() })).body.error, 'subagent_busy');
});

test('a started or terminal callback before an HTTP timeout proves acceptance and cannot be downgraded', async () => {
  for (const status of ['dispatched', 'done', 'failed']) {
    const h = harness();
    h.outcome = () => {
      Object.assign(h.turns.get(requestId), { status, injected: status === 'dispatched' ? 0 : 1 });
      return { ok: false, status: 504, body: { error: 'lost acknowledgement' } };
    };
    const reply = await h.send();
    assert.equal(reply.body.ok, true);
    assert.equal(reply.body.status, status);
    assert.equal(h.turns.get(requestId).status, status);
  }
});

test('explicit unknown Agent receipt remains unknown, while definite rejection releases the round', async () => {
  const h = harness();
  h.outcome = { ok: false, status: 400, body: { ok: false, result: { acceptance: 'unknown' } } };
  assert.equal((await h.send()).body.status, 'unknown');
  const definite = harness();
  definite.outcome = { ok: false, status: 503, notDispatched: true, body: { error: 'offline' } };
  assert.equal((await definite.send()).status, 409);
  assert.equal(definite.turns.get(requestId).injected, 1);
  definite.outcome = { ok: true, status: 200 };
  assert.equal((await definite.send({ requestId: crypto.randomUUID() })).status, 200);
});

test('parent Plan mode wins without copying parent model or cwd', async () => {
  const h = harness('claude-code');
  await h.send({ permissions: { fullAccess: true, settings: { claudePermissionMode: 'plan' } } });
  assert.equal(h.calls[0].action.payload.settings.claudePermissionMode, 'plan');
  assert.equal(h.calls[0].action.payload.fullAccess, false);
});

for (const source of ['claude-code', 'codex', 'traex', 'pi']) {
  for (const target of ['claude-code', 'codex', 'traex', 'pi']) {
    if (source === target) continue;
    test(`${source} resumes ${target} child using its native provider and existing session`, async () => {
      for (const mode of ['fullAccess', 'manual', 'plan']) {
        const h = harness(source);
        h.child.provider = target;
        const settings = source === 'claude-code' ? { claudePermissionMode: mode } : { collaborationMode: mode === 'plan' ? 'plan' : 'default' };
        assert.equal((await h.send({ permissions: { fullAccess: true, settings } })).status, 200);
        const { payload, type } = h.calls[0].action;
        assert.equal(type, providerAction(target));
        assert.equal(payload.sessionId, 'original-native');
        assert.equal(payload.settings.model, 'child-model');
        assert.equal(payload.cwdPath, 'child-dir');
        assert.equal(payload.fullAccess, mode !== 'plan' && !(source === 'claude-code' && mode === 'manual'));
        if (mode === 'plan') assert.equal(payload.settings.collaborationMode, 'plan');
        if (target === 'claude-code' && mode === 'plan') assert.equal(payload.settings.claudePermissionMode, 'plan');
      }
    });
  }
}

test('terminal callbacks settle only their own round and manual turns leave resume records untouched', async () => {
  const rounds = new Map(['one', 'two'].map((id) => [`subagent-resume-${id}`, { run_id: id, main_chat_id: 'main', status: 'unknown' }]));
  let drains = 0;
  const writes = [];
  const { settleSubagentCallback } = load('module/tasks/subagent-callback.ts', {
    './registry': { getChatById: async () => ({ settings_json: {} }) },
    './app-server': { chatSettings },
    './subagent-runs': { getSubagentRunByChatId: async () => ({ status: 'done', main_chat_id: 'main', answer: 'first' }) },
    './subagent-inject': { drainMainChat: async () => { drains++; } },
    './subagent-turns': {
      getSubagentTurnByAction: async (_chat, action) => rounds.get(action),
      markSubagentTurnDispatched: async (id) => { const row = rounds.get(`subagent-resume-${id}`); if (row.status === 'unknown') row.status = 'dispatched'; },
      finishSubagentTurn: async (id, status, answer) => {
        const row = rounds.get(`subagent-resume-${id}`);
        if (['dispatched', 'unknown'].includes(row.status)) { Object.assign(row, { status, answer }); writes.push(id); }
      },
    },
  });
  await settleSubagentCallback('child', 'subagent-resume-one', 'started', {});
  await settleSubagentCallback('child', 'subagent-resume-one', 'chat-done', { answer: 'round one' });
  await settleSubagentCallback('child', 'subagent-resume-one', 'started', {});
  await settleSubagentCallback('child', 'subagent-resume-one', 'chat-done', { answer: 'duplicate' });
  assert.equal(rounds.get('subagent-resume-two').status, 'unknown');
  await settleSubagentCallback('child', 'manual', 'chat-done', { answer: 'manual result' });
  await settleSubagentCallback('child', 'subagent-resume-two', 'chat-failed', { interrupted: true });
  assert.deepEqual(writes, ['one', 'two']);
  assert.equal(rounds.get('subagent-resume-one').answer, 'round one');
  assert.match(rounds.get('subagent-resume-two').answer, /已停止/);
  assert.ok(drains >= 2);
});

test('first and repeated results retain distinct injection identities and preserve FIFO across sources', async () => {
  const legacy = [{ subagent_chat_id: 'child', main_chat_id: 'main', answer: 'first', label: 'review', created_at: '2026-10-14T00:00:00Z' }];
  const resumed = ['one', 'two'].map((id, i) => ({ subagent_chat_id: 'child', main_chat_id: 'main', run_id: id, result_status: i ? 'failed' : 'done', answer: id, label: 'review', created_at: `2026-10-14T00:00:0${i + 1}Z` }));
  const actions = [];
  let accept = false;
  const { drainMainChat } = load('module/tasks/subagent-inject.ts', {
    'node:crypto': crypto,
    '../agents/registry': { getAgent: async () => ({}), dispatchAction: async (_id, action) => { actions.push(action); return { ok: accept }; } },
    './registry': { getChatById: async () => ({ task_id: 'task', owner_sso_id: 'owner', session_id: 'main-native', provider: 'codex' }), getTaskForChatOwner: async () => ({ agent_id: 'agent' }) },
    './app-server': { chatSettings }, './providers': { providerAction },
    './subagent-policy': { subagentFullAccess: () => false, prepareSubagentTurn: async () => false },
    './subagent-runs': { listPendingInjections: async () => legacy, markSubagentRunInjected: async () => { legacy.shift(); } },
    './subagent-turns': { listPendingResumeInjections: async () => resumed, markSubagentTurnInjected: async (id) => { assert.equal(resumed[0].run_id, id); resumed.shift(); } },
  });
  await drainMainChat('main');
  assert.equal(legacy.length, 1);
  accept = true;
  for (let i = 0; i < 3; i++) await drainMainChat('main');
  assert.deepEqual(actions.map((a) => a.payload.subagentInjectionId), ['child', 'child', 'one', 'two']);
  assert.match(actions[2].payload.text, /subagent-chat-id="child".*run-id="one"/);
  assert.equal(resumed.length, 0);
});

test('resume schema is optional for legacy reads but exact checksum is required for the new feature', async () => {
  const sql = fs.readFileSync(new URL('../module/rds/migrations/057_subagent_resume_turns.sql', import.meta.url), 'utf8');
  const checksum = crypto.createHash('sha256').update(sql).digest('hex');
  let row = null;
  const schema = load('module/rds/schema.ts', { './index': { queryOneWeaconRow: async (_sql, args) => { assert.deepEqual(args, ['057']); return row; } } });
  assert.equal(await schema.subagentResumeSchemaAvailable(), false);
  await assert.rejects(schema.ensureSubagentResumeSchema(), /057/);
  row = { version: '057', checksum: 'wrong' };
  await assert.rejects(schema.ensureSubagentResumeSchema(), /checksum/);
  row.checksum = checksum;
  await schema.ensureSubagentResumeSchema();
  assert.doesNotMatch(sql, /^(ALTER|DROP|DELETE|UPDATE|INSERT)\b/m);
});

test('database reservation serializes different requests for one child and preserves prior results', async () => {
  const rows = new Map();
  let lock = Promise.resolve();
  const history = { status: 'done', answer: 'pending first result', injected: 0 };
  const turns = load('module/tasks/subagent-turns.ts', {
    '../rds/schema': { ensureSubagentResumeSchema: async () => {} },
    '../rds': { withWeaconTransaction: async (fn) => {
      const previous = lock;
      let release;
      lock = new Promise((resolve) => { release = resolve; });
      await previous;
      try { return await fn({
        query: async (sql, args) => {
          if (sql.includes('weacon_task_chats')) return [{ chat_id: 'child', parent_chat_id: 'main', task_id: 'task', owner_sso_id: 'owner' }];
          if (sql.includes('run_id = ?')) return rows.has(args[0]) ? [rows.get(args[0])] : [];
          if (sql.includes('weacon_subagent_runs')) return [history];
          return [...rows.values()].filter((row) => ['dispatched', 'unknown'].includes(row.status));
        },
        execute: async (_sql, args) => { const [id, action, child, main, task, owner, prompt] = args; rows.set(id, { run_id: id, action_id: action, subagent_chat_id: child, main_chat_id: main, task_id: task, owner_sso_id: owner, prompt, status: 'dispatched' }); },
      }); } finally { release(); }
    } },
  });
  const input = { runId: requestId, actionId: 'first', subagentChatId: 'child', mainChatId: 'main', taskId: 'task', ownerSsoId: 'owner', prompt: 'continue' };
  const replies = await Promise.allSettled([
    turns.reserveSubagentTurn(input),
    turns.reserveSubagentTurn({ ...input, runId: crypto.randomUUID(), actionId: 'second' }),
  ]);
  assert.equal(replies[0].status, 'fulfilled');
  assert.equal(replies[1].status, 'rejected');
  assert.match(replies[1].reason.message, /subagent_busy/);
  assert.equal((await turns.reserveSubagentTurn(input)).created, false);
  await assert.rejects(turns.reserveSubagentTurn({ ...input, prompt: 'different' }), /request_id_conflict/);
  assert.equal(rows.size, 1);
  assert.equal(history.answer, 'pending first result');
});


test('missing notification migration refuses resume before reserving or dispatching a turn', async () => {
  const state = harness();
  state.notificationSchema = false;
  const result = await state.send();
  assert.equal(result.status, 500);
  assert.match(result.body.error, /migration 060 missing/);
  assert.equal(state.calls.length, 0);
  assert.equal(state.turns.size, 0);
});
