import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import test from 'node:test';
import { fixture, load, chatSettings, providerAction } from './subagent-stop-harness.mjs';

const noop = async () => {};
const analytics = { analyticsEventId: () => 'event', recordAnalyticsBestEffort: noop,
  markAnalyticsEventSucceededBestEffort: noop, deleteAnalyticsEventBestEffort: noop };
const providers = { providerAction, isAppServerProvider: (p) => p !== 'claude-code',
  isChatProvider: (p) => ['codex', 'claude-code', 'traex', 'pi'].includes(p) };

for (const provider of ['claude-code', 'codex', 'traex', 'pi']) {
 for (const failedPause of [false, true]) {
  test(`${provider}: normal private Bot continuation resumes the stopped Chat outside the FIFO (pause write failed: ${failedPause})`, async () => {
    const h = fixture(provider);
    h.main.title = 'Bot Chat';
    h.failPauseWrites = failedPause ? 1 : 0;
    await h.control.stopWithSubagentInjectionsPaused(h.main.chat_id, noop);
    const actionId = crypto.randomUUID();
    let dispatched = 0;
    const dispatcher = load('module/user-bot-gateway/dispatcher.ts', {
      'node:crypto': crypto,
      '../tasks/subagent-injection-control': h.control,
      '../tasks/app-server': { chatSettings }, '../tasks/providers': providers,
      '../tasks/turn-context': { botTurnContext: async () => ({}) },
      '../tasks/subagent-policy': { prepareSubagentTurn: async () => false },
      '../tasks/registry': { getChatById: async () => structuredClone(h.main),
        getTask: async () => ({ task_id: 'task', agent_id: 'agent', status: 'ready', repos: [] }),
        updateChatSettings: noop, touchChatUserMessage: noop },
      '../tasks/chat-working-directory-settings': { saveChatWorkingDirectory: noop },
      '../tasks/resources': { markResourcesUsed: noop },
      '../tasks/chat-message-queue': { enqueueChatMessage: () => assert.fail('private continuation is direct') },
      '../analytics/events': analytics,
      '../analytics/bot-links': { createTrackedBotLink: () => ({ url: 'https://example.test/chat' }) },
      '../agents/registry': { dispatchAction: async (_id, action, options) => {
        dispatched++;
        assert.equal(action.payload.chatId, h.main.chat_id);
        assert.equal(action.payload.resume, true);
        assert.equal(action.type, providerAction(provider));
        assert.equal(options.actionId, actionId);
        assert.ok(h.settings.subagentInjectionResumeRequests[actionId]);
        return { ok: true, status: 200, body: {} };
      } },
      './group-worktrees': { getGroupWorktreeBinding: async () => null },
      './reply-routing.mjs': { decideBotReplyRouting: () => ({ resumeReferencedChat: false }) },
      './attachment-policy': { selectRequestAttachmentRefs: () => ({ current: [], quoted: [] }), strictMap: async () => [] },
      './store': { getBotConversation: async () => ({ current_chat_id: h.main.chat_id }),
        botMessageContent: () => '继续', botMessageAttachmentRefs: () => [],
        markBotMessageDispatching: noop, queueBotProcessingCard: noop, markBotMessageRunning: noop,
        settleBotTurn: noop, failBotMessage: noop, completeBotCommand: noop },
    });
    const result = await dispatcher.processBotMessage({ id: 1, action_id: actionId, chat_type: 'p2p' }, {
      ownerSsoId: 'owner', agentId: 'agent', taskId: 'task', provider,
    });
    assert.equal(result.kind, 'dispatched', result.reason);
    assert.equal(dispatched, 1);
    assert.equal(h.settings.subagentInjectionPauseId, undefined);
    await h.control.retryPendingSubagentStops();
    assert.equal(h.settings.subagentInjectionPauseId, undefined);
  });
 }
}

