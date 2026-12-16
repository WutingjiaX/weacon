import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { createLarkChannel, DefaultCache, LoggerLevel } from '@larksuiteoapi/node-sdk';
import { isTopicAutoReplyCandidate } from '../module/user-bots/topic-auto-reply.ts';
import { groupInitializationLoader } from './group-initialization-test-loader.mjs';

const { installNotifyWebhookClickIdentity } = groupInitializationLoader()('module/user-bot-gateway/notify-webhook-click.ts');

// Use production connection options and the installed SDK pipeline, without
// opening a WebSocket, reading credentials or sending real Feishu messages.
const runtime = readFileSync(new URL('../module/user-bot-gateway/runtime.ts', import.meta.url), 'utf8');
const start = runtime.indexOf('  const cacheKey = ');
const end = runtime.indexOf('\n  const isSelfBot', start);
assert.ok(start >= 0 && end > start);
const connect = new Function('state', 'config', 'createLarkChannel', 'DefaultCache', 'LoggerLevel', 'installNotifyWebhookClickIdentity',
  `${runtime.slice(start, end)}\nreturn channel;`);

const config = (id, extra = {}) => ({
  id, appId: `cache-test-${id}`, appSecret: 'local-test-placeholder', ownerOpenId: 'ou_owner',
  topicAutoReplyEnabled: true, topicAutoReplyScope: 'all', topicAutoReplyChatIds: [], ...extra,
});
const root = () => ({
  messageId: `om_test_${randomUUID()}`, chatId: 'oc_shared', chatType: 'group', senderId: 'ou_owner',
  threadId: 'omt_current', content: '新话题', resources: [], mentions: [],
  mentionedBot: false, mentionAll: false, createTime: Date.now(),
});
function bot(options, state = { botCaches: new Map() }) {
  const channel = connect(state, options, createLarkChannel, DefaultCache, { ...LoggerLevel, info: LoggerLevel.error }, installNotifyWebhookClickIdentity);
  const received = [];
  const accepted = [];
  channel.on('message', async (message) => {
    received.push(message.messageId);
    if (isTopicAutoReplyCandidate(options, message, 'user')) accepted.push(message.messageId);
  });
  return { channel, received, accepted };
}
async function deliver(bot, message) {
  await bot.channel.safety.pushMessage(message);
  await bot.channel.safety.manager.pipelines.get(message.chatId)?.flushNow();
}
function dispose(...bots) { for (const b of bots) b.channel.safety.dispose(); }

test('two enabled Bots each receive the same topic once, regardless of delivery order', async () => {
  const state = { botCaches: new Map() };
  const a = bot(config(1), state), b = bot(config(2), state);
  try {
    const first = root(), second = root();
    assert.notEqual(a.channel.safety.seenCache.cache, b.channel.safety.seenCache.cache);
    await deliver(a, first);
    // The second Bot arrives after the first has already committed its SDK dedup entry.
    await deliver(b, first);
    await deliver(b, second);
    await deliver(a, second);
    assert.deepEqual(a.accepted, [first.messageId, second.messageId]);
    assert.deepEqual(b.accepted, [first.messageId, second.messageId]);
    // Exercise the injected cache, not just SeenCache's per-instance hot tier.
    a.channel.safety.seenCache.memory.clear();
    b.channel.safety.seenCache.memory.clear();
    await deliver(a, first);
    await deliver(b, first);
    assert.equal(a.received.length, 2);
    assert.equal(b.received.length, 2);
  } finally { dispose(a, b); }
});

test('disabled or group-excluded Bots do not consume another Bot\'s automatic topic trigger', async () => {
  const disabled = bot(config(3, { topicAutoReplyEnabled: false }));
  const excluded = bot(config(4, { topicAutoReplyScope: 'selected', topicAutoReplyChatIds: ['oc_other'] }));
  const enabled = bot(config(5));
  try {
    const message = root();
    await deliver(disabled, message);
    await deliver(excluded, message);
    await deliver(enabled, message);
    assert.deepEqual(disabled.received, []);
    assert.deepEqual(excluded.received, [message.messageId]);
    assert.deepEqual(excluded.accepted, []);
    assert.deepEqual(enabled.accepted, [message.messageId]);
  } finally { dispose(disabled, excluded, enabled); }
});

test('explicit mentions retain independent per-Bot delivery and duplicate suppression', async () => {
  const a = bot(config(6, { topicAutoReplyEnabled: false }));
  const b = bot(config(7, { topicAutoReplyEnabled: false }));
  try {
    const message = { ...root(), mentionedBot: true };
    await deliver(a, message);
    await deliver(b, message);
    await deliver(a, message);
    await deliver(b, message);
    assert.deepEqual(a.received, [message.messageId]);
    assert.deepEqual(b.received, [message.messageId]);
  } finally { dispose(a, b); }
});


test('recreating a Bot connection retains message and card-action dedup after config changes', async () => {
  const state = { botCaches: new Map() };
  const options = config(8);
  const original = bot(options, state);
  const message = root();
  const eventId = `card:${randomUUID()}`;
  let cardExecutions = 0;
  await deliver(original, message);
  await original.channel.safety.pushAction(eventId, message.chatId, async () => { cardExecutions++; });
  const cache = original.channel.safety.seenCache.cache;
  dispose(original);
  // Reconcile recreates the channel when configVersion changes; runtime state survives.
  const reconnected = bot({ ...options, configVersion: 2, appSecret: 'rotated-test-placeholder' }, state);
  const another = bot(config(9), state);
  try {
    assert.equal(reconnected.channel.safety.seenCache.cache, cache);
    await deliver(reconnected, message);
    await reconnected.channel.safety.pushAction(eventId, message.chatId, async () => { cardExecutions++; });
    assert.deepEqual(reconnected.received, []);
    assert.equal(cardExecutions, 1);
    // Neither preserving dedup nor reconnecting one Bot suppresses another Bot.
    await deliver(another, message);
    await another.channel.safety.pushAction(eventId, message.chatId, async () => { cardExecutions++; });
    assert.deepEqual(another.accepted, [message.messageId]);
    assert.equal(cardExecutions, 2);
    const fresh = root();
    await deliver(reconnected, fresh);
    assert.deepEqual(reconnected.accepted, [fresh.messageId]);
  } finally { dispose(reconnected, another); }
});

test('rebinding a Bot record to a different app cannot reuse the previous app cache', async () => {
  const state = { botCaches: new Map() };
  const original = bot(config(10), state);
  const message = root();
  await deliver(original, message);
  dispose(original);
  const rebound = bot(config(10, { appId: 'different-test-app' }), state);
  try {
    assert.notEqual(original.channel.safety.seenCache.cache, rebound.channel.safety.seenCache.cache);
    await deliver(rebound, message);
    assert.deepEqual(rebound.accepted, [message.messageId]);
  } finally { dispose(rebound); }
});
