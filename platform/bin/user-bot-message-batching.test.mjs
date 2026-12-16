import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { createMessageBatcher } from '../module/user-bot-gateway/message-batching.ts';

const root = { messageId: 'om_a', chatId: 'oc_group', chatType: 'group', senderId: 'ou_a',
  threadId: 'omt_a', content: '话题 A', resources: [], mentions: [], mentionedBot: true, mentionAll: false };
const fail = (error) => { throw error; };

test('tasks commands preserve their own sender, attachments and message identity between ordinary messages', async () => {
  const received = [];
  const batcher = createMessageBatcher(async (message) => { received.push(message); }, fail);
  await batcher.push(root, 'group');
  const first = { ...root, messageId: 'command-1', senderId: 'owner', content: '/tasks #12 继续任务！', resources: [{ fileKey: 'image' }] };
  const second = { ...root, messageId: 'command-2', senderId: 'another', content: '/tasks #13 检查状态' };
  await Promise.all([batcher.push(first, 'group'), batcher.push(second, 'group')]);
  await batcher.close();
  assert.deepEqual(received, [root, first, second]);
});

test('topic roots and comments retain independent identity, sender, thread and content', async () => {
  const received = [];
  const batcher = createMessageBatcher(async (message) => { received.push(message); }, fail);
  const messages = [root,
    { ...root, messageId: 'om_reply', senderId: 'ou_b', replyToMessageId: 'om_a', rootId: 'om_a', content: '评论' },
    { ...root, messageId: 'om_b', senderId: 'ou_c', threadId: 'omt_b', content: '话题 B' }];
  await Promise.all(messages.map((message) => batcher.push(message, 'topic')));
  assert.deepEqual(received, messages);
  await batcher.close();
});

test('regular groups and private chats retain aggregation, bounded by group and size', async () => {
  const received = [];
  const batcher = createMessageBatcher(async (message) => { received.push(message); }, fail);
  await batcher.push(root, 'group');
  await batcher.push({ ...root, messageId: 'om_b', content: '补充' }, 'group');
  await batcher.push({ ...root, messageId: 'om_dm', chatId: 'oc_dm', chatType: 'p2p', content: '私聊' }, 'p2p');
  assert.equal(received.length, 0);
  await batcher.close();
  assert.equal(received.length, 2);
  assert.equal(received.find((m) => m.chatId === 'oc_group').content, '话题 A\n\n补充');
  assert.equal(received.find((m) => m.chatId === 'oc_group').messageId, 'om_b');
  assert.equal(received.find((m) => m.chatId === 'oc_dm').content, '私聊');
});

test('unknown mode and mode changes never collapse pending message identities', async () => {
  const received = [];
  const batcher = createMessageBatcher(async (message) => { received.push(message.messageId); }, fail);
  await batcher.push(root, 'group');
  await batcher.push({ ...root, messageId: 'om_b' }, 'group');
  await batcher.push({ ...root, messageId: 'om_c' }, 'unknown');
  assert.deepEqual(received, ['om_a', 'om_b', 'om_c']);
  await batcher.close();
});

test('regular aggregation flushes without subsequent messages and isolates handler failures', async () => {
  const errors = [];
  let finish;
  const completed = new Promise((resolve) => { finish = resolve; });
  const batcher = createMessageBatcher(async () => { finish(); throw new Error('test failure'); }, (e) => errors.push(e), { short: 1, long: 2 });
  await batcher.push(root, 'group');
  await completed;
  await batcher.close();
  assert.equal(errors.length, 1);
});

test('SDK aggregation is disabled before message handlers, while queue and dedup remain active', () => {
  const runtime = readFileSync(new URL('../module/user-bot-gateway/runtime.ts', import.meta.url), 'utf8');
  assert.match(runtime, /chatQueue: \{ enabled: true \}/);
  assert.match(runtime, /batch: \{ text: \{ delayMs: 0 \} \}/);
  assert.match(runtime, /await batcher.push\(message, mode, isolateSender\)/);
  assert.match(runtime, /await active.closeBatcher\(\)/);
  assert.ok(runtime.indexOf('await enqueueTopicMessage(config.id, message);', runtime.indexOf("channel.on('message'"))
    < runtime.indexOf("const mode = message.chatType"));
});

test('only delegated senders add a text isolation boundary; other members retain the legacy batch', async () => {
  for (const direction of ['delegate-first', 'delegate-last']) {
    const received = [];
    const batcher = createMessageBatcher(async (message) => { received.push(message); }, fail);
    const delegate = { ...root, senderId: 'delegate', content: 'delegated request' };
    const ordinary = { ...root, senderId: 'member', content: 'ordinary request' };
    if (direction === 'delegate-first') {
      await batcher.push(delegate, 'group', true);
      await batcher.push(ordinary, 'group');
    } else {
      await batcher.push(ordinary, 'group');
      await batcher.push(delegate, 'group', true);
    }
    await batcher.close();
    assert.equal(received.length, 2);
    assert.ok(received.every((message) => !message.content.includes('\n\n')));
  }
  const received = [];
  const batcher = createMessageBatcher(async (message) => { received.push(message); }, fail);
  await batcher.push({ ...root, senderId: 'member-a', content: 'request' }, 'group');
  await batcher.push({ ...root, senderId: 'member-b', content: 'context' }, 'group');
  await batcher.push({ ...root, senderId: 'delegate', content: 'delegate request' }, 'group', true);
  await batcher.push({ ...root, senderId: 'delegate', content: 'delegate context' }, 'group', true);
  await batcher.close();
  assert.deepEqual(received.map((message) => [message.senderId, message.content]), [
    ['member-b', 'request\n\ncontext'], ['delegate', 'delegate request\n\ndelegate context'],
  ]);
});

test('a grant added, revoked, or reassigned during batching never upgrades older messages', async () => {
  const received = [];
  const batcher = createMessageBatcher(async (message) => received.push(message), fail);
  await batcher.push({ ...root, content: 'before grant', weaconDigitalEmployee: null }, 'group', true, 'ordinary');
  await batcher.push({ ...root, content: 'user1 delegation', weaconDigitalEmployee: { id: '1' } }, 'group', true, '1:user1');
  await batcher.push({ ...root, content: 'user3 delegation', weaconDigitalEmployee: { id: '2' } }, 'group', true, '2:user3');
  await batcher.push({ ...root, content: 'other member', senderId: 'other', weaconDigitalEmployee: null }, 'group', true, 'ordinary');
  await batcher.close();
  assert.deepEqual(received.map((message) => message.content), ['before grant', 'user1 delegation', 'user3 delegation', 'other member']);
  assert.deepEqual(received.map((message) => message.weaconDigitalEmployee?.id ?? null), [null, '1', '2', null]);
});