for (const accepted of [true, false]) {
  test(`platform Bot prompt card ${accepted ? 'resumes after acceptance' : 'retains pause after rejection'}`, async () => {
    const h = fixture();
    await h.control.stopWithSubagentInjectionsPaused(h.main.chat_id, noop);
    const actionId = crypto.randomUUID();
    const runtime = load('module/lark/card-interaction-runtime.ts', {
      '../tasks/subagent-injection-control': h.control, '../tasks/app-server': { chatSettings },
      '../tasks/providers': providers, '../analytics/events': analytics,
      '../tasks/subagent-policy': { prepareSubagentTurn: async () => false, subagentFullAccess: () => false },
      '../tasks/registry': { touchChatUserMessage: noop },
      '../agents/registry': { dispatchAction: async () => {
        assert.ok(h.settings.subagentInjectionResumeRequests[actionId]);
        return { ok: accepted };
      } },
      './card-interaction-policy': { classifyCardDispatch: () => 'rejected' },
    }, '\nexport { dispatchPrompt as dispatchTestPrompt };');
    await runtime.dispatchTestPrompt({ submission_action_id: actionId, chat_id: h.main.chat_id }, '继续', {
      chat: structuredClone(h.main), task: { agent_id: 'agent' },
    });
    assert.equal(Boolean(h.settings.subagentInjectionPauseId), !accepted);
  });
}

for (const newChat of [false, true]) {
  test(`User Bot form ${newChat ? 'creates a Chat without inherited Stop fences' : 'resumes its original Chat'}`, async () => {
    const h = fixture();
    await h.control.stopWithSubagentInjectionsPaused(h.main.chat_id, noop);
    const sourcePause = h.settings.subagentInjectionPauseId;
    const actionId = crypto.randomUUID();
    let created, dispatched = 0;
    const runtime = load('module/user-bot-gateway/notify-form-interactions.ts', {
      'node:crypto': crypto, '../tasks/subagent-injection-control': h.control,
      '../tasks/app-server': { chatSettings }, '../tasks/providers': providers,
      '../tasks/claude': { getInteractiveChatContext: async () => ({ chat: structuredClone(h.main), task: { agent_id: 'agent' } }) },
      '../tasks/turn-context': { userTurnContext: async () => ({}), firstTurnContextPrompt: () => '' },
      '../tasks/chat-context-prompt': { buildWeaconChatContextSystemPrompt: () => '' },
      '../tasks/registry': {
        getChatById: async () => created ?? null,
        createChat: async (input) => { created = { ...input, chat_id: actionId, session_id: null, settings_json: input.settings }; },
        getTaskRequirementPrompt: async () => '', setInitialChatTitle: noop, touchChatUserMessage: noop, updateChatSession: noop,
      },
      '../user-bots/credentials': { decryptBotSecret: (value) => value },
      '../rds': { executeWeacon: noop, queryOneWeaconRow: async () => ({ owner_sso_id: 'owner' }) },
      '../analytics/events': analytics,
      '../bot/notify-form': {
        parseNotifyFormSchema: () => ({ actions: [{ type: 'submit_prompt', key: 'continue', conversationKind: newChat ? 'new_chat' : 'resume_chat' }] }),
        renderNotifyFormPrompt: () => 'continue',
      },
      '../lark/card-interaction-policy': { classifyCardDispatch: () => 'accepted' },
      '../agents/registry': { dispatchAction: async (_agent, action) => {
        dispatched++;
        assert.equal(action.payload.resume, !newChat);
        if (!newChat) assert.ok(h.settings.subagentInjectionResumeRequests[actionId]);
        return { ok: true, body: { result: { sessionId: 'native' } } };
      } },
    }, '\nexport { dispatchQueued as dispatchTestForm };');
    await runtime.dispatchTestForm({ submission_action_id: actionId, submission_action_key: 'continue',
      provider: 'codex', task_id: 'task', chat_id: h.main.chat_id, agent_id: 'agent',
      schema_encrypted: '{}', answers_encrypted: '{}', owner_sso_id: 'owner', attempt_count: 0 });
    assert.equal(dispatched, 1);
    if (newChat) {
      assert.equal(created.settings_json.subagentInjectionPauseId, undefined);
      assert.equal(created.settings_json.subagentInjectionResumeRequests, undefined);
      assert.equal(h.settings.subagentInjectionPauseId, sourcePause);
    } else assert.equal(h.settings.subagentInjectionPauseId, undefined);
  });
}
