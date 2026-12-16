import { botDispatcherTestModules } from './bot-dispatcher-test-modules.mjs';
import { callbackPolicyForFixture } from './local-callback-test-modules.mjs';
import { legacyDigitalEmployeeModules } from './digital-employee-test-modules.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import crypto from 'node:crypto';
import ts from 'typescript';

export function load(file, modules = {}, expose = '') {
  if (file === 'module/user-bot-gateway/dispatcher.ts') modules = botDispatcherTestModules(modules);
  const compiled = ts.transpileModule(fs.readFileSync(new URL('../' + file, import.meta.url), 'utf8') + expose, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  modules = { ...legacyDigitalEmployeeModules, ...modules };
  const exports = {};
  const localCallbackPolicy = file === 'app/api/callback/route.ts' ? callbackPolicyForFixture(modules) : null;
  new Function('exports', 'require', compiled)(exports, (name) => name === '@/module/local-chats/callback-policy' ? localCallbackPolicy : modules[name] ?? {});
  return exports;
}
export function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}
export const providerAction = (provider) => provider === 'claude-code' ? 'task-chat-send' : `task-chat-send-${provider}`;
export const chatSettings = (value) => typeof value === 'string' ? JSON.parse(value) : value ?? {};

export function fixture(provider = 'codex') {
  const chatId = crypto.randomUUID();
  const settings = { model: 'retained', cwdPath: 'repo' };
  const main = { chat_id: chatId, task_id: 'task', owner_sso_id: 'owner', session_id: 'native', provider, settings_json: settings };
  const first = [{ subagent_chat_id: 'child', answer: 'first', created_at: '2026-10-28T00:00:00Z' }];
  const resumed = [{ subagent_chat_id: 'child', answer: 'second', run_id: 'round-2', created_at: '2026-10-28T00:01:00Z' }];
  const state = { main, settings, first, resumed, events: [], prepare: async () => true };
  const actionForPath = (value) => JSON.parse(value.slice('$.subagentInjectionResumeRequests.'.length));
  state.failPauseWrites = 0;
  state.failClearWrites = 0;
  state.failIntentWrites = 0;
  const db = {
    queryOneWeaconRow: async (sql, args) => {
      if (sql.includes('JOIN weacon_tasks')) {
        if (args[1] !== chatId || args[2] !== 'task' || args[3] !== provider || args[4] !== 'agent') return null;
        return { pause_id: settings.subagentInjectionResumeRequests?.[actionForPath(args[0])] ?? null };
      }
      return { pause_id: settings.subagentInjectionPauseId ?? null };
    },
    executeWeacon: async (sql, args) => {
      if (sql.includes('JSON_SET') && sql.includes('JSON_REMOVE')) {
        if (state.failPauseWrites-- > 0) throw new Error('pause write unavailable');
        settings.subagentInjectionPauseId = args[0];
        delete settings.subagentInjectionResumeRequests;
      } else if (sql.includes('JSON_SET')) {
        if (state.failIntentWrites-- > 0) throw new Error('intent write unavailable');
        // MySQL JSON_SET cannot create a missing intermediate object. Require
        // writing the whole map, including its first receipt after Stop.
        assert.match(sql, /JSON_SET\(settings_json, '\$\.subagentInjectionResumeRequests',/);
        assert.match(sql, /JSON_MERGE_PATCH\([\s\S]*JSON_OBJECT\(\?, \?\)/);
        if (settings.subagentInjectionPauseId === args[3]) {
          settings.subagentInjectionResumeRequests ??= {};
          settings.subagentInjectionResumeRequests[args[0]] = args[1];
        }
      } else if (sql.includes('JSON_REMOVE')) {
        if (state.failClearWrites-- > 0) throw new Error('resume write unavailable');
        if (settings.subagentInjectionPauseId === args[1]) {
          delete settings.subagentInjectionPauseId;
          delete settings.subagentInjectionResumeRequests;
        }
      } else assert.fail('unexpected control write');
      return { affectedRows: 1 };
    },
  };
  state.newControl = () => load('module/tasks/subagent-injection-control.ts', { 'node:crypto': crypto, '../rds': db });
  state.control = state.newControl();
  state.send = (dispatch, pauseId = state.control.captureSubagentInjectionPause(chatId, settings.subagentInjectionPauseId ?? null), actionId = crypto.randomUUID()) =>
    state.control.dispatchUserTurn(chatId, dispatch, pauseId, actionId);
  state.acknowledge = (actionId, control = state.control, extra = {}) => control.acknowledgeSubagentInjectionResume({
    chatId, taskId: 'task', provider, agentId: 'agent', actionId, ...extra,
  });
  state.newInjector = (control = state.control) => load('module/tasks/subagent-inject.ts', {
    'node:crypto': crypto,
    '../agents/registry': { getAgent: async () => ({}), dispatchAction: async (_id, action, options) => {
      state.events.push(action.payload.subagentInjectionId);
      assert.equal(options.timeoutMs, 8_000, 'Stop must not wait behind a two-minute injection request');
      return state.inject ? state.inject() : { ok: true };
    } },
    './registry': { getChatById: async () => structuredClone(main), getTaskForChatOwner: async () => ({ agent_id: 'agent' }) },
    './providers': { providerAction }, './app-server': { chatSettings },
    './subagent-policy': { subagentFullAccess: () => false, prepareSubagentTurn: () => state.prepare() },
    './subagent-injection-control': control,
    './subagent-runs': { listPendingInjections: async () => first, markSubagentRunInjected: async () => { first.shift(); } },
    './subagent-turns': { listPendingResumeInjections: async () => resumed, markSubagentTurnInjected: async () => { resumed.shift(); } },
  });
  state.injector = state.newInjector();
  return state;
}
