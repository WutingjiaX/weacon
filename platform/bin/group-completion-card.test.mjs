import assert from 'node:assert/strict';
import test from 'node:test';
import { buildGroupCompletionCard, prepareGroupCompletionReply } from '../module/lark/group-completion-card.ts';
import { buildGroupMessageLink } from '../module/lark/group-message-link.ts';

const trigger = { chatId: 'oc_group', messageId: 'om_trigger' };
const detail = { chat_id: trigger.chatId, message_id: trigger.messageId };
const chatUrl = 'https://applink.feishu.cn/client/chat/open?openChatId=oc_group';
const messageLink = { kind: 'message', url: `${chatUrl}&position=0` };
const groupLink = { kind: 'group', url: chatUrl };

test('prefers a verified AppLink and can construct links at zero and negative positions', () => {
  assert.deepEqual(buildGroupMessageLink({ ...trigger, message: { ...detail, message_position: 0 } }), messageLink);
  assert.deepEqual(buildGroupMessageLink({ ...trigger, message: { ...detail, message_position: '-3' } }), {
    kind: 'message', url: `${chatUrl}&position=-3`,
  });
  assert.equal(buildGroupMessageLink({
    ...trigger, message: { ...detail, message_position: '9', message_app_link: messageLink.url },
  }).url, messageLink.url);
  const officialLink = 'https://applink.feishu.cn/client/message/link/open?token=sample-token';
  assert.deepEqual(buildGroupMessageLink({ ...trigger, message: { ...detail, message_app_link: officialLink } }), {
    kind: 'message', url: officialLink,
  });
});

test('never uses a non-source message or a deleted message for an exact link', () => {
  for (const message of [
    null,
    { ...detail, message_id: 'om_quoted', message_position: '3' },
    { ...detail, chat_id: 'oc_other', message_position: '3' },
    { ...detail, deleted: true, message_position: '3' },
    { ...detail, message_position: 'om_trigger' },
    { ...detail, message_app_link: chatUrl },
  ]) {
    assert.deepEqual(buildGroupMessageLink({ ...trigger, message }), groupLink);
  }
  assert.equal(buildGroupMessageLink({ ...trigger, chatId: 'https://example.com', message: detail }), null);
});

test('rejects an AppLink with a foreign origin, path or target', () => {
  for (const url of [
    'https://applink.feishu.cn.example/client/chat/open?openChatId=oc_group&position=0',
    'https://user@applink.feishu.cn/client/chat/open?openChatId=oc_group&position=0',
    'http://applink.feishu.cn/client/chat/open?openChatId=oc_group&position=0',
    `${chatUrl}&position=0&openChatId=oc_other`,
    'https://applink.feishu.cn/client/chat/open?openChatId=oc_other&position=0',
    'https://applink.feishu.cn/client/web_url/open?url=https://example.com',
  ]) {
    const built = buildGroupMessageLink({ ...trigger, message: { ...detail, message_app_link: url, message_position: '0' } });
    assert.deepEqual(built, messageLink);
  }
});

test('uses the triggering topic reply position and checks the stored thread', () => {
  const context = { ...trigger, chatMode: 'topic', expectedThreadId: 'omt_thread' };
  const threaded = { ...detail, thread_id: 'omt_thread', thread_message_position: '7', message_position: '2' };
  const link = buildGroupMessageLink({ ...context, message: threaded });
  assert.equal(link.kind, 'message');
  const url = new URL(link.url);
  assert.equal(url.pathname, '/client/thread/open');
  assert.deepEqual(Object.fromEntries(url.searchParams), {
    openthreadid: 'omt_thread', openchatid: 'oc_group', open_thread_id: 'omt_thread', open_chat_id: 'oc_group',
    thread_position: '7',
  });
  assert.deepEqual(buildGroupMessageLink({ ...context, message: { ...threaded, thread_id: 'omt_other' } }), groupLink);
  assert.deepEqual(buildGroupMessageLink({ ...context, message: { ...threaded, thread_message_position: undefined } }), groupLink);
});

test('keeps both permitted links, renders local source time and displays the final answer as plain text', () => {
  const card = buildGroupCompletionCard({
    sourceCreatedAt: '2026-12-07T08:28:00Z',
    reply: '已完成。<at id=ou_example>小林</at> ![结果](https://example.com/image.png) foo@example.com',
    sourceLink: messageLink,
    weaconUrl: 'https://example.com/weacon/tasks',
  });
  assert.equal(card.schema, '2.0');
  assert.equal(card.config.enable_forward, false);
  const [metadata, reply, actions] = card.body.elements;
  assert.deepEqual(metadata, { tag: 'div', text: { tag: 'plain_text', content: '发起时间 2026/12/07 16:28' } });
  assert.equal(reply.text.tag, 'plain_text');
  assert.match(reply.text.content, /已完成。@小林 〔图片：结果〕/);
  assert.doesNotMatch(reply.text.content, /<at|ou_example|image\.png|foo@example\.com/);
  assert.deepEqual(actions.columns.map(({ elements: [button] }) => [
    button.text.content, button.behaviors[0].default_url,
  ]), [
    ['查看原消息', messageLink.url],
    ['查看 Weacon 对话', 'https://example.com/weacon/tasks'],
  ]);
});

test('status-only cards use the group fallback label, and long answers are bounded as UTF-8', () => {
  const sourceCreatedAt = String(Date.parse('2026-12-07T08:28:00Z'));
  const card = buildGroupCompletionCard({ sourceCreatedAt, sourceLink: groupLink });
  assert.equal(card.body.elements.length, 2);
  assert.equal(card.body.elements[0].text.content, '发起时间 2026/12/07 16:28');
  assert.equal(card.body.elements[1].columns[0].elements[0].text.content, '打开飞书群');
  assert.equal(prepareGroupCompletionReply(), '');
  assert.equal(prepareGroupCompletionReply('   '), '');
  const reply = prepareGroupCompletionReply('结果🚦'.repeat(4000));
  assert.ok(Buffer.byteLength(reply, 'utf8') <= 12_000);
  assert.match(reply, /请回到飞书群查看完整内容。$/);
  assert.doesNotMatch(reply, /\uFFFD/u);
  assert.equal(prepareGroupCompletionReply(reply), reply);
});
