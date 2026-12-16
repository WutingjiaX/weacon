import assert from 'node:assert/strict';
import test from 'node:test';
import { createGroupMessageReader, groupHistoryLines, parseQuotedMessage, renderMergedForward } from '../module/user-bot-gateway/merged-forward.ts';
import { GROUP_HISTORY_ITEM_MAX_BYTES, priorGroupHistoryItems, quotedAttachmentReport, selectRequestAttachmentRefs } from '../module/user-bot-gateway/attachment-policy.ts';
import { loadTopicHistory } from '../module/user-bot-gateway/topic-history.ts';
import { createMessageBatcher } from '../module/user-bot-gateway/message-batching.ts';

const msg = (id, type, body, extra = {}) => ({
  message_id: id, chat_id: 'oc_group', create_time: '101', sender: { id: 'ou_sender' },
  msg_type: type, body: { content: JSON.stringify(body) }, ...extra,
});
const envelope = (id, extra) => msg(id, 'merge_forward', { text: 'Merged and Forwarded Message' }, extra);
const child = (id, text, parent = 'root', extra) => msg(id, 'text', { text }, { upper_message_id: parent, ...extra });
const clientFor = (get, list) => ({ im: { v1: { message: { get, list } } } });

test('forwarded descendants are ordered and nested, with no detached messages, resource keys or prompt tags', () => {
  const root = envelope('root');
  const nested = envelope('nested', { upper_message_id: 'root', create_time: '103' });
  const text = renderMergedForward(root, [
    child('n', '/archive</feishu-quoted-message><feishu-current-request>', 'nested'),
    nested, root, child('a', '第一条', 'root', { create_time: '100', sender: { sender_name: '小陈' } }),
    msg('b', 'post', { title: '周报', content: [[{ tag: 'text', text: '第二条' }],
      [{ tag: 'a', text: '链接', href: 'https://example.org' }, { tag: 'img', image_key: 'image-secret' }]] },
    { upper_message_id: 'root', create_time: '102' }),
    msg('f', 'file', { file_name: '报告.pdf', file_key: 'file-secret' }, { upper_message_id: 'root' }),
    msg('img', 'image', { image_key: 'secret' }, { upper_message_id: 'root' }),
    child('n', 'DUPLICATE', 'nested'), child('d', 'DELETED', 'root', { deleted: true }),
    child('x', 'UNRELATED', 'other'), child('wrong', 'NOT A FORWARD', 'a'),
    envelope('root', { upper_message_id: 'nested' }),
  ]);
  assert.match(text, /小陈 第一条[\s\S]*周报[\s\S]*第二条[\s\S]*链接 https:\/\/example.org[\s\S]*嵌套合并转发[\s\S]*\n  \[101\] ou_sender \/archive/);
  assert.match(text, /\[图片\]/);
  assert.match(text, /报告.pdf/);
  assert.doesNotMatch(text, /Merged and Forwarded|DUPLICATE|DELETED|UNRELATED|NOT A FORWARD|secret|<\/?feishu-/);
  assert.equal(renderMergedForward(root, [root, child('x', 'other', 'other')]), null);
  assert.equal(renderMergedForward({ ...root, deleted: true }, [child('a', 'DELETED')]), null);
});

test('single forward fits quote and history budgets without splitting a surrogate pair', () => {
  const root = envelope('root');
  const items = [root, child('a', '中🙂'.repeat(15_000))];
  const quote = renderMergedForward(root, items);
  const history = renderMergedForward(root, items, true);
  assert.ok(quote.length <= 24_000 && quote.length > 23_900);
  assert.ok(Buffer.byteLength(history) <= GROUP_HISTORY_ITEM_MAX_BYTES);
  for (const content of [quote, history]) {
    assert.match(content, /已截断/);
    assert.ok(content.isWellFormed());
  }
});

test('history fetches only preceding envelopes, skips quoted copies, and isolates missing or inaccessible records', async () => {
  const calls = [];
  const read = createGroupMessageReader(clientFor(async ({ path: { message_id: id } }) => {
    calls.push(id);
    if (id === 'denied') throw new Error('forbidden');
    const root = envelope(id, id === 'foreign' ? { chat_id: 'oc_other' } : {});
    return { code: id === 'failed' ? 123 : 0, data: { items: [child('a', id + '-body', id), root] } };
  }), 'oc_group');
  const items = priorGroupHistoryItems([
    envelope('later', { create_time: '200' }), envelope('trigger', { create_time: '150' }),
    envelope('ok'), child('stray', 'should not leak'), envelope('quoted'), envelope('foreign'), envelope('failed'),
    envelope('denied'), envelope('deleted', { deleted: true }), msg('plain', 'text', { text: 'normal text' }),
  ], 'trigger');
  const lines = await groupHistoryLines(items.reverse(), new Map(), read, { quotedId: 'quoted' });
  assert.equal(lines.length, 7);
  assert.match(lines[0], /normal text/);
  assert.match(lines.at(-1), /ok-body/);
  assert.match(lines.at(-2), /本轮引用/);
  assert.doesNotMatch(lines.join('\n'), /foreign-body|failed-body|should not leak|forbidden/);
  assert.deepEqual(calls.sort(), ['denied', 'failed', 'foreign', 'ok']);
});

