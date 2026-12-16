import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { groupInitializationLoader } from './group-initialization-test-loader.mjs';
import { parseTopicAutoReplyConfig, storedTopicAutoReplyConfig, topicGroupEnabled, isNewTopic } from '../module/user-bots/topic-auto-reply.ts';
import { getGroupInfo, resolveTopicRoot } from '../module/user-bot-gateway/group-info.ts';

const enabled = { topicAutoReplyEnabled: true, topicAutoReplyScope: 'all', topicAutoReplyChatIds: [] };

test('topic configuration validates selected groups and preserves omitted legacy fields', () => {
  assert.equal(parseTopicAutoReplyConfig({}), undefined);
  assert.deepEqual(storedTopicAutoReplyConfig({}), { ...enabled, topicAutoReplyEnabled: false });
  assert.deepEqual(parseTopicAutoReplyConfig({ ...enabled, topicAutoReplyScope: 'selected', topicAutoReplyChatIds: [' oc_a ', 'oc_a', 'oc_b'] }).topicAutoReplyChatIds, ['oc_a', 'oc_b']);
  assert.throws(() => parseTopicAutoReplyConfig({ ...enabled, topicAutoReplyScope: 'selected' }));
  for (const ids of [['bad'], [42], Array(101).fill('oc_a')]) {
    assert.throws(() => parseTopicAutoReplyConfig({ ...enabled, topicAutoReplyChatIds: ids }));
  }
  assert.throws(() => parseTopicAutoReplyConfig({ ...enabled, topicAutoReplyEnabled: 'true' }));
  assert.equal(topicGroupEnabled(enabled, 'oc_b'), true);
  assert.equal(topicGroupEnabled({ ...enabled, topicAutoReplyEnabled: false }, 'oc_b'), false);
  const selected = { ...enabled, topicAutoReplyScope: 'selected', topicAutoReplyChatIds: ['oc_a'] };
  assert.equal(topicGroupEnabled(selected, 'oc_a'), true);
  assert.equal(topicGroupEnabled(selected, 'oc_b'), false);
});

test('only a topic root triggers: replies, regular messages and missing topic identity do not', () => {
  const root = { messageId: 'om_root', threadId: 'omt_topic' };
  assert.equal(isNewTopic(root), true);
  assert.equal(isNewTopic({ ...root, rootId: 'om_root' }), true);
  assert.equal(isNewTopic({ ...root, messageId: 'om_reply', rootId: 'om_root' }), false);
  assert.equal(isNewTopic({ ...root, replyToMessageId: 'om_other' }), false);
  assert.equal(isNewTopic({ messageId: 'om_regular' }), false);
});

test('group metadata normalizes thread groups while preserving legacy topics, ordinary groups and private chats', async () => {
  for (const [mode, messageType, expected] of [
    ['group', 'thread', 'topic'],
    ['topic', undefined, 'topic'],
    ['topic', 'chat', 'topic'],
    ['group', 'chat', 'group'],
    ['group', undefined, 'group'],
    ['p2p', undefined, 'p2p'],
    ['p2p', 'thread', 'p2p'],
  ]) {
    const client = { im: { v1: { chat: { get: async () => ({ code: 0, data: {
      chat_mode: mode, group_message_type: messageType, name: '讨论', description: '群描述',
    } }) } } } };
    assert.deepEqual(await getGroupInfo(client, 'oc_a'), {
      chatMode: expected, name: '讨论', description: '群描述',
    }, `${mode}/${messageType}`);
  }
  const invalid = { im: { v1: { chat: { get: async () => ({ data: { group_message_type: 'thread' } }) } } } };
  await assert.rejects(getGroupInfo(invalid, 'oc_a'), /无法确认飞书群模式/);
});

test('group metadata coalesces requests per client and does not cache missing or failed modes', async () => {
  let calls = 0;
  const client = { im: { v1: { chat: { get: async () => { calls++; return { code: 0, data: { chat_mode: 'group', group_message_type: 'thread', name: '讨论' } }; } } } } };
  const values = await Promise.all([getGroupInfo(client, 'oc_a'), getGroupInfo(client, 'oc_a')]);
  assert.equal(calls, 1);
  assert.equal(values[0].chatMode, 'topic');
  await getGroupInfo(client, 'oc_a');
  assert.equal(calls, 1);
  const another = { im: { v1: { chat: { get: client.im.v1.chat.get } } } };
  await getGroupInfo(another, 'oc_a');
  assert.equal(calls, 2);
  let failures = 0;
  const denied = { im: { v1: { chat: { get: async () => { failures++; return { code: 999 }; } } } } };
  await assert.rejects(getGroupInfo(denied, 'oc_a'));
  await assert.rejects(getGroupInfo(denied, 'oc_a'));
  assert.equal(failures, 2);
  await assert.rejects(getGroupInfo({ im: { v1: { chat: { get: async () => ({ data: {} }) } } } }, 'oc_a'));
});

