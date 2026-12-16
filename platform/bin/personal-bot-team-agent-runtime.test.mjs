import assert from 'node:assert/strict';
import * as crypto from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import ts from 'typescript';
import * as agentAssets from '../app/lib/agentAssets.ts';
import * as providers from '../module/tasks/providers.ts';
import * as replyRouting from '../module/user-bot-gateway/reply-routing.mjs';
import { botDispatcherTestModules } from './bot-dispatcher-test-modules.mjs';

function load(path, modules = {}) {
  const source = readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  });
  const exports = {};
  new Function('exports', 'require', outputText)(exports, (name) => modules[name] ?? {});
  return exports;
}

const ownerSsoId = 'owner-sso';
const teamAgent = {
  id: 18,
  globalId: 90,
  scope: 'team',
  unifiedVersion: 'agent:1',
  name: '团队 Agent',
  defaultProvider: 'pi',
  updatedAt: '2026-12-01T00:00:00.000Z',
  agentsMd: 'Read the team playbook.',
  skills: [{ path: 'workflow/SKILL.md', content: 'Team workflow' }],
  files: [
    { path: 'skills/workflow/SKILL.md', content: 'Team workflow' },
    { path: 'wiki/diagram.bin', content: 'AAE=', encoding: 'base64' },
  ],
};
const personalAgent = {
  ...teamAgent, id: 19, globalId: 91, scope: 'personal', name: '个人 Agent', agentsMd: 'Use the personal workflow.',
};
const nativeCapabilities = { agentChat: 1, agentAssets: 1, agentChatPreservesTaskOverlay: 1 };

