import assert from 'node:assert/strict';
import * as crypto from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import ts from 'typescript';
import * as commands from '../module/user-bot-gateway/commands.ts';
import * as replyRouting from '../module/user-bot-gateway/reply-routing.mjs';

function load(name, modules, sourceSuffix = '') {
  const source = readFileSync(new URL(`../module/user-bot-gateway/${name}.ts`, import.meta.url), 'utf8');
  const { outputText } = ts.transpileModule(source + sourceSuffix, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  });
  const exports = {};
  new Function('exports', 'require', 'process', outputText)(exports, (key) => modules[key] ?? {}, {
    env: { WEACON_USER_BOT_GATEWAY_ENABLED: '0' },
  });
  return exports;
}

test('forwarded commands cannot bypass group triggers or sender checks, and private forwards stay unsupported', () => {
  const { classifyIncomingBotMessage } = load('store', {
    './commands': commands, './command-policy': { commandNeedsGroupTarget: commands.botCommandNeedsGroupTarget },
  });
  const classify = (extra) => classifyIncomingBotMessage({
    chatType: 'group', senderKind: 'user', senderOpenId: 'ou_owner', ownerOpenId: 'ou_owner', ownerSsoId: 'owner',
    groupTargetReady: true, mentionedBot: true, messageType: 'merge_forward', content: '/archive', ...extra,
  });
  assert.equal(classify().status, 'queued');
  assert.equal(classify().command, null);
  assert.equal(classify({ mentionedBot: false }).status, 'ignored');
  assert.equal(classify({ mentionedBot: false, triggerSource: 'topic_created' }).status, 'queued');
  assert.equal(classify({ senderOpenId: 'ou_stranger' }).status, 'rejected_sender');
  assert.equal(classify({ chatType: 'p2p' }).status, 'ignored');
});