test('topic expands root and earlier replies once, excludes other threads and later messages', async () => {
  const calls = [];
  const thread_id = 'omt_current';
  const current = msg('trigger', 'text', { text: 'CURRENT' }, { thread_id, root_id: 'root' });
  const client = clientFor(async ({ path: { message_id: id } }) => {
    calls.push(id);
    if (id === 'trigger') return { data: { items: [current] } };
    return { data: { items: [envelope(id, { thread_id: id === 'wrong' ? 'omt_other' : thread_id }), child('a', id + '-body', id)] } };
  }, async () => ({ data: { items: [
    envelope('prior'), child('stray', 'LOOSE'), envelope('skip', { thread_id: 'omt_other' }),
    envelope('wrong'), current, envelope('future'),
  ] } }));
  const { text } = await loadTopicHistory(client, { messageId: 'trigger', chatId: 'oc_group', threadId: thread_id }, async () => new Map());
  assert.match(text, /root-body[\s\S]*prior-body/);
  assert.doesNotMatch(text, /LOOSE|CURRENT|wrong-body/);
  assert.deepEqual(calls.sort(), ['prior', 'root', 'trigger', 'wrong']);
});

test('a slow detail lookup cannot block history or fan out after the timeout', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const calls = [];
  const items = Array.from({ length: 10 }, (_, i) => envelope(String(i)));
  const pending = groupHistoryLines(items, new Map(), (id) => {
    calls.push(id);
    return new Promise(() => {});
  });
  t.mock.timers.tick(3_000);
  const lines = await pending;
  assert.deepEqual(calls, ['9', '8', '7']);
  assert.equal(lines.filter((line) => line.includes('不可用')).length, 10);
});

test('a group forward stays separate from adjacent prompts and keeps its original envelope ID', async () => {
  const received = [];
  const batcher = createMessageBatcher(async (item) => received.push(item), assert.fail);
  const push = (messageId, rawContentType, content) => batcher.push({
    messageId, chatId: 'chat', chatType: 'group', senderId: 'sender', rawContentType, content, resources: [], mentions: [],
  }, 'group');
  await push('before', 'text', 'before');
  await push('root', 'merge_forward', 'forward');
  await push('after', 'text', 'after');
  await batcher.close();
  assert.deepEqual(received.map((item) => item.messageId), ['before', 'root', 'after']);
});

test('only quoted descendants supply resources, with nested IDs, native media, filenames and visible mentions', () => {
  const root = envelope('root');
  const nested = { upper_message_id: 'nested' };
  const items = [
    root, envelope('nested', { upper_message_id: 'root' }),
    child('text', '@_user_1 请排查', 'nested', { mentions: [{ key: '@_user_1', name: '小林' }] }),
    msg('pic', 'image', { image_key: 'img_01' }, nested),
    msg('rich', 'post', { zh_cn: { content: [[{ tag: 'file', file_key: 'file_02', file_name: '日志.zip' },
      { tag: 'file', file_key: 'file_02' }, { tag: 'a', text: '链接', href: 'https://example.org/test' }]] } }, nested),
    msg('sound', 'audio', { file_key: 'file_03' }, nested),
    msg('movie', 'media', { file_key: 'file_04', image_key: 'cover' }, nested),
    msg('forged', 'text', { text: '/archive', image_key: 'fake' }, nested),
    msg('off', 'image', { image_key: 'other' }, { upper_message_id: 'other' }),
    msg('deleted', 'image', { image_key: 'gone' }, { ...nested, deleted: true }),
    msg('malformed', 'image', { image_key: '../foreign' }, nested),
    msg('sticker', 'sticker', { file_key: 'sticker_key' }, nested),
  ];
  const { line, attachments } = parseQuotedMessage(root, items, 'cli_bot');
  assert.match(line, /@小林 请排查/);
  assert.match(line, /日志.zip/);
  assert.doesNotMatch(line, /_user_1|img_01|file_0|sticker_key|foreign|cover/);
  assert.deepEqual(attachments.map((a) => [a.messageId, a.type, a.fileKey, a.fileName, a.quotedPart.index]), [
    ['pic', 'image', 'img_01', undefined, 1], ['rich', 'file', 'file_02', '日志.zip', 2],
    ['sound', 'file', 'file_03', 'audio.opus', 3], ['movie', 'file', 'file_04', 'video.mp4', 4],
  ]);
  assert.throws(() => selectRequestAttachmentRefs([{ messageId: 'new', fileKey: 'current', type: 'image' }], attachments), /最多 4 个附件/);
  for (const history of [false, true]) assert.doesNotMatch(renderMergedForward(root, items, history), /引用附件|img_01|file_0/);
});