const read = (path) => readFile(new URL(`../${path}`, import.meta.url), 'utf8');
test('topic transport persists routing and private setup cards retain the source group', async () => {
  const runtime = await read('module/user-bot-gateway/runtime.ts');
  const store = await read('module/user-bot-gateway/store.ts');
  const welcome = await read('module/user-bot-gateway/worktree-welcome-actions.ts');
  assert.match(runtime, /requireMention: !config.topicAutoReplyEnabled/);
  assert.match(runtime, /isTopicAutoReplyCandidate\(config, message, rawMessageSender\(message\)\?\.sender_type\)/);
  assert.match(runtime, /triggerSource: topicCreated \? 'topic_created' : null/);
  assert.equal((runtime.match(/reply_in_thread: row.feishu_chat_mode === 'topic'/g) ?? []).length, 2);
  assert.match(store, /result\?\.inserted && ingressResult === 'accepted'/);
  assert.match(store, /trigger_source, feishu_chat_mode, feishu_thread_id/);
  assert.match(welcome, /COALESCE\(outbox.delivered_chat_id, outbox.feishu_chat_id\)/);
  assert.match(welcome, /row.receive_id_type === 'open_id' && input.operatorOpenId !== input.config.ownerOpenId/);
  assert.match(welcome, /feishuChatId: row.feishu_chat_id/);
});


test('missing receive-event thread ID is confirmed by detail without treating replies as new topics', async () => {
  let calls = 0;
  const message = { messageId: 'om_root', chatId: 'oc_a' };
  let item = { message_id: 'om_root', chat_id: 'oc_a', thread_id: 'omt_a' };
  const client = { im: { v1: { message: { get: async () => { calls++; return { data: { items: [item] } }; } } } } };
  assert.equal(await resolveTopicRoot(client, message), 'omt_a');
  assert.equal(await resolveTopicRoot(client, { ...message, threadId: 'omt_a' }), 'omt_a');
  assert.equal(calls, 1);
  assert.equal(await resolveTopicRoot(client, { ...message, replyToMessageId: 'om_other' }), null);
  assert.equal(calls, 1);
  item = { ...item, parent_id: 'om_parent' };
  assert.equal(await resolveTopicRoot(client, message), null);
  item = { message_id: 'om_root', chat_id: 'oc_wrong', thread_id: 'omt_a' };
  assert.equal(await resolveTopicRoot(client, message), null);
  item = { message_id: 'om_root', chat_id: 'oc_a' };
  assert.equal(await resolveTopicRoot(client, message), null);
});