test('Feishu group ingress queues a verified native-session reply when the personal Bot Team Agent is inaccessible', async () => {
  const config = { id: 7, scope: 'user', ownerSsoId: 'owner', ownerOpenId: 'ou_owner', worktreeTeamAgentConfigId: 19, worktreeProvider: 'codex' };
  const binding = { feishu_chat_id: 'oc_group', task_id: 'task', agent_id: 'devbox' };
  const chat = { chat_id: 'chat', task_id: 'task', owner_sso_id: 'owner', provider: 'codex', session_id: 'native' };
  const schema = { groupEnvironmentSchemaAvailable: async () => false, ensureUserBotTopicSchema: async () => {},
    ensureGroupInitializationSchema: async () => {}, digitalEmployeesSchemaAvailable: async () => false };
  const persisted = new Map();
  const outbox = [];
  let teamAccessChecks = 0;
  let devboxAvailable = true;
  const queryOneWeaconRow = async (sql, params) => {
    if (sql.includes('FROM weacon_user_bot_outbox outbox')) {
      assert.deepEqual(params.slice(0, 2), [config.id, binding.feishu_chat_id]);
      return params[2] === 'om_bot_card' ? { content_encrypted: 'Previous answer', target_task_id: 'task',
        target_chat_id: chat.chat_id, target_provider: 'codex' } : null;
    }
    if (sql.includes('FROM weacon_agents')) return devboxAvailable ? { agent_id: 'devbox' } : null;
    if (sql.includes('JOIN weacon_tasks')) return { agent_id: 'devbox', status: 'ready', archived_at: null };
    if (sql.includes('FROM weacon_user_bot_group_worktrees')) return binding;
    throw new Error(`Unexpected SQL: ${sql}`);
  };
  const store = load('store', {
    'node:crypto': crypto, '../rds/schema': schema, './commands': commands,
    './command-policy': { commandNeedsGroupTarget: commands.botCommandNeedsGroupTarget },
    '../user-bots/credentials': { encryptBotSecret: (text) => text, decryptBotSecret: (text) => text },
    '../analytics/bot-links': { publicBotTasksUrl: () => '/tasks', publicBotConfigUrl: () => '/bots' },
    '../rds': { queryOneWeaconRow, withWeaconTransaction: (run) => run({
      queryOne: async (sql, params) => {
        if (sql.includes('FROM weacon_user_bots')) return { id: config.id };
        if (sql.includes('FROM weacon_user_bot_conversations')) return { conversation_id: 'conversation' };
        if (sql.includes('FROM weacon_user_bot_messages')) return persisted.get(params[1]);
        throw new Error(`Unexpected transactional SQL: ${sql}`);
      },
      execute: async (sql, params) => {
        if (sql.includes('INSERT INTO weacon_user_bot_messages')) {
          persisted.set(params[2], { id: persisted.size + 1, parentId: params[3], reason: params[16], action_id: params[24], status: params[25] });
        }
        if (sql.includes('INSERT INTO weacon_user_bot_outbox')) outbox.push(params[2]);
        return { affectedRows: 1 };
      },
    }) },
  });
  const botChat = load('bot-chat', { 'node:crypto': crypto, '../tasks/registry': { getChatById: async () => chat }, './store': store });
  const worktrees = load('group-worktrees', {
    'node:crypto': crypto, '../rds': { queryOneWeaconRow }, '../rds/schema': schema,
    './bot-chat': botChat, './reply-routing.mjs': replyRouting, './store': store,
    '../user-bots/agent-config-bindings': { hasBotAgentConfig: () => true, resolveBotAgentConfig: async () => { teamAccessChecks++; return null; } },
  });
  const listeners = new Map();
  const channel = {
    on: (name, handler) => { listeners.set(name, handler); },
    connect: async () => {}, addReaction: async () => {},
  };
  const { connectBot } = load('runtime', {
    '@larksuiteoapi/node-sdk': { createLarkChannel: () => channel, DefaultCache: class {}, LoggerLevel: {} },
    '../rds/schema': schema, './commands': commands, './group-worktrees': worktrees,
    './command-policy': { commandNeedsGroupTarget: commands.botCommandNeedsGroupTarget },
    './store': { ...store, claimBotConnection: async () => true, heartbeatBotConnection: async () => true },
    './attachments': { messageAttachmentRefs: () => [], encodeBotMessage: (text) => text },
    './outbox-mentions': { createOutboxMentionRenderer: () => {} },
    './notify-webhook-click': { installNotifyWebhookClickIdentity: () => {} },
    './bot-loop-guards': { createSelfBotGuard: () => {} },
    './logs': { userBotTraceId: () => 'trace', recordUserBotLogBestEffort: () => {} },
    './message-batching': { createMessageBatcher: (handle) => ({ push: handle, close: async () => {} }) },
    './group-info': { getGroupInfo: async () => ({ chatMode: 'group' }) },
    './topic-inbox': { isPrivateGroupCardReply: async () => false },
    './digital-employees': { senderEmailResolver: () => {}, isDigitalEmployeeCandidate: async () => false,
      authorizedDigitalEmployee: async () => null },
    '../user-bots/topic-auto-reply': { isTopicAutoReplyCandidate: () => false },
  }, '\nexport { connectBot };');
  await connectBot({ holderId: 'holder', botCaches: new Map(), channels: new Map(), typingReactions: new Map() }, config);
  const receive = (messageId, replyToMessageId, senderId = config.ownerOpenId) => listeners.get('message')({
    messageId, replyToMessageId, senderId, chatId: binding.feishu_chat_id, chatType: 'group',
    mentionedBot: true, content: 'Continue the work', rawContentType: 'text', createTime: 1,
  });

  await receive('om_resume', 'om_bot_card');
  assert.equal(persisted.get('om_resume').status, 'queued');
  assert.equal(persisted.get('om_resume').parentId, 'om_bot_card');
  assert.equal(teamAccessChecks, 0, 'an existing session does not reload the current Team Agent');

  await receive('om_fresh');
  await receive('om_unrelated_quote', 'om_other_card');
  chat.session_id = null;
  await receive('om_pending_quote', 'om_bot_card');
  chat.session_id = 'native';
  chat.owner_sso_id = 'other';
  await receive('om_foreign_quote', 'om_bot_card');
  chat.owner_sso_id = 'owner';
  devboxAvailable = false;
  await receive('om_no_devbox', 'om_bot_card');
  await receive('om_forbidden_sender', 'om_bot_card', 'ou_stranger');
  for (const messageId of ['om_fresh', 'om_unrelated_quote', 'om_pending_quote', 'om_foreign_quote', 'om_no_devbox']) {
    assert.equal(persisted.get(messageId).status, 'failed', messageId);
    assert.equal(persisted.get(messageId).reason, 'group_target_not_ready', messageId);
    assert.equal(persisted.get(messageId).action_id, null, messageId);
  }
  assert.equal(persisted.get('om_forbidden_sender').status, 'rejected_sender');
  assert.equal(teamAccessChecks, 4);
  assert.equal(outbox.filter((key) => key.startsWith('turn:')).length, 1);
});
