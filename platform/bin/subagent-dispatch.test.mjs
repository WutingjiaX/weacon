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
  new Function('exports', 'require', compiled)(exports, (name) => modules[name] ?? (name === './subagent-turns' ? { listPendingResumeInjections: async () => [] } : {}));
  return exports;
}
const providerAction = (provider) => provider === 'claude-code' ? 'task-chat-send' : 'task-chat-send-' + provider;
const isChatProvider = (value) => ['claude-code', 'codex', 'traex', 'pi'].includes(value);
const chatSettings = (value) => typeof value === 'string' ? JSON.parse(value) : value ?? {};
const dispatchTransaction = (main) => ({ queryOne: async (sql) => sql.includes('FROM weacon_tasks') ? { agent_id: 'agent' } : main });
const { isChatTreeDeletionActive } = load('module/tasks/chat-creation-links.ts', {});

test('dispatch rejects unsupported provider values before creating any child', async () => {
  const route = load('app/api/subagent/dispatch/route.ts', {
    'next/server': { NextResponse: { json: (body, init) => ({ body, status: init?.status ?? 200 }) } },
    '@/module/tasks/providers': { providerAction, isChatProvider },
    '@/module/tasks/registry': { getChatById: () => assert.fail('invalid provider must not create or dispatch a child') },
  });
  for (const provider of ['claude', '', null, {}, 42]) {
    const reply = await route.POST(new Request('http://local/dispatch', {
      method: 'POST', headers: { authorization: 'Bearer bound' },
      body: JSON.stringify({ mainChatId: 'main', prompt: 'inspect', provider }),
    }));
    assert.equal(reply.status, 400);
    assert.match(reply.body.error, /provider/);
  }
});

test('cross-provider dispatch maps effective permissions and uses target defaults without leaking source settings', async () => {
  for (const [source, target, settings, fullAccess, expectedFullAccess] of [
    ['claude-code', 'codex', { claudePermissionMode: 'fullAccess' }, true, true],
    ['claude-code', 'codex', { claudePermissionMode: 'manual' }, true, false],
    ['claude-code', 'pi', { claudePermissionMode: 'acceptEdits' }, true, false],
    ['claude-code', 'traex', { claudePermissionMode: 'auto' }, true, false],
    ['claude-code', 'codex', { claudePermissionMode: 'plan' }, true, false],
    ['codex', 'claude-code', { collaborationMode: 'default' }, true, true],
    ['codex', 'claude-code', { collaborationMode: 'default' }, false, false],
    ['pi', 'claude-code', { collaborationMode: 'plan' }, true, false],
  ]) {
    let created, action, link;
    const parentSettings = { cwdRepo: 'repo', cwdPath: 'src', model: 'source-model', effort: 'high', featureInitialization: { status: 'ready' }, ...settings };
    const main = { chat_id: 'main', task_id: 'task', owner_sso_id: 'owner', provider: source, settings_json: parentSettings };
    const tx = dispatchTransaction(main);
    const route = load('app/api/subagent/dispatch/route.ts', {
      'node:crypto': crypto,
      'next/server': { NextResponse: { json: (body, init) => ({ body, status: init?.status ?? 200 }) } },
      '@/module/agents/registry': { getAgent: async () => ({}), dispatchAction: async (_id, value) => { action = value; return { ok: true, body: {} }; } },
      '@/module/devbox/keys': { getBoundAuthForAgent: async () => 'bound' },
      '@/module/tasks/registry': { getChatById: async () => main, getTaskForChatOwner: async () => ({ agent_id: 'agent' }), getTaskRequirementPrompt: async () => '', createChat: async (value) => { created = value; }, updateChatSession: async () => {} },
      '@/module/tasks/providers': { providerAction, isChatProvider },
      '@/module/tasks/app-server': { chatSettings },
      '@/module/tasks/subagent-policy': { subagentFullAccess: () => fullAccess },
      '@/module/tasks/chat-context-prompt': { buildWeaconChatContextSystemPrompt: () => '' },
      '@/module/tasks/subagent-runs': { createSubagentRun: async () => {}, updateSubagentSession: async () => {} },
      '@/module/rds': { withWeaconTransaction: async (work) => work(tx) },
      '@/module/tasks/chat-creation-links': { isChatTreeDeletionActive, insertChatCreationLink: async (_tx, value) => { link = value; } },
      '@/module/tasks/chat-message-attributions': { verifiedSourceMessageId: () => assert.fail('a mismatched source should not be verified') },
      '@/module/auth/user-settings': { getSubagentEnabled: async () => true },
    });
    // Both current scoped permissions and the legacy stored-permission fallback remain safe.
    for (const permissions of [{ fullAccess, settings: parentSettings }, undefined]) {
      const reply = await route.POST(new Request('http://local/dispatch', {
        method: 'POST', headers: { authorization: 'Bearer bound' },
        body: JSON.stringify({ mainChatId: 'main', prompt: 'inspect', provider: target, permissions, sourceTurn: permissions
          ? { taskId: 'task', chatId: 'other-chat', provider: source, actionId: 'source-action', messageId: 'source-message' } : undefined }),
      }));
      assert.equal(reply.status, 200);
      assert.equal(link.sourceMessageId, null);
      assert.equal(action.payload.fullAccess, expectedFullAccess);
      assert.equal(created.settings.subagentFullAccess, expectedFullAccess);
      assert.equal(action.payload.cwdRepo, 'repo');
      assert.equal(action.payload.cwdPath, 'src');
      assert.equal(created.settings.model, undefined);
      assert.equal(created.settings.effort, undefined);
      assert.equal(created.settings.featureInitialization, undefined);
      if (settings.claudePermissionMode === 'plan' || settings.collaborationMode === 'plan') assert.equal(created.settings.collaborationMode, 'plan');
      if (target === 'claude-code') assert.equal(created.settings.claudePermissionMode, settings.collaborationMode === 'plan' ? 'plan' : expectedFullAccess ? 'fullAccess' : 'manual');
    }
    assert.equal(main.settings_json.model, 'source-model');
    if (source === 'claude-code' && target === 'codex') {
      main.settings_json.chatTreeDeleting = { id: 'delete-branch', expiresAt: Date.now() + 60_000 };
      created = action = link = undefined;
      const reply = await route.POST(new Request('http://local/dispatch', {
        method: 'POST', headers: { authorization: 'Bearer bound' },
        body: JSON.stringify({ mainChatId: 'main', prompt: 'inspect', provider: target }),
      }));
      assert.equal(reply.status, 409);
      assert.equal(created, undefined);
      assert.equal(action, undefined);
    }
  }
});

