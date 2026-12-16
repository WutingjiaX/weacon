import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import ts from 'typescript';

const providers = ['claude-code', 'codex', 'traex', 'pi', 'dsh'];

function load(file, modules) {
  const code = ts.transpileModule(readFileSync(new URL(`../${file}`, import.meta.url), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const result = {};
  new Function('exports', 'require', code)(result, (name) => {
    if (name === 'server-only') return {};
    assert.ok(name in modules, `missing test dependency ${name}`);
    return modules[name];
  });
  return result;
}

class TemporaryChatError extends Error { constructor(message, status = 409) { super(message); this.status = status; } }
class DevboxAccessError extends Error { constructor(message, status = 403) { super(message); this.status = status; } }
class DevboxSharingError extends Error { constructor(message, status = 403) { super(message); this.status = status; } }

function fixture(options = {}) {
  const identity = options.identity === undefined ? { ssoId: 'workspace-owner' } : options.identity;
  const main = options.main === undefined ? { chat_id: 'main-a', task_id: 'task', provider: 'codex', chat_kind: 'task-chat' } : options.main;
  const task = options.task === undefined ? { task_id: 'task', agent_id: 'agent', name: 'Task', repos: [],
    workspace_kind: 'task', worktree_status: 'ready', status: 'ready' } : options.task;
  const calls = { operator: [], manager: [], devbox: [], views: [], begins: [], actions: [], completes: [], failures: [] };
  let slot = null;
  const store = {
    TemporaryChatError,
    getTemporaryChatSlot: async (...args) => { calls.views.push(args); return slot; },
    beginTemporaryChatReset: async (input) => {
      calls.begins.push(input);
      slot = { generation: input.expectedGeneration, state: 'resetting', chat_id: null,
        pending_chat_id: 'new-child', pending_provider: input.provider, reset_request_id: input.requestId };
      return slot;
    },
    completeTemporaryChatReset: async (...args) => {
      calls.completes.push(args);
      slot = { ...slot, generation: slot.generation + 1, state: 'ready', chat_id: slot.pending_chat_id };
    },
    failTemporaryChatReset: async (...args) => calls.failures.push(args),
  };
  const runtime = load('module/tasks/temporary-chat.ts', {
    './providers': { CHAT_PROVIDERS: providers },
    './temporary-chat-store': store,
    './registry': {
      getChatById: async (chatId) => ({ chat_id: chatId, provider: slot.pending_provider, title: '临时对话' }),
      getChatRuntimeSnapshot: async () => null,
    },
    '../agents/registry': { dispatchAction: async (_agentId, action) => {
      if (action.type === 'aiagent-capabilities') return { ok: true, body: { ok: true, result: {
        temporaryChat: 1, temporaryChatByChat: options.legacyAgent ? undefined : 1,
        temporaryChatProviders: providers, providers: Object.fromEntries(providers.map((provider) => [provider, { available: true }])),
      } } };
      calls.actions.push(action);
      return { ok: true, body: { ok: true, result: { reset: true, chatId: action.payload.chatId,
        generation: action.payload.temporaryChat.generation,
        mainChatId: options.wrongReplyMain ? 'other-main' : action.payload.temporaryChat.mainChatId } } };
    } },
  });
  const route = load('app/api/tasks/chat/[chatId]/temporary-chat/route.ts', {
    'next/headers': { cookies: () => ({ get: () => identity ? { value: 'signed-token' } : undefined }) },
    'next/server': { NextResponse: { json: (body, init) => Response.json(body, init) } },
    '@/module/auth': { SESSION_COOKIE_NAME: 'session', parseSession: () => identity },
    '@/module/agents/access': { DevboxAccessError, DevboxSharingError, requireDevboxUse: async (...args) => {
      calls.devbox.push(args); if (options.devboxError) throw options.devboxError;
    } },
    '@/module/tasks/access': { getTaskForManager: async (...args) => { calls.manager.push(args); return task; } },
    '@/module/tasks/registry': { getChatForOperator: async (...args) => { calls.operator.push(args); return main; } },
    '@/module/tasks/temporary-chat': runtime,
    '@/module/tasks/temporary-chat-store': store,
    '@/module/tasks/setup-readiness': { blockingSetupFailure: () => options.setupFailure ?? false },
  });
  const params = { params: { chatId: main?.chat_id ?? 'missing-main' } };
  const get = () => route.GET(new Request('http://test/api/temporary-chat'), params);
  const post = (body = { requestId: randomUUID(), expectedGeneration: 0 }) => route.POST(new Request('http://test/api/temporary-chat', {
    method: 'POST', body: JSON.stringify(body),
  }), params);
  return { calls, get, post, identity, main, task, runtime };
}

test('main-scoped API authenticates before resolving any Chat or slot', async () => {
  const f = fixture({ identity: null });
  assert.equal((await f.get()).status, 401);
  assert.equal((await f.post()).status, 401);
  assert.deepEqual(f.calls.operator, []);
  assert.deepEqual(f.calls.views, []);
});

test('API requires a managed main Chat, workspace management and physical DevBox use', async () => {
  for (const main of [null, { chat_id: 'local', task_id: 'task', chat_kind: 'local-chat' },
    { chat_id: 'child', task_id: 'task', chat_kind: 'temporary-chat' }]) {
    const f = fixture({ main });
    assert.equal((await f.get()).status, 404);
    assert.equal((await f.post()).status, 404);
    assert.deepEqual(f.calls.manager, []);
    assert.deepEqual(f.calls.views, []);
  }
  for (const task of [null, { task_id: 'task', workspace_kind: 'local' }]) {
    const f = fixture({ task });
    assert.equal((await f.get()).status, 404);
    assert.deepEqual(f.calls.devbox, []);
  }
  for (const devboxError of [new DevboxAccessError('not owner'), new DevboxSharingError('unavailable')]) {
    const f = fixture({ devboxError });
    assert.equal((await f.get()).status, 403);
    assert.equal((await f.post()).status, 403);
    assert.deepEqual(f.calls.views, []);
    assert.deepEqual(f.calls.begins, []);
  }
  const f = fixture();
  const reply = await f.get();
  assert.equal(reply.status, 200);
  assert.equal(reply.headers.get('cache-control'), 'no-store');
  assert.deepEqual(f.calls.operator, [['workspace-owner', 'main-a']]);
  assert.deepEqual(f.calls.manager, [[f.identity, 'task']]);
  assert.deepEqual(f.calls.devbox, [['agent', f.identity]]);
  assert.deepEqual(f.calls.views, [['task', 'main-a']]);
  const snapshot = await reply.json();
  assert.deepEqual(snapshot.mainChat, { chatId: 'main-a', provider: 'codex' });
  assert.equal(snapshot.task.taskId, f.main.task_id);
});

test('new temporary Chat inherits every supported main provider and server-owned main identity', async () => {
  for (const provider of providers) {
    const main = { chat_id: `main-${provider}`, task_id: 'task', provider, chat_kind: 'feature-chat' };
    const f = fixture({ main });
    const requestId = randomUUID().toUpperCase();
    const reply = await f.post({ requestId, expectedGeneration: 0, taskId: 'forged-task', mainChatId: 'forged-main' });
    assert.equal(reply.status, 200);
    assert.deepEqual(f.calls.begins, [{ requestId: requestId.toLowerCase(), expectedGeneration: 0,
      taskId: 'task', mainChatId: main.chat_id, provider }]);
    assert.equal(f.calls.actions.length, 1);
    assert.deepEqual(f.calls.actions[0].payload.temporaryChat, { generation: 1, mainChatId: main.chat_id });
    assert.equal(f.calls.actions[0].payload.provider, provider);
    assert.deepEqual(f.calls.completes, [['task', requestId.toLowerCase(), main.chat_id]]);
    assert.deepEqual(f.calls.views, [['task', main.chat_id]]);
    const body = await reply.json();
    assert.equal(body.chat.provider, provider);
    assert.deepEqual(body.mainChat, { chatId: main.chat_id, provider });
    assert.equal(body.task.taskId, main.task_id, 'the physical Task identity is server-owned, independent of the tree or supplied Task');
  }
});

test('POST refuses client provider selection and invalid replacement generations before reservation', async () => {
  for (const changes of [{ provider: 'claude-code' }, { provider: null }, { expectedGeneration: -1 },
    { expectedGeneration: 0.5 }, { expectedGeneration: Number.MAX_SAFE_INTEGER }, { requestId: 'invalid' }]) {
    const f = fixture();
    const reply = await f.post({ requestId: randomUUID(), expectedGeneration: 0, ...changes });
    assert.equal(reply.status, 400);
    assert.deepEqual(f.calls.begins, []);
    assert.deepEqual(f.calls.actions, []);
  }
});

test('legacy Agents cannot accept main-scoped resets and mismatched reset receipts cannot publish', async () => {
  const legacy = fixture({ legacyAgent: true });
  assert.deepEqual((await (await legacy.get()).json()).supportedProviders, []);
  assert.equal((await legacy.post()).status, 409);
  assert.deepEqual(legacy.calls.begins, []);
  const mismatch = fixture({ wrongReplyMain: true });
  assert.equal((await mismatch.post()).status, 409);
  assert.deepEqual(mismatch.calls.completes, []);
  assert.equal(mismatch.calls.failures.length, 1);
  assert.equal(mismatch.calls.failures[0][3], 'main-a');
});

test('workspace lifecycle and setup gates allow reading but refuse a new temporary Chat', async () => {
  for (const lifecycle of [{ archived_at: 'today' }, { archive_job_id: 'job' }, { status: 'deleting' }, { worktree_status: 'creating' }]) {
    const f = fixture({ task: { task_id: 'task', agent_id: 'agent', name: 'Task', repos: [], workspace_kind: 'task',
      worktree_status: 'ready', status: 'ready', ...lifecycle } });
    assert.equal((await f.get()).status, 200);
    assert.equal((await f.post()).status, 409);
    assert.deepEqual(f.calls.begins, []);
  }
  const f = fixture({ setupFailure: true });
  assert.equal((await f.post()).status, 409);
  assert.deepEqual(f.calls.begins, []);
});