function fixture(boundAgent = teamAgent) {
  const config = {
    id: 11, scope: 'user', teamId: null, ownerSsoId, worktreeAgentId: 'personal-devbox',
    worktreeProvider: 'codex', agentConfigId: boundAgent.globalId,
    worktreeTeamAgentConfigId: boundAgent.scope === 'team' ? boundAgent.id : null,
    configVersion: 1, appId: 'cli_bot', systemPrompt: 'Bot fallback prompt',
  };
  const row = { id: 1, bot_id: config.id, conversation_id: 2, chat_type: 'group',
    sender_sso_id: ownerSsoId, feishu_chat_id: 'oc_group', feishu_message_id: 'om_message' };
  const task = { task_id: 'task', agent_id: config.worktreeAgentId, status: 'ready', repos: [] };
  const chat = { chat_id: 'chat', task_id: task.task_id, provider: config.worktreeProvider,
    owner_sso_id: ownerSsoId, title: 'Existing title', settings_json: {}, session_id: null };
  const created = [], dispatched = [], queued = [], clearedSessions = [], settled = [], running = [], publishedSessions = [];
  const accessChecks = [], probes = [], deferred = [], dispatchClaims = [], legacyValidations = [];
  const state = { role: 'member', capabilityFlags: nativeCapabilities };
  const email = 'owner@example.test';
  const teamId = 7;
  class UserAgentConfigError extends Error {
    constructor(message, status, code) { super(message); this.status = status; this.code = code; }
  }
  const bindings = load('module/user-bots/agent-config-bindings.ts', {
    '../auth/users': { getUserBySsoId: async (id) => ({ sso_id: id, email, username: 'owner' }) },
    '../agent-configs/access': { requireTeamAgentAccess: async (actor, id, write) => {
      accessChecks.push({ actor, id, write });
      if (!state.role) throw new UserAgentConfigError('Not a team member', 404, 'TEAM_NOT_FOUND');
      return state.role;
    } },
    '../agent-configs/files': { UserAgentConfigError },
    '../agent-configs/store': {
      globalConfigRow: async (id) => id === config.agentConfigId
        ? { type: boundAgent.scope, team_id: boundAgent.scope === 'team' ? teamId : null, legacy_id: boundAgent.id } : null,
      readConfig: async (actor, owner, id) => {
        assert.equal(actor.ssoId, ownerSsoId);
        assert.deepEqual(owner, { type: 'team', teamId });
        assert.equal(id, teamAgent.id);
        return teamAgent;
      },
      resolvePersonalConfig: async (owner, id) => {
        assert.equal(owner, ownerSsoId);
        assert.equal(id, boundAgent.id);
        return boundAgent;
      },
    },
    './config-errors': load('module/user-bots/config-errors.ts'),
  });
  const noOp = async () => {};
  const modules = botDispatcherTestModules({
    'node:crypto': crypto,
    '../../app/lib/agentAssets': agentAssets,
    '../user-bots/agent-config-bindings': bindings,
    '../user-bots/global-system-prompt': { getUserBotGlobalSystemPrompt: async () => '' },
    '../tasks/providers': providers,
    '../tasks/app-server': { chatSettings: () => ({}) },
    '../tasks/chat-context-prompt': { buildWeaconChatContextSystemPrompt: () => '' },
    '../tasks/turn-context': { botTurnContext: async () => null, firstTurnContextPrompt: () => '' },
    '../tasks/subagent-injection-control': { captureSubagentInjectionPause: () => null, dispatchUserTurn: (_chat, run) => run() },
    '../tasks/subagent-policy': { prepareSubagentTurn: async () => false },
    '../tasks/registry': { getTask: async (_owner, taskId) => ({ ...task, task_id: taskId }), getChatById: async () => chat,
      getTaskRequirementPrompt: async () => '', updateChatSettings: noOp, touchChatUserMessage: noOp,
      reserveChatSession: async (id, sessionId) => {
        assert.equal(id, chat.chat_id);
        if (chat.session_id) return false;
        chat.session_id = sessionId;
        return true;
      }, clearMissingChatSession: async (id, sessionId) => {
        clearedSessions.push([id, sessionId]);
        if (id !== chat.chat_id || chat.session_id !== sessionId) return false;
        chat.session_id = null;
        return true;
      }, updateChatSession: async (id, sessionId) => {
        publishedSessions.push([id, sessionId]);
        chat.session_id = sessionId;
      } },
    '../tasks/resources': { markResourcesUsed: noOp, uploadChatResourceBytes: async (owner, id, file) => {
      assert.deepEqual([owner, id], [ownerSsoId, chat.chat_id]);
      return { resourceId: file.fileName, kind: 'image' };
    } },
    './attachments': { imageFileName: (ref) => ref.fileName },
    '../tasks/chat-message-queue': { enqueueChatMessageInTransaction: async (_tx, input) => queued.push(input), drainChatMessageQueue: noOp },
    '../rds': { withWeaconTransaction: (run) => run({}), queryOneWeaconRow: async (sql) => {
      assert.match(sql, /weacon_action_dispatches/);
      return state.actionRecorded ? { action_id: 'replayed-action' } : null;
    } },
    '../rds/schema': { ensureChatMessageQueueSchema: noOp },
    '../analytics/events': { analyticsEventId: (_name, id) => id, recordAnalyticsBestEffort: noOp, markAnalyticsEventSucceededBestEffort: noOp },
    '../analytics/bot-links': { createTrackedBotLink: () => ({ url: 'https://example.test' }), publicBotTasksUrl: () => 'https://example.test' },
    '../agents/registry': { dispatchAction: async (agentId, request, options) => {
      if (request.type === 'aiagent-capabilities') {
        probes.push({ agentId, options });
        return state.probeResult ?? { ok: true, body: { ok: true, result: { ...state.capabilityFlags,
          providers: { [config.worktreeProvider]: { available: true } } } } };
      }
      if (options.guardLegacyBotOverlay) assert.equal(legacyValidations.at(-1)?.actionId, options.actionId);
      dispatched.push({ agentId, request, options });
      if (state.dispatchError) throw state.dispatchError;
      return state.dispatchResult ?? { ok: true, body: {} };
    } },
    './attachment-policy': load('module/user-bot-gateway/attachment-policy.ts'),
    './group-tasks-resume': { GroupTasksEnqueueUnknownError: class extends Error {} },
    './group-worktrees': { getGroupWorktreeBinding: async () => ({ task_id: state.groupTaskId ?? task.task_id, agent_id: task.agent_id }) },
    './reply-routing.mjs': replyRouting,
    './store': { getBotConversation: async () => ({ conversation_id: row.conversation_id }), botMessageContent: () => 'Run the workflow',
      botMessageAttachmentRefs: () => state.attachments ?? [], createAndBindBotChat: async (input) => {
        created.push(input);
        chat.chat_kind ??= input.agentChat && input.agentChat.chatKind !== 'task-chat' ? 'agent-chat' : 'task-chat';
        return chat.chat_id;
      }, hasPinnedLegacyBotAgentChat: async (chatId, sourceMessageId) => {
        assert.deepEqual([chatId, sourceMessageId], [chat.chat_id, row.id]);
        return state.pinnedLegacy === true;
      }, markBotMessageDispatching: async (input) => {
        dispatchClaims.push(input);
        return state.dispatchClaimed ?? true;
      }, validateLegacyBotAgentFirstTurn: async (input) => {
        legacyValidations.push(input);
        assert.equal(input.actionId, dispatchClaims.at(-1)?.actionId);
        if (state.validationError) throw state.validationError;
      },
      queueBotProcessingCard: noOp, markBotMessageRunning: async (id) => running.push(id), completeBotCommand: noOp, failBotMessage: noOp,
      settleBotTurn: async (actionId, result) => settled.push([actionId, result]),
      deferBotMessage: async (...args) => deferred.push(args), markBotMessageQueuedForChat: noOp, queueBotQueuedCard: noOp,
      resolveReferencedBotTurn: async ({ sentMessageId }) => sentMessageId === 'om_forward' ? null
        : { taskId: task.task_id, chatId: chat.chat_id, provider: chat.provider, content: 'Earlier answer' } },
  });
  const { processBotMessage } = load('module/user-bot-gateway/dispatcher.ts', modules);
  return { row, config, chat, state, email, teamId, accessChecks, probes, deferred, created, dispatched, queued, legacyValidations,
    clearedSessions, settled, running, publishedSessions, processBotMessage };
}