for (const provider of ['claude-code', 'codex', 'traex', 'pi']) {
  for (const target of [undefined, 'claude-code', 'codex', 'traex', 'pi']) {
    test(`${provider}: dispatch to ${target ?? 'default'} preserves permissions and native session semantics`, async () => {
      const childProvider = target ?? provider;
      let created, run, action, link, committed = false;
      const sessions = [];
      const main = { chat_id: 'main', task_id: 'task', owner_sso_id: 'owner', provider, session_id: 'main-native', chat_kind: 'task-chat', settings_json: { cwdPath: 'repo', model: 'original' } };
      const sourceTurn = { taskId: 'task', chatId: 'main', provider, actionId: 'source-action', messageId: 'source-message' };
      const tx = dispatchTransaction(main);
      const route = load('app/api/subagent/dispatch/route.ts', {
        'node:crypto': crypto,
        'next/server': { NextResponse: { json: (body, init) => ({ body, status: init?.status ?? 200 }) } },
        '@/module/agents/registry': { getAgent: async () => ({}), dispatchAction: async (_id, request) => {
          assert.ok(committed, 'the child, run and creation link commit before remote dispatch');
          action = request;
          return { ok: true, status: 200, body: { result: { sessionId: request.payload.sessionId || 'native-thread' } } };
        } },
        '@/module/devbox/keys': { getBoundAuthForAgent: async () => 'bound' },
        '@/module/tasks/registry': {
          getChatById: async () => main,
          getTaskForChatOwner: async () => ({ agent_id: 'agent' }),
          getTaskRequirementPrompt: async () => 'requirement',
          createChat: async (value, transaction) => { assert.equal(transaction, tx); created = value; },
          updateChatSession: async (_id, value) => sessions.push(value),
        },
        '@/module/tasks/providers': { providerAction, isChatProvider },
        '@/module/tasks/subagent-policy': { subagentFullAccess: () => true },
        '@/module/tasks/app-server': { chatSettings },
        '@/module/tasks/chat-context-prompt': { buildWeaconChatContextSystemPrompt: ({ provider: p }) => `provider=${p}` },
        '@/module/tasks/subagent-runs': { createSubagentRun: async (value, transaction) => {
          assert.equal(transaction, tx);
          run = value;
        }, updateSubagentSession: async (_id, value) => sessions.push(value) },
        '@/module/rds': { withWeaconTransaction: async (work) => {
          const result = await work(tx);
          committed = true;
          return result;
        } },
        '@/module/tasks/chat-creation-links': { isChatTreeDeletionActive, insertChatCreationLink: async (transaction, value) => {
          assert.equal(transaction, tx);
          link = value;
        } },
        '@/module/tasks/chat-message-attributions': { verifiedSourceMessageId: async (proof) => {
          assert.deepEqual(proof, { chatId: sourceTurn.chatId, actionId: sourceTurn.actionId, messageId: sourceTurn.messageId });
          return proof.messageId;
        } },
        '@/module/auth/user-settings': { getSubagentEnabled: async () => true },
      });
      const result = await route.POST(new Request('http://local/dispatch', {
        method: 'POST', headers: { authorization: 'Bearer bound' },
        body: JSON.stringify({ mainChatId: 'main', prompt: 'inspect', provider: target, sourceTurn, permissions: { fullAccess: false, settings: { cwdPath: 'repo', model: 'effective-model', effort: 'high', collaborationMode: 'plan' } } }),
      }));
      assert.equal(result.status, 200);
      assert.deepEqual(link, { sourceChatId: 'main', targetChatId: result.body.subagentId,
        creationKind: 'subagent_dispatch', sourceMessageId: 'source-message' });
      assert.equal(created.provider, childProvider);
      assert.equal(created.parentChatId, 'main');
      assert.equal(created.settings.model, childProvider === provider ? 'effective-model' : undefined);
      assert.equal(created.settings.effort, childProvider === provider ? 'high' : undefined);
      assert.equal(created.settings.collaborationMode, 'plan');
      assert.equal(action.payload.cwdPath, 'repo');
      assert.equal(action.type, providerAction(childProvider));
      assert.equal(action.payload.subagentEnabled, false);
      assert.equal(action.payload.fullAccess, false);
      assert.match(action.payload.requirementSystemPrompt, new RegExp(`provider=${childProvider}`));
      if (childProvider === 'claude-code' && childProvider !== provider) assert.equal(created.settings.claudePermissionMode, 'plan');
      if (childProvider === 'codex' || childProvider === 'traex') {
        assert.equal(run.subagentSessionId, null);
        assert.equal(action.payload.sessionId, undefined);
        assert.deepEqual(sessions, ['native-thread', 'native-thread']);
      } else assert.equal(sessions[0], run.subagentSessionId);
      main.parent_chat_id = 'another-main';
      const nested = await route.POST(new Request('http://local/dispatch', { method: 'POST', headers: { authorization: 'Bearer bound' }, body: JSON.stringify({ mainChatId: 'main', prompt: 'nested' }) }));
      assert.equal(nested.status, 409);
    });
  }

  test(`${provider}: busy result injection remains pending and retry uses stable identity/current switch`, async () => {
    let accepted = false, injected = false;
    const requests = [];
    const main = { chat_id: 'main', task_id: 'task', owner_sso_id: 'owner', provider, session_id: 'native', settings_json: { cwdPath: 'repo' } };
    const { drainMainChat } = load('module/tasks/subagent-inject.ts', {
      'node:crypto': crypto,
      '../agents/registry': { getAgent: async () => ({}), dispatchAction: async (_id, action, options) => { requests.push({ action, options }); return { ok: accepted }; } },
      './registry': { getChatById: async () => main, getTaskForChatOwner: async () => ({ agent_id: 'agent' }) },
      './app-server': { chatSettings },
      './providers': { providerAction },
      './subagent-policy': { prepareSubagentTurn: async () => false, subagentFullAccess: () => false },
      './subagent-runs': { listPendingInjections: async () => injected ? [] : [{ subagent_chat_id: 'child', answer: 'a < b & c', label: 'test' }], markSubagentRunInjected: async () => { injected = true; } },
    });
    await drainMainChat('main');
    assert.equal(injected, false);
    accepted = true;
    await drainMainChat('main');
    assert.equal(injected, true);
    assert.notEqual(requests[0].options.actionId, requests[1].options.actionId);
    assert.equal(requests[0].action.payload.subagentInjectionId, requests[1].action.payload.subagentInjectionId);
    assert.equal(requests[1].action.type, providerAction(provider));
    assert.equal(requests[1].action.payload.sessionId, 'native');
    assert.equal(requests[1].action.payload.subagentEnabled, false);
    assert.equal(requests[1].action.payload.fullAccess, false);
    assert.match(requests[1].action.payload.text, /a &lt; b &amp; c/);
  });
}