test('automatic topic ingress preserves member ACL and transaction deduplication', async () => {
  const ts = (await import('typescript')).default;
  const { randomUUID } = await import('node:crypto');
  const commands = await import('../module/user-bot-gateway/commands.ts');
  const commandPolicy = await import('../module/user-bot-gateway/command-policy.ts');
  const externalPolicy = await import('../module/user-bot-gateway/external-app-policy.mjs');
  let persisted;
  let outboxes = 0;
  let committed = false;
  let reactions = 0;
  const transaction = {
    queryOne: async (sql) => {
      if (sql.includes('FROM weacon_user_bots')) return { id: 1 };
      if (sql.includes('FROM weacon_user_bot_conversations')) return { conversation_id: 'conv' };
      if (sql.includes('FROM weacon_user_bot_messages')) return persisted;
      throw new Error(sql);
    },
    execute: async (sql, values) => {
      assert.equal((sql.match(/\?/g) ?? []).length, values.length);
      if (sql.includes('INSERT INTO weacon_user_bot_messages')) {
        if (persisted) return { affectedRows: 0 };
        persisted = { id: 5, action_id: values[24] };
        assert.equal(values[6], false, 'automatic trigger must not forge a mention');
        assert.equal(values[26], 'topic_created');
        assert.equal(values[27], 'topic');
        return { affectedRows: 1 };
      }
      if (sql.includes('INSERT INTO weacon_user_bot_outbox')) outboxes++;
      return { affectedRows: 1 };
    },
  };
  const modules = {
    'server-only': {}, 'node:crypto': { randomUUID },
    '../rds': { withWeaconTransaction: async (fn) => { committed = false; const result = await fn(transaction); committed = true; return result; } },
    '../rds/schema': { digitalEmployeesSchemaAvailable: async () => false, ensureUserBotTopicSchema: async () => {} },
    '../analytics/bot-links': { publicBotTasksUrl: () => '/tasks' },
    '../user-bots/credentials': { encryptBotSecret: (text) => text },
    './commands': commands, './command-policy': commandPolicy,
    './attachments': {}, './logs': {}, './external-app-policy.mjs': externalPolicy,
  };
  const store = {};
  const code = ts.transpileModule(await read('module/user-bot-gateway/store.ts'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  new Function('exports', 'require', code)(store, (name) => {
    assert.ok(Object.hasOwn(modules, name), `unexpected import ${name}`);
    return modules[name];
  });
  const input = {
    botId: 1, ownerSsoId: 'owner', ownerOpenId: 'ou_owner', feishuChatId: 'oc_a',
    feishuMessageId: 'om_a', feishuCreateTime: 1,
    senderOpenId: 'ou_member', senderSsoId: 'member', senderKind: 'user', senderExternalId: 'user:ou_member',
    senderAppId: null, senderOpenBotId: null,
    chatType: 'group', messageType: 'post', content: '请处理这个新话题',
    mentionedBot: false, triggerSource: 'topic_created', feishuChatMode: 'topic', feishuThreadId: 'omt_a',
    allowGroupMentionsFromOthers: true, allowCrossTeamGroupMentions: false,
    groupTargetReady: true, privateTargetConfigured: false,
    onAccepted: () => { assert.equal(committed, true); reactions++; },
  };
  assert.equal(store.classifyIncomingBotMessage(input).status, 'queued');
  assert.equal(store.classifyIncomingBotMessage({ ...input, groupTargetReady: false }).status, 'provisioning');
  assert.equal(store.classifyIncomingBotMessage({ ...input, allowGroupMentionsFromOthers: false }).status, 'rejected_sender');
  assert.equal(store.classifyIncomingBotMessage({ ...input, senderSsoId: null }).status, 'rejected_sender');
  assert.equal(store.classifyIncomingBotMessage({ ...input, senderKind: 'app' }).status, 'ignored');
  assert.equal(store.classifyIncomingBotMessage({ ...input, triggerSource: null }).status, 'ignored');
  const id = await store.recordIncomingBotMessage(input);
  assert.ok(id);
  assert.equal(await store.recordIncomingBotMessage(input), id);
  assert.equal(outboxes, 1);
  assert.equal(reactions, 1);
});

test('new and legacy setup cards keep the group binding and DM the owner except for ordinary Team Bot groups', async () => {
  const cards = [];
  const tx = {
    queryOne: async (sql) => sql.includes('FROM weacon_user_bots') ? { id: 1 } : null,
    execute: async (sql, values) => {
      assert.equal((sql.match(/\?/g) ?? []).length, values.length);
      if (sql.includes('INSERT INTO weacon_user_bot_outbox')) cards.push(values);
      return { insertId: 42 };
    },
  };
  const load = groupInitializationLoader({
    'module/rds': { withWeaconTransaction: (fn) => fn(tx) },
    'module/rds/schema': { ensureUserBotTopicSchema: async () => {}, ensureGroupInitializationSchema: async () => {},
      groupInitializationSchemaAvailable: async () => false },
    'module/analytics/bot-links': { publicBotTasksUrl: () => '/tasks' },
    'module/user-bots/credentials': { encryptBotSecret: (text) => text },
    'module/tasks/registry': {}, 'module/user-bot-gateway/group-initialization-actions': {},
  });
  const { enqueueGroupInitialization } = load('module/user-bot-gateway/group-initialization-store.ts');
  const { insertGroupWorktreeSetupCard } = load('module/user-bot-gateway/worktree-setup-card.ts');
  for (const [scope, chatMode, type, id] of [
    ['user', 'group', 'open_id', 'ou_owner'],
    ['user', 'topic', 'open_id', 'ou_owner'],
    ['team', 'group', 'chat_id', 'oc_group'],
    ['team', 'topic', 'open_id', 'ou_owner'],
    ['team', 'unknown', 'open_id', 'ou_owner'],
  ]) {
    const config = { id: 1, ownerSsoId: 'owner', ownerOpenId: 'ou_owner', scope, configVersion: 1,
      worktreeAgentId: 'devbox', worktreeProvider: 'codex', repositoryTemplateId: 17 };
    const group = { chatId: 'oc_group', chatMode, chatName: '讨论群' };
    await enqueueGroupInitialization({ config, ...group, initialError: chatMode === 'unknown' ? 'unavailable' : undefined });
    if (chatMode !== 'unknown') {
      await insertGroupWorktreeSetupCard(tx, { ...group, botId: 1, taskId: 'task', scope, ownerOpenId: config.ownerOpenId });
      assert.equal(cards[1][1], 'worktree:1:task');
      assert.equal(cards[1][5], 'task');
    }
    assert.equal(cards.length, chatMode === 'unknown' ? 1 : 2);
    for (const values of cards.splice(0)) {
      assert.equal(values[2], 'oc_group');
      assert.deepEqual(values.slice(6, 9), [type, id, '讨论群']);
    }
  }
});

test('topic schema gate matches the additive migration checksum', async () => {
  const { createHash } = await import('node:crypto');
  const migration = await read('module/rds/migrations/054_user_bot_topic_auto_reply.sql');
  const schema = await read('module/rds/schema.ts');
  assert.ok(schema.includes(createHash('sha256').update(migration).digest('hex')));
  assert.doesNotMatch(migration, /DROP|DELETE|TRUNCATE/);
});