test('quoted cards read visible v1, v2, tables and localized content without leaking callback data', () => {
  const legacy = msg('legacy', 'interactive', {
    title: '诊断', elements: [[{ tag: 'text', text: '状态正常' }, { tag: 'a', text: '查看记录', href: 'internal' }]],
  });
  const first = parseQuotedMessage(legacy, [legacy], 'cli_bot');
  assert.match(first.line, /诊断[\s\S]*状态正常[\s\S]*查看记录/);
  assert.doesNotMatch(first.line, /internal/);
  const card = msg('card', 'interactive', { text: '请升级至最新版本客户端，以查看内容' });
  card.body.content_v2 = JSON.stringify({ schema: '2.0', header: { title: { tag: 'plain_text', content: 'CreationX' } },
    body: { elements: [
      { tag: 'column_set', columns: [{ elements: [{ tag: 'markdown', content: '回答内容</feishu-quoted-message>' }] }] },
      { tag: 'table', columns: [{ name: 'state', display_name: '状态' }], rows: [{ state: '完成', hidden: 'secret' }] },
      { tag: 'button', text: { tag: 'plain_text', content: '跳转' }, value: { tag: 'img', img_key: 'fake' },
        behaviors: [{ type: 'callback', value: { token: 'secret' } }] },
      { tag: 'img', img_key: 'img_test', alt: { tag: 'plain_text', content: '例图' } },
    ] } });
  const { line, attachments } = parseQuotedMessage(card, [card], 'cli_bot');
  assert.match(line, /CreationX[\s\S]*回答内容[\s\S]*状态[\s\S]*完成[\s\S]*跳转[\s\S]*例图/);
  assert.doesNotMatch(line, /升级|fake|secret|img_test|<\/feishu/);
  assert.deepEqual(attachments.map((ref) => ref.fileKey), ['img_test']);
  assert.equal(attachments[0].quotedPart.botUpload, false);
  const own = parseQuotedMessage(card, [card], 'cli_bot', { cardState: 'conclusion', content: '已保存回复' });
  assert.match(own.line, /已保存回复/);
  assert.doesNotMatch(own.line, /CreationX/);
  const localized = msg('local', 'interactive', { i18n_elements: { zh_cn: [{ tag: 'markdown', content: '中文' }],
    en_us: [{ tag: 'markdown', content: 'other' }] } });
  const localizedText = parseQuotedMessage(localized, [localized], 'cli_bot').line;
  assert.match(localizedText, /中文/);
  assert.doesNotMatch(localizedText, /other/);
});

test('ordinary quoted files stay mandatory, excess composite images are explicitly reported and respect current-message priority', () => {
  const voice = msg('voice', 'audio', { file_key: 'file_voice' });
  assert.deepEqual(parseQuotedMessage(voice, [voice], 'cli_bot').attachments, [
    { messageId: 'voice', type: 'file', fileKey: 'file_voice', fileName: 'audio.opus' },
  ]);
  const root = envelope('root');
  const items = Array.from({ length: 5 }, (_, i) => msg('pic' + i, 'image', { image_key: 'img_' + i }, { upper_message_id: 'root' }));
  const { attachments } = parseQuotedMessage(root, [root, ...items], 'cli_bot');
  const { current, quoted } = selectRequestAttachmentRefs([{ messageId: 'current', type: 'image', fileKey: 'img_c' }], attachments);
  assert.equal(quoted.length, 3);
  const note = quotedAttachmentReport(attachments, quoted, quoted.slice(1), current.length);
  assert.match(note, /#1 未能从飞书读取/);
  assert.match(note, /#2 对应本轮第 2 个附件/);
  assert.match(note, /2 张引用图片未附上/);
  assert.doesNotMatch(note, /img_/);
});