test('callback settles only the dispatched turn, includes stop, and retries DB failures', async () => {
  let status = 'dispatched', failWrite = false, drains = 0, failureAnswer;
  const { settleSubagentCallback } = load('module/tasks/subagent-callback.ts', {
    './registry': { getChatById: async () => ({ settings_json: JSON.stringify({ subagentDispatchActionId: 'original' }) }), updateChatSession: async () => {} },
    './app-server': { chatSettings },
    './subagent-inject': { drainMainChat: async () => { drains++; } },
    './subagent-runs': {
      getSubagentRunByChatId: async () => ({ status, main_chat_id: 'main' }),
      updateSubagentSession: async () => {},
      markSubagentRunDone: async () => { if (failWrite) throw new Error('DB unavailable'); status = 'done'; },
      markSubagentRunFailed: async (_id, answer) => { status = 'failed'; failureAnswer = answer; },
    },
  });
  await settleSubagentCallback('child', 'manual-later-turn', 'chat-done', { answer: 'manual' });
  assert.equal(status, 'dispatched');
  failWrite = true;
  await assert.rejects(settleSubagentCallback('child', 'original', 'chat-done', { answer: 'result' }), /DB unavailable/);
  failWrite = false;
  await settleSubagentCallback('child', 'original', 'chat-failed', { interrupted: true });
  assert.equal(status, 'failed');
  assert.equal(failureAnswer, 'Subagent 已停止。');
  assert.equal(drains, 1);
});

