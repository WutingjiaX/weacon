import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { loadTopicHistory, buildFeishuTopicHistoryPrompt } from '../module/user-bot-gateway/topic-history.ts';

const msg = (id, text, extra = {}) => ({
  message_id: id, chat_id: 'oc_group', thread_id: 'omt_current', root_id: 'om_root',
  msg_type: 'text', create_time: '1000', sender: { id: 'ou_user' }, body: { content: JSON.stringify({ text }) }, ...extra,
});
function clientFor(items, { current = msg('om_trigger', 'current request', { parent_id: 'om_root' }), root = msg('om_root', 'root content'), pageSize = 50 } = {}) {
  const requests = [];
  const client = { im: { v1: { message: {
    get: async ({ path }) => ({ code: 0, data: { items: [path.message_id === 'om_trigger' ? current : root] } }),
    list: async ({ params }) => {
      requests.push(params);
      assert.equal(params.container_id_type, 'thread');
      assert.equal(params.container_id, 'omt_current');
      assert.equal(params.sort_type, 'ByCreateTimeAsc');
      const offset = Number(params.page_token || 0);
      return { code: 0, data: { items: items.slice(offset, offset + pageSize), has_more: offset + pageSize < items.length,
        page_token: offset + pageSize < items.length ? String(offset + pageSize) : undefined } };
    },
  } } } };
  return { client, requests };
}
const input = { chatId: 'oc_group', messageId: 'om_trigger', threadId: 'omt_current' };

test('reads every prior message across pages, including root, without mixing other topics or later replies', async () => {
  const history = Array.from({ length: 123 }, (_, i) => msg(`om_${i}`, `history-${i}`));
  const { client, requests } = clientFor([
    msg('om_other', 'OTHER TOPIC', { thread_id: 'omt_other' }),
    ...history, msg('om_0', 'history-0'), msg('om_deleted', 'DELETED', { deleted: true }),
    msg('om_trigger', 'CURRENT'), msg('om_later', 'LATER'),
  ]);
  const result = await loadTopicHistory(client, input, async () => new Map());
  assert.equal(requests.length, 3);
  assert.equal(result.scope, 'topic');
  assert.ok(result.text.startsWith('[1000] ou_user: root content'));
  for (let i = 0; i < 123; i++) assert.ok(result.text.includes(`history-${i}`));
  assert.equal(result.text.split('\n').length, 124);
  assert.doesNotMatch(result.text, /OTHER TOPIC|CURRENT|LATER|DELETED/);
});

test('new root starts with empty history and never lists the group', async () => {
  const { client, requests } = clientFor([], { current: msg('om_trigger', 'new topic', { root_id: undefined, parent_id: undefined }) });
  const result = await loadTopicHistory(client, input, async () => { throw new Error('no earlier cards'); });
  assert.deepEqual(result, { scope: 'topic', threadId: 'omt_current', text: '' });
  assert.equal(requests.length, 0);
});

test('hydrates all card pages and preserves full text beyond ordinary group history limits', async () => {
  const cards = Array.from({ length: 110 }, (_, i) => msg(`om_card_${i}`, 'placeholder', { msg_type: 'interactive' }));
  const { client } = clientFor([...cards, msg('om_trigger', 'CURRENT')]);
  const batches = [];
  const long = '完整历史'.repeat(5000);
  const result = await loadTopicHistory(client, input, async (ids) => {
    batches.push(ids);
    return new Map(ids.map((id) => [id, { content: id === 'om_card_0' ? long : `answer-${id}`, cardState: 'conclusion' }]));
  });
  assert.deepEqual(batches.map((ids) => ids.length), [50, 50, 10]);
  assert.ok(result.text.includes(long));
  assert.ok(Buffer.byteLength(result.text) > 48_000);
  assert.ok(result.text.includes('answer-om_card_109'));
  assert.doesNotMatch(result.text, /已省略|已按群历史上下文上限截断/);
  const prompt = buildFeishuTopicHistoryPrompt(result);
  assert.match(prompt, /scope="topic" thread_id="omt_current"/);
  assert.ok(prompt.includes(long));
});

test('missing thread identity or pagination failures never fall back to group history or partial context', async () => {
  const noId = clientFor([], { current: msg('om_trigger', 'CURRENT', { thread_id: undefined }) });
  await assert.rejects(loadTopicHistory(noId.client, { ...input, threadId: null }, async () => new Map()), /话题 ID/);
  assert.equal(noId.requests.length, 0);
  const mismatch = clientFor([], { current: msg('om_trigger', 'CURRENT', { thread_id: 'omt_other' }) });
  await assert.rejects(loadTopicHistory(mismatch.client, input, async () => new Map()), /话题 ID/);
  const missingCurrent = clientFor([msg('om_a', 'history')]);
  await assert.rejects(loadTopicHistory(missingCurrent.client, input, async () => new Map()), /未找到当前消息/);
  const loop = clientFor([]);
  loop.client.im.v1.message.list = async () => ({ data: { items: [], has_more: true, page_token: 'same' } });
  await assert.rejects(loadTopicHistory(loop.client, input, async () => new Map()), /分页不完整/);
  const failure = clientFor([]);
  failure.client.im.v1.message.list = async () => ({ code: 999 });
  await assert.rejects(loadTopicHistory(failure.client, input, async () => new Map()), /读取话题历史失败/);
});

test('thread context is selected by group mode and delivered on resumed turns without a feature switch', () => {
  const runtime = readFileSync(new URL('../module/user-bot-gateway/runtime.ts', import.meta.url), 'utf8');
  const start = runtime.indexOf('const mode = row.feishu_chat_mode');
  const end = runtime.indexOf('const response = await active.channel.rawClient.im.v1.message.list', start);
  const selection = runtime.slice(start, end);
  assert.match(selection, /getGroupInfo/);
  assert.match(selection, /if \(mode === 'topic'\)/);
  assert.match(selection, /return await loadTopicHistory/);
  assert.doesNotMatch(selection, /topicAutoReply|topicGroupEnabled/);
  const dispatcher = readFileSync(new URL('../module/user-bot-gateway/dispatcher.ts', import.meta.url), 'utf8');
  assert.match(dispatcher, /dispatchText = `\$\{buildFeishuTopicHistoryPrompt/);
  assert.match(dispatcher, /groupHistory.scope !== 'topic' && groupHistory.text/);
});