test('a triggered group forward delivers its contents as a quote, and fails before dispatch without them', async () => {
  const f = fixture();
  const row = { ...f.row, message_type: 'merge_forward' };
  const failed = await f.processBotMessage(row, f.config, undefined, undefined, undefined, async () => null);
  assert.equal(failed.kind, 'failed');
  assert.match(failed.reason, /合并转发/);
  assert.equal(f.created.length, 0);
  assert.equal(f.dispatched.length, 0);
  const result = await f.processBotMessage(row, f.config, undefined, undefined, undefined, async (chatId, id) => {
    assert.equal(chatId, row.feishu_chat_id);
    assert.equal(id, row.feishu_message_id);
    return { text: '转发记录 /archive', attachments: [] };
  });
  assert.equal(result.kind, 'dispatched', result.reason);
  const { text, resources } = f.dispatched[0].request.payload;
  assert.match(text, /<\/feishu-current-request>[\s\S]*<feishu-quoted-message[^>]*>\n转发记录 \/archive\n<\/feishu-quoted-message>/);
  assert.deepEqual(resources, []);
});

test('replying to a forward includes the current image before available quote images and reports missing parts', async () => {
  const f = fixture();
  const ref = (id) => ({ type: 'image', messageId: id, fileName: id + '.png', fileKey: 'key_' + id });
  f.state.attachments = [ref('current')];
  const quoted = [1, 2].map((index) => ({ ...ref('child' + index), quotedPart: { index, botUpload: false } }));
  const result = await f.processBotMessage({ ...f.row, feishu_parent_message_id: 'om_forward' }, f.config, undefined, undefined,
    async (refs, mode) => (mode === 'quoted' ? refs.slice(1) : refs).map((entry) => ({
      ...entry, bytes: Buffer.from('sample'), mimeType: 'image/png',
    })), async () => ({ text: 'CreationX 卡片正文', attachments: quoted }));
  assert.equal(result.kind, 'dispatched', result.reason);
  const { text, resources } = f.dispatched[0].request.payload;
  assert.deepEqual(resources.map((entry) => entry.resourceId), ['current.png', 'child2.png']);
  assert.match(text, /<feishu-quoted-message[^>]*>\nCreationX 卡片正文\n<\/feishu-quoted-message>/);
  assert.match(text, /#2 对应本轮第 2 个附件/);
  assert.match(text, /#1 未能从飞书读取/);
  assert.doesNotMatch(text, /key_child/);
});

test('a personal Bot pins the Team Agent for the common dispatcher on the first topic turn', async () => {
  const f = fixture();
  f.config.allowGroupMentionsFromOthers = true;
  f.config.allowCrossTeamGroupMentions = true;
  const result = await f.processBotMessage({ ...f.row, feishu_chat_mode: 'topic', trigger_source: 'topic_created' },
    f.config, undefined, async () => ({ scope: 'topic', threadId: 'omt_topic', text: '' }));
  assert.equal(result.kind, 'dispatched', result.reason);
  const [{ agentId, request, options }] = f.dispatched;
  assert.equal(agentId, f.config.worktreeAgentId);
  assert.ok(f.accessChecks.some(({ actor, id }) => actor.ssoId === ownerSsoId && actor.email === f.email && id === f.teamId));
  assert.equal(request.type, 'task-chat-send-codex');
  assert.equal(f.created[0].provider, 'codex');
  assert.deepEqual(f.created[0].agentChat.config, teamAgent);
  assert.equal(f.created[0].agentChat.actorSsoId, ownerSsoId);
  assert.equal(f.created[0].agentChat.allowCrossTeam, true);
  assert.equal(request.payload.requirementSystemPrompt, undefined);
  assert.equal(request.payload.taskAgentRuntime, undefined);
  assert.equal(options.botAgentFirstTurn.botId, f.config.id);
  assert.equal(options.botAgentFirstTurn.messageId, f.row.id);
  assert.equal(options.botAgentFirstTurn.systemPromptSuffix.includes(f.row.feishu_chat_id), true);
  assert.doesNotMatch(options.botAgentFirstTurn.systemPromptSuffix, /Bot fallback prompt/);
});

test('an older DevBox starts a personal Bot Chat with complete assets and can resume the original session', async () => {
  const f = fixture(personalAgent);
  f.state.capabilityFlags = { agentAssets: 1, agentChat: 1 };
  f.state.dispatchResult = { ok: true, body: { result: { sessionId: 'legacy-session' } } };
  const result = await f.processBotMessage(f.row, f.config);
  assert.equal(result.kind, 'dispatched', result.reason);
  assert.equal(f.created[0].agentChat.chatKind, 'task-chat');
  assert.equal(f.probes[0].agentId, f.config.worktreeAgentId);
  assert.equal(f.probes[0].options.persist, false);
  const [{ request, options }] = f.dispatched;
  assert.equal(request.type, 'task-chat-send-codex');
  assert.equal(request.payload.resume, false);
  assert.equal(request.payload.taskAgentRuntime.chatScoped, undefined);
  assert.deepEqual(request.payload.taskAgentRuntime.files, personalAgent.files);
  assert.equal(request.payload.taskAgentRuntime.agentsMd, personalAgent.agentsMd);
  assert.match(request.payload.requirementSystemPrompt, /agent-runtime\/files/);
  assert.equal(options.guardLegacyBotOverlay, true);
  assert.equal(options.botAgentFirstTurn, undefined);
  assert.deepEqual(f.legacyValidations, [{ chatId: result.chatId, conversationId: f.row.conversation_id,
    taskId: f.chat.task_id, ownerSsoId, provider: 'codex', sourceMessageId: f.row.id, actionId: result.actionId,
    agentChat: f.created[0].agentChat }]);
  f.state.probeResult = { ok: false, body: { error: 'offline' } };
  const reply = await f.processBotMessage({ ...f.row, id: f.row.id + 1, feishu_parent_message_id: 'om_reply' }, f.config);
  assert.equal(reply.kind, 'queued', reply.reason);
  assert.equal(f.created.length, 1);
  assert.equal(f.probes.length, 1);
  assert.equal(f.queued[0].chat.chat_id, result.chatId);
  assert.equal(f.queued[0].chat.session_id, 'legacy-session');
  assert.equal(f.queued[0].payload.taskAgentRuntime, undefined);
  assert.equal(f.legacyValidations.length, 1);
});

test('an older DevBox without file assets receives the original personal Bot prompt and text Skills', async () => {
  const simpleAgent = { ...personalAgent, files: personalAgent.files.slice(0, 1) };
  const f = fixture(simpleAgent);
  f.state.capabilityFlags = {};
  const result = await f.processBotMessage(f.row, f.config);
  assert.equal(result.kind, 'dispatched', result.reason);
  assert.equal(f.created[0].agentChat.chatKind, 'task-chat');
  const { request, options } = f.dispatched[0];
  assert.deepEqual(request.payload.taskAgentRuntime, {
    agentConfigId: simpleAgent.id, revision: simpleAgent.updatedAt, skills: simpleAgent.skills,
  });
  assert.match(request.payload.requirementSystemPrompt, /<bound-user-agent[^>]*>\nUse the personal workflow\./);
  assert.doesNotMatch(request.payload.requirementSystemPrompt, /agent-runtime\/files|Bot fallback prompt/);
  assert.equal(options.guardLegacyBotOverlay, true);
});

test('an upgraded DevBox starts a new native personal Bot Chat and keeps an already selected legacy Chat', async () => {
  const f = fixture(personalAgent);
  const result = await f.processBotMessage(f.row, f.config);
  assert.equal(result.kind, 'dispatched', result.reason);
  assert.equal(f.chat.chat_kind, 'agent-chat');
  assert.ok(f.dispatched[0].options.botAgentFirstTurn);
  assert.equal(f.dispatched[0].request.payload.taskAgentRuntime, undefined);

  const retry = fixture(personalAgent);
  retry.chat.chat_kind = 'task-chat';
  const retried = await retry.processBotMessage({ ...retry.row, target_chat_id: retry.chat.chat_id }, retry.config);
  assert.equal(retried.kind, 'dispatched', retried.reason);
  assert.equal(retried.chatId, retry.chat.chat_id);
  assert.equal(retry.created[0].agentChat.chatKind, 'task-chat');
  assert.equal(retry.dispatched[0].options.botAgentFirstTurn, undefined);
  assert.deepEqual(retry.dispatched[0].request.payload.taskAgentRuntime.files, personalAgent.files);
});

test('an inbox retry whose pinned legacy Agent binding was removed does not create a replacement Chat', async () => {
  const f = fixture(personalAgent);
  f.chat.chat_kind = 'task-chat';
  f.state.pinnedLegacy = true;
  f.config.agentConfigId = null;
  const result = await f.processBotMessage({ ...f.row, target_chat_id: f.chat.chat_id }, f.config);
  assert.equal(result.kind, 'failed');
  assert.match(result.reason, /绑定已变化/);
  assert.deepEqual(f.created, []);
  assert.deepEqual(f.dispatched, []);
  assert.deepEqual(f.probes, []);
});

test('an explicit card retry does not replace a pinned legacy Agent Chat after its group changes Tasks', async () => {
  const f = fixture(personalAgent);
  f.chat.chat_kind = 'task-chat';
  f.state.pinnedLegacy = true;
  f.state.groupTaskId = 'new-group-task';
  const result = await f.processBotMessage({ ...f.row, card_action_conversation_kind: 'new_chat',
    target_chat_id: f.chat.chat_id, target_task_id: f.chat.task_id, target_provider: f.chat.provider }, f.config);
  assert.equal(result.kind, 'failed');
  assert.match(result.reason, /绑定已变化|工作区/);
  assert.deepEqual(f.created, []);
  assert.deepEqual(f.dispatched, []);
  assert.deepEqual(f.probes, []);
});

test('unsafe or unconfirmed DevBox capability never creates a first Bot Chat', async () => {
  const team = fixture();
  team.state.capabilityFlags = { agentAssets: 1, agentChat: 1 };
  const denied = await team.processBotMessage(team.row, team.config);
  assert.equal(denied.kind, 'failed');
  assert.match(denied.reason, /团队 Agent 群聊需要支持会话资产隔离/);
  assert.deepEqual(team.created, []);
  assert.deepEqual(team.dispatched, []);

  const personal = fixture(personalAgent);
  personal.state.capabilityFlags = {};
  const unsupported = await personal.processBotMessage(personal.row, personal.config);
  assert.equal(unsupported.kind, 'failed');
  assert.match(unsupported.reason, /旧协议无法完整加载/);
  assert.deepEqual(personal.created, []);
  assert.deepEqual(personal.dispatched, []);

  personal.state.probeResult = { ok: false, body: { error: 'offline' } };
  const unavailable = await personal.processBotMessage({ ...personal.row, age_seconds: 10 }, personal.config);
  assert.equal(unavailable.kind, 'deferred');
  assert.match(unavailable.reason, /暂时无法确认开发机对话能力/);
  assert.deepEqual(personal.deferred, [[personal.row.id, unavailable.reason, 5]]);
  const expired = await personal.processBotMessage({ ...personal.row, age_seconds: 90 }, personal.config);
  assert.equal(expired.kind, 'failed');
  assert.equal(expired.reason, unavailable.reason);
  assert.deepEqual(personal.created, []);
  assert.deepEqual(personal.dispatched, []);
});

test('legacy Bot first dispatch stops when its message claim or live binding is lost', async () => {
  const unclaimed = fixture(personalAgent);
  unclaimed.state.capabilityFlags = { agentAssets: 1 };
  unclaimed.state.dispatchClaimed = false;
  const deferred = await unclaimed.processBotMessage(unclaimed.row, unclaimed.config);
  assert.equal(deferred.kind, 'deferred');
  assert.deepEqual(unclaimed.legacyValidations, []);
  assert.deepEqual(unclaimed.dispatched, []);

  const revoked = fixture(personalAgent);
  revoked.config.worktreeProvider = revoked.chat.provider = 'pi';
  revoked.state.capabilityFlags = { agentAssets: 1 };
  revoked.state.validationError = new Error('Bot 的 Agent 绑定已变化，请重新发送');
  const denied = await revoked.processBotMessage(revoked.row, revoked.config);
  assert.equal(denied.kind, 'failed');
  assert.match(denied.reason, /Bot 的 Agent 绑定已变化/);
  assert.equal(revoked.legacyValidations.length, 1);
  assert.deepEqual(revoked.dispatched, []);
  assert.equal(revoked.chat.session_id, null);
  assert.equal(revoked.clearedSessions.length, 1);
});

test('a temporary failure in legacy dispatch preflight retains the same action, Chat, and provider reservation', async () => {
  const f = fixture(personalAgent);
  f.config.worktreeProvider = f.chat.provider = 'pi';
  f.state.capabilityFlags = { agentAssets: 1 };
  f.state.dispatchResult = { ok: false, status: 503, notDispatched: true, body: {
    code: 'BOT_AGENT_CAPABILITY_UNAVAILABLE', error: '暂时无法确认开发机会话资产能力，请稍后重试',
  } };
  const result = await f.processBotMessage({ ...f.row, age_seconds: 10 }, f.config);
  const { actionId } = f.dispatched[0].options;
  const reservedSession = f.chat.session_id;
  assert.equal(result.kind, 'deferred');
  assert.ok(reservedSession);
  assert.deepEqual(f.deferred, [[f.row.id, result.reason, 5, actionId]]);
  assert.deepEqual(f.clearedSessions, []);
  assert.deepEqual(f.settled, []);
  assert.deepEqual(f.running, []);

  f.state.dispatchResult = undefined;
  const retried = await f.processBotMessage({ ...f.row, age_seconds: 15, target_chat_id: f.chat.chat_id, action_id: actionId }, f.config);
  assert.equal(retried.kind, 'dispatched', retried.reason);
  assert.equal(retried.chatId, f.chat.chat_id);
  assert.equal(f.dispatched[1].options.actionId, actionId);
  assert.equal(f.dispatched[1].request.payload.sessionId, reservedSession);
  assert.equal(f.dispatched[1].request.payload.resume, false);
});

test('an inaccessible Team Agent blocks new group dispatch and is not reloaded during native-session dispatch', async () => {
  const f = fixture();
  f.state.role = null;
  const result = await f.processBotMessage(f.row, f.config);
  assert.equal(result.kind, 'failed');
  assert.match(result.reason, /Agent 配置不存在或已不可访问/);
  assert.equal(f.dispatched.length, 0);
  assert.equal(f.accessChecks.length, 1);

  f.chat.session_id = 'native-session';
  f.chat.chat_kind = 'agent-chat';
  const continued = await f.processBotMessage({ ...f.row, feishu_parent_message_id: 'om_previous_card' }, f.config);
  assert.equal(continued.kind, 'queued', continued.reason);
  assert.equal(f.accessChecks.length, 1);
  assert.equal(f.queued[0].chat.session_id, f.chat.session_id);
  assert.equal(f.queued[0].payload.taskAgentRuntime, undefined);
});

test('an original Bot inbox retry reuses a reservation only before durable dispatch', async () => {
  for (const [actionId, actionRecorded] of [[null, false], ['replayed-action', false], ['replayed-action', true]]) {
    const f = fixture();
    f.config.worktreeProvider = 'pi';
    f.chat.provider = 'pi';
    f.chat.chat_kind = 'agent-chat';
    f.chat.session_id = 'previously-reserved';
    f.state.actionRecorded = actionRecorded;
    const result = await f.processBotMessage({ ...f.row, target_chat_id: f.chat.chat_id, action_id: actionId }, f.config);
    if (actionRecorded) {
      assert.equal(result.kind, 'deferred', result.reason);
      assert.deepEqual(f.dispatched, []);
      continue;
    }
    assert.equal(result.kind, 'dispatched', result.reason);
    const [{ request, options }] = f.dispatched;
    assert.equal(request.type, 'task-chat-send-pi');
    assert.equal(request.payload.sessionId, 'previously-reserved');
    assert.equal(request.payload.resume, false);
    if (actionId) assert.equal(options.actionId, actionId);
    assert.equal(options.botAgentFirstTurn.messageId, f.row.id);
  }
});

test('a Team Agent cannot start outside the group worktree through an explicit card and does not replace an existing card session', async () => {
  const f = fixture();
  const card = { ...f.row, card_action_conversation_kind: 'new_chat', target_task_id: 'outside', target_provider: 'codex' };
  const rejected = await f.processBotMessage(card, f.config);
  assert.equal(rejected.kind, 'failed');
  assert.match(rejected.reason, /当前群聊绑定的工作区/);
  assert.deepEqual(f.created, []);
  assert.deepEqual(f.dispatched, []);

  f.chat.task_id = 'outside';
  f.chat.session_id = 'existing-native';
  const continued = await f.processBotMessage({ ...card, card_action_conversation_kind: 'resume_chat', target_chat_id: f.chat.chat_id }, f.config);
  assert.equal(continued.kind, 'queued', continued.reason);
  assert.equal(f.queued[0].chat.session_id, 'existing-native');
  assert.equal(f.accessChecks.length, 0);
});

test('a failed first-turn attachment download clears the reservation before exposing a reply', async () => {
  const f = fixture();
  f.config.worktreeProvider = f.chat.provider = 'pi';
  f.state.attachments = [{ messageId: f.row.feishu_message_id, fileKey: 'file_key', type: 'file' }];
  let reservedId;
  const result = await f.processBotMessage(f.row, f.config, undefined, undefined, async () => {
    reservedId = f.chat.session_id;
    throw new Error('附件下载失败');
  });
  assert.equal(result.kind, 'failed');
  assert.match(result.reason, /附件下载失败/);
  assert.ok(reservedId);
  assert.deepEqual(f.clearedSessions, [[f.chat.chat_id, reservedId]]);
  assert.equal(f.chat.session_id, null);
  assert.deepEqual(f.dispatched, []);
  assert.equal(f.settled.length, 1);

  const reply = await f.processBotMessage({ ...f.row, feishu_parent_message_id: 'om_first_turn_card' }, f.config);
  assert.equal(reply.kind, 'deferred');
  assert.deepEqual(f.queued, []);
});

test('an uncertain first dispatch retains the reservation without marking acceptance or publishing a session', async () => {
  for (const outcome of [{ ok: false, status: 504, body: { error: 'Agent response timed out' } }, new Error('outcome unknown')]) {
    const f = fixture();
    f.config.worktreeProvider = f.chat.provider = 'pi';
    if (outcome instanceof Error) f.state.dispatchError = outcome;
    else f.state.dispatchResult = outcome;
    const result = await f.processBotMessage(f.row, f.config);
    assert.equal(result.kind, 'deferred');
    assert.match(result.reason, /派发结果尚未确认/);
    assert.equal(f.dispatched.length, 1);
    assert.equal(f.chat.session_id, f.dispatched[0].request.payload.sessionId);
    assert.deepEqual(f.running, []);
    assert.deepEqual(f.publishedSessions, []);
    assert.deepEqual(f.clearedSessions, []);
    assert.deepEqual(f.settled, []);
  }
});

test('a definite dispatch rejection clears the pending reservation', async () => {
  const f = fixture();
  f.config.worktreeProvider = f.chat.provider = 'pi';
  f.state.dispatchResult = { ok: false, status: 409, notDispatched: true, body: { error: '绑定失效' } };
  const result = await f.processBotMessage(f.row, f.config);
  assert.equal(result.kind, 'failed');
  assert.match(result.reason, /绑定失效/);
  assert.deepEqual(f.clearedSessions, [[f.chat.chat_id, f.dispatched[0].request.payload.sessionId]]);
  assert.equal(f.chat.session_id, null);
});