test('shared policy preserves the switch, rejects nested/collaboration turns and gates old Agents', async () => {
  let enabled = true, generation = 0, writes = [];
  const policy = load('module/tasks/subagent-policy.ts', {
    '../auth/user-settings': { getSubagentEnabled: async () => enabled },
    '../rds': { executeWeacon: async (...args) => writes.push(args) },
    './app-server': { chatSettings },
    './registry': { getTaskForChatOwner: async () => ({ agent_id: 'agent' }) },
    '../agents/registry': { getAgent: async () => ({ version: String(generation) }), dispatchAction: async () => ({ ok: true, body: { result: generation ? { subchat: 1 } : {} } }) },
  });
  const chat = { chat_id: 'main', task_id: 'task', owner_sso_id: 'owner', provider: 'pi', settings_json: { model: 'keep' } };
  assert.equal(await policy.prepareSubagentTurn(chat), false);
  generation++;
  assert.equal(await policy.prepareSubagentTurn(chat), true);
  assert.equal(await policy.prepareSubagentTurn({ ...chat, parent_chat_id: 'parent' }), false);
  assert.equal(await policy.prepareSubagentTurn(chat, true), false);
  enabled = false;
  assert.equal(await policy.prepareSubagentTurn(chat), false);
  assert.equal(writes.length, 0, 'checking capability does not persist an unaccepted permission');
  await policy.rememberSubagentPermission('main', false, '2026-09-22T10:00:00.000Z');
  assert.deepEqual(writes[0][1], ['false', '2026-09-22T10:00:00.000Z', 'main', '2026-09-22T10:00:00.000Z', '2026-09-22T10:00:00.000Z', 0]);
  assert.equal(policy.subagentFullAccess({ ...chat, settings_json: { subagentFullAccess: false } }), false);
  assert.equal(policy.subagentFullAccess({ ...chat, settings_json: { collaborationMode: 'plan' } }), false);
});

