import assert from 'node:assert/strict';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import test from 'node:test';
import ts from 'typescript';
import * as scheduledTime from '../module/scheduled-tasks/time.ts';
import { blockingSetupFailure } from '../module/tasks/setup-readiness.js';

function compile(file, suffix = '') {
  return ts.transpileModule(fs.readFileSync(new URL(`../${file}`, import.meta.url), 'utf8') + suffix, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
}

const runtimeCode = compile('module/scheduled-tasks/runtime.ts', '\nexport { runSchedule };');
const providers = {};
new Function('exports', compile('module/tasks/providers.ts'))(providers);

function fixture(options = {}) {
  const task = {
    task_id: 'task', agent_id: 'agent', workspace_kind: 'task', repos: [],
    status: 'ready', worktree_status: 'ready', setup_blocking: 0,
    setup_status: 'succeeded', setup_error: null, archived_at: null,
    ...options.task,
  };
  const schedule = {
    schedule_id: 'schedule', owner_sso_id: 'owner', agent_id: 'agent', task_id: 'task',
    target_type: 'task', provider: 'codex', name: '巡检', prompt: '检查后创建下一轮巡检',
    frequency: 'once', ...options.schedule,
  };
  const claim = { runId: 'run', chatId: 'chat', actionId: 'action', scheduledFor: new Date('2026-12-07T16:00:00.000Z') };
  const state = { status: 'queued', error: null, chatCreated: false, chatId: 'chat' };
  const calls = { created: [], dispatched: [], triggered: [], failed: [], disabled: [], events: [] };
  const chats = new Map();
  const modules = {
    'server-only': {}, 'node:fs': fs, 'node:crypto': crypto,
    '../agents/registry': {
      dispatchAction: async (...args) => {
        calls.dispatched.push(args);
        if (options.dispatchError) throw new Error(options.dispatchError);
        return options.dispatch ?? { ok: true, status: 200, body: { result: { sessionId: 'session' } } };
      },
    },
    '../agents/access': { canUseDevbox: async () => options.canUse !== false },
    '../auth/user-settings': {},
    '../auth/users': { getUserBySsoId: async () => ({ username: 'owner', email: 'owner@example.com' }) },
    '../analytics/events': {
      analyticsEventId: (event, id) => `${event}:${id}`,
      recordAnalyticsBestEffort: async (event) => { calls.events.push(event); },
      deleteAnalyticsEventBestEffort: async () => {},
      markAnalyticsEventSucceededBestEffort: async () => {},
    },
    '../bot/scheduled-task-notifier': {
      notifyScheduledTaskTriggered: async (id) => { calls.triggered.push(id); },
      notifyScheduledTaskDispatchFailed: async (failure) => { calls.failed.push(failure); },
    },
    '../tasks/app-server': { chatSettings: () => ({}) },
    '../tasks/chat-context-prompt': { buildWeaconChatContextSystemPrompt: () => 'trusted context' },
    '../tasks/chat-session-transfer': {},
    '../tasks/feature-chat-initialization': {},
    '../tasks/providers': providers,
    '../tasks/setup-readiness': { blockingSetupFailure },
    '../teams': {},
    '../tasks/registry': {
      getTask: async () => options.missingTask ? null : task,
      getChatById: async (id) => chats.get(id) ?? null,
      createChat: async (input) => { calls.created.push(input); chats.set(input.chatId, input); },
      deleteChatById: async (id) => { chats.delete(id); },
      getTaskRequirementPrompt: async () => null,
      updateChatSession: async () => {}, updateChatSettings: async () => {}, touchChatUserMessage: async () => {},
    },
    './time': scheduledTime,
    './registry': {
      beginScheduledRun: async () => {
        if (state.status !== 'queued') return false;
        state.status = 'preparing';
        return true;
      },
      markScheduledRunChatCreated: async () => { state.chatCreated = true; },
      markScheduledRunDispatching: async () => {
        if (state.status !== 'preparing') return false;
        state.status = 'dispatching';
        return true;
      },
      finishScheduledRun: async (_id, input) => {
        state.status = input.status;
        state.error = input.error ?? null;
        if (input.clearChat) { state.chatCreated = false; state.chatId = null; }
      },
      disableInvalidScheduledTask: async (...args) => { calls.disabled.push(args); },
    },
  };
  const api = {};
  new Function('exports', 'require', runtimeCode)(api, (name) => {
    assert.ok(Object.hasOwn(modules, name), `unexpected import ${name}`);
    return modules[name];
  });
  return { state, calls, chats, run: () => api.runSchedule(schedule, claim) };
}

for (const provider of providers.CHAT_PROVIDERS) {
  test(`${provider}: warning-only setup starts the scheduled first turn`, async () => {
    const f = fixture({
      schedule: { provider },
      task: { status: 'ready_with_warnings', setup_status: 'warning' },
    });
    await f.run();
    assert.equal(f.state.status, 'running');
    assert.equal(f.state.chatCreated, true);
    assert.equal(f.calls.created.length, 1);
    assert.equal(f.calls.dispatched.length, 1);
    const [agentId, action, dispatchOptions] = f.calls.dispatched[0];
    assert.equal(agentId, 'agent');
    assert.equal(action.type, providers.providerAction(provider));
    assert.equal(action.payload.chatId, 'chat');
    assert.equal(action.payload.taskId, 'task');
    assert.equal(action.payload.resume, false);
    assert.equal(dispatchOptions.actionId, 'action');
    assert.deepEqual(f.calls.triggered, ['action']);
    assert.deepEqual(f.calls.failed, []);
  });
}

for (const [label, task] of [
  ['ordinary ready task', {}],
  ['nonblocking setup still running', { setup_status: 'running' }],
  ['blocking steps completed while other setup continues', { setup_blocking: 1, setup_status: 'blocking_succeeded' }],
  ['all blocking setup succeeded', { setup_blocking: true }],
  ['blocking setup completed with nonblocking warnings', { setup_blocking: 1, setup_status: 'warning', status: 'ready_with_warnings' }],
]) {
  test(`${label} remains runnable`, async () => {
    const f = fixture({ task });
    await f.run();
    assert.equal(f.state.status, 'running');
    assert.equal(f.calls.dispatched.length, 1);
  });
}

for (const [label, task, reason] of [
  ['worktree creating', { worktree_status: 'creating' }, /工作区尚未就绪/],
  ['worktree failed despite ready display status', { worktree_status: 'failed' }, /工作区尚未就绪/],
  ['blocking setup pending', { setup_blocking: 1, setup_status: 'pending', status: 'preparing' }, /阻塞初始化尚未完成/],
  ['blocking setup running despite warning display status', { setup_blocking: true, setup_status: 'running', status: 'ready_with_warnings' }, /阻塞初始化尚未完成/],
  ['blocking setup cancelled', { setup_blocking: 1, setup_status: 'cancelled' }, /阻塞初始化尚未完成/],
  ['blocking setup failed with detail', { setup_blocking: 1, setup_status: 'failed', setup_error: 'install failed', status: 'setup_failed' }, /^install failed$/],
  ['blocking setup failed without detail', { setup_blocking: 1, setup_status: 'failed' }, /阻塞初始化失败/],
  ['archived task', { archived_at: '2026-10-28T00:00:00Z' }, /已归档或正在删除/],
  ['deleting task', { status: 'deleting' }, /已归档或正在删除/],
  ['partially deleted task', { status: 'delete_failed' }, /已归档或正在删除/],
]) {
  test(`${label} fails before creating or dispatching a chat`, async () => {
    const f = fixture({ task });
    await f.run();
    assert.equal(f.state.status, 'failed');
    assert.match(f.state.error, reason);
    assert.equal(f.state.chatCreated, false);
    assert.equal(f.state.chatId, null);
    assert.equal(f.calls.created.length, 0);
    assert.equal(f.calls.dispatched.length, 0);
    assert.equal(f.calls.events.length, 0);
    assert.equal(f.calls.triggered.length, 0);
    assert.equal(f.calls.failed.length, 1);
    assert.equal(f.calls.failed[0].error, f.state.error);
    assert.equal(f.calls.disabled.length, 0);
  });
}

test('warning readiness cannot bypass task ownership or DevBox access', async () => {
  for (const options of [
    { missingTask: true },
    { task: { agent_id: 'different-agent', status: 'ready_with_warnings' } },
    { canUse: false },
  ]) {
    const f = fixture(options);
    await f.run();
    assert.equal(f.state.status, 'failed');
    assert.equal(f.calls.created.length, 0);
    assert.equal(f.calls.dispatched.length, 0);
    assert.deepEqual(f.calls.disabled, [['schedule', 'agent', 'task']]);
  }
});

test('concurrent and repeated attempts for the same claimed run dispatch only once', async () => {
  const f = fixture({ task: { status: 'ready_with_warnings', setup_status: 'warning' } });
  await Promise.all([f.run(), f.run()]);
  await f.run();
  assert.equal(f.state.status, 'running');
  assert.equal(f.calls.created.length, 1);
  assert.equal(f.calls.dispatched.length, 1);
  assert.deepEqual(f.calls.triggered, ['action']);
});

for (const options of [
  { dispatch: { ok: false, status: 504, body: { error: 'timeout' } } },
  { dispatchError: 'connection lost after dispatch' },
]) {
  test(`uncertain dispatch remains unknown (${options.dispatchError ?? '504'})`, async () => {
    const f = fixture({ ...options, task: { status: 'ready_with_warnings', setup_status: 'warning' } });
    await f.run();
    await f.run();
    assert.equal(f.state.status, 'unknown');
    assert.match(f.state.error, /派发结果未知/);
    assert.equal(f.state.chatCreated, true);
    assert.equal(f.chats.size, 1);
    assert.equal(f.calls.dispatched.length, 1);
    assert.deepEqual(f.calls.failed, []);
    assert.deepEqual(f.calls.triggered, []);
  });
}

test('definitive dispatch rejection clears the chat and retains failure history', async () => {
  const f = fixture({ dispatch: { ok: false, status: 409, body: { error: 'agent unavailable' } } });
  await f.run();
  assert.equal(f.state.status, 'failed');
  assert.equal(f.state.error, 'agent unavailable');
  assert.equal(f.state.chatCreated, false);
  assert.equal(f.state.chatId, null);
  assert.equal(f.chats.size, 0);
  assert.equal(f.calls.dispatched.length, 1);
  assert.equal(f.calls.failed.length, 1);
});

test('manual runs reuse normal dispatch and mark only their prompt as user-triggered', async () => {
  for (const trigger_source of ['manual', 'scheduled', undefined]) {
    const f = fixture({ schedule: { trigger_source } });
    await f.run();
    assert.equal(f.state.status, 'running');
    assert.equal(f.calls.created[0].title, '12-08 巡检');
    const event = f.calls.events.find((event) => event.eventName === 'prompt_submitted');
    assert.equal(event.properties.trigger, trigger_source === 'manual' ? 'user' : 'scheduled');
    assert.equal(f.calls.dispatched.length, 1);
    assert.equal(f.calls.triggered.length, 1);
  }
});