for (const transport of ['reverse', 'ws']) {
  test(`${transport}: real transport retries a busy injection with a new envelope`, async () => {
    const rows = new Map();
    let busy = true, injected = false;
    const childId = crypto.randomUUID();
    const payloads = [];
    const db = {
      async executeWeacon(sql, args) {
        if (sql.includes('INSERT IGNORE') && !rows.has(args[0])) {
          assert.match(args[0], /^[a-zA-Z0-9_-]{8,80}$/);
          payloads.push(JSON.parse(args[3]));
          rows.set(args[0], { status: busy ? 'failed' : 'completed', response_status: busy ? 400 : 200,
            response_body: { ok: !busy, error: busy ? 'chat already has an active turn' : undefined } });
        }
        return { affectedRows: 1 };
      },
      async queryOneWeaconRow(sql, args) {
        return sql.includes('weacon_ws_connections') ? { connection_id: 'connected' } : rows.get(args[0]);
      },
    };
    const runtime = load(`module/agents/${transport === 'ws' ? 'ws-channel' : 'reverse-channel'}.ts`, {
      '../rds': db, '../rds/schema': { ensureAgentWsSchema: async () => {} },
      './session-chunk-retention': { isTransientSessionResult: () => false },
    });
    const agent = { agent_id: 'agent', connection_status: 'connected', channel_age_seconds: 0 };
    const main = { chat_id: 'main', task_id: 'task', owner_sso_id: 'owner', provider: 'codex', session_id: 'native' };
    const { drainMainChat } = load('module/tasks/subagent-inject.ts', {
      'node:crypto': crypto,
      '../agents/registry': { getAgent: async () => agent, dispatchAction: (_id, action, options) => transport === 'ws'
        ? runtime.dispatchWsAction('agent', action, { ...options, persist: false })
        : runtime.dispatchReverseAction(agent, action, { ...options, persist: false }) },
      './registry': { getChatById: async () => main, getTaskForChatOwner: async () => ({ agent_id: 'agent' }) },
      './providers': { providerAction }, './app-server': { chatSettings },
      './subagent-policy': { prepareSubagentTurn: async () => false, subagentFullAccess: () => false },
      './subagent-runs': { listPendingInjections: async () => injected ? [] : [{ subagent_chat_id: childId, answer: 'result' }], markSubagentRunInjected: async () => { injected = true; } },
    });
    await drainMainChat('main');
    assert.equal(injected, false);
    busy = false;
    await drainMainChat('main');
    assert.equal(injected, true);
    assert.equal(rows.size, 2);
    assert.equal(payloads[0].subagentInjectionId, payloads[1].subagentInjectionId);
  });
}

test('permission callback CAS ignores older, duplicate and undated grants; equal times prefer restriction', async () => {
  let saved = { model: 'unchanged' };
  let writes = 0;
  const policy = load('module/tasks/subagent-policy.ts', {
    '../rds': { async executeWeacon(sql, args) {
      writes++;
      assert.match(sql, /WHERE chat_id = \? AND/);
      assert.match(sql, /subagentPermissionAt'\)\) < \?/);
      const [permission, at, , before, equal, grant] = args;
      if (!saved.subagentPermissionAt || saved.subagentPermissionAt < before || (saved.subagentPermissionAt === equal && grant === 0)) {
        saved = { ...saved, subagentFullAccess: JSON.parse(permission), subagentPermissionAt: at };
      }
    } },
    './app-server': { chatSettings },
  });
  const older = '2026-09-22T10:00:00.000Z', newer = '2026-09-22T10:01:00.000Z';
  await policy.rememberSubagentPermission('main', false, newer);
  await policy.rememberSubagentPermission('main', true, older);
  await policy.rememberSubagentPermission('main', true, newer);
  assert.equal(policy.subagentFullAccess({ settings_json: saved }), false);
  const before = writes;
  await policy.rememberSubagentPermission('main', true, undefined);
  await policy.rememberSubagentPermission('main', true, 'invalid');
  assert.equal(writes, before);
  await policy.rememberSubagentPermission('main', true, '2026-09-22T10:02:00.000Z');
  assert.equal(policy.subagentFullAccess({ settings_json: saved }), true);
  assert.equal(saved.model, 'unchanged');
});

test('both settings writers retain callback-owned permission fields despite a stale composer snapshot', async () => {
  const writes = [];
  const registry = load('module/tasks/registry.ts', {
    '../rds': { executeWeacon: async (...args) => { writes.push(args); return { affectedRows: 1 }; } },
    './session-state-store.mjs': { createSessionStateStore: () => ({}) },
  });
  const stale = { model: 'new-model', subagentFullAccess: true, subagentPermissionAt: '2026-09-22T10:00:00.000Z' };
  await registry.updateChatSettingsById('main', stale);
  await registry.updateChatSettings('owner', 'main', stale);
  for (const [sql, args] of writes) {
    assert.match(sql, /settings_json = JSON_MERGE_PATCH\(/);
    assert.match(sql, /'subagentFullAccess', JSON_EXTRACT\(settings_json, '\$\.subagentFullAccess'\)/);
    assert.match(sql, /'subagentPermissionAt', JSON_EXTRACT\(settings_json, '\$\.subagentPermissionAt'\)/);
    assert.equal(JSON.parse(args[0]).model, 'new-model');
  }
  assert.equal(writes.length, 2);
  assert.match(writes[1][0], /AND owner_sso_id = \?/);
});
