import assert from 'node:assert/strict';
import test from 'node:test';
import { buildUserBotAccessGuidanceCard } from '../module/user-bot-gateway/access-guidance-card.ts';

const row = { card_kind: 'turn', card_state: 'error', chat_type: 'group', sender_kind: 'user', sender_open_id: 'ou_guest' };
const owner = 'ou_owner';

test('account and space failures guide guests through login, owner invitation and retry', () => {
  for (const content of [
    '未找到对应的 Weacon 用户，请先登录平台后重试。',
    '消息处理失败：团队不存在',
    '执行失败：团队不存在',
    '消息处理失败：团队不存在\n\n请完成配置之后，重新发起对话～',
  ]) {
    const card = buildUserBotAccessGuidanceCard(row, content, owner);
    assert.equal(card.schema, '2.0');
    assert.equal(card.header.template, 'orange');
    const elements = card.body.elements;
    assert.equal(elements.at(-2).tag, 'hr');
    const link = elements.at(-1).columns[0].elements[0];
    assert.equal(link.type, 'primary_text');
    assert.deepEqual(link.behaviors, [
      { type: 'open_url', default_url: 'http://127.0.0.1:4600/weacon' },
    ]);
    const text = elements.filter(v => v.tag === 'markdown').map(v => v.content).join('\n');
    assert.match(text, /登录后.*<at id=ou_owner><\/at>.*本群对应的开发空间/);
    assert.match(text, /重新 \*\*@ Bot\*\*/);
    assert.match(text, /空间状态与群聊绑定/);
    assert.doesNotMatch(JSON.stringify(card), /团队不存在|已自动加入|callback/);
  }
});

test('unrelated failures, owners, external bots and other card states keep their original cards', () => {
  for (const overrides of [
    { chat_type: 'p2p' }, { chat_type: null }, { card_kind: 'worktree_setup' },
    { card_kind: 'tasks' }, { card_state: 'conclusion' }, { card_state: 'processing' },
    { sender_kind: 'app' }, { sender_kind: null }, { sender_open_id: owner }, { sender_open_id: null },
  ]) assert.equal(buildUserBotAccessGuidanceCard({ ...row, ...overrides }, '消息处理失败：团队不存在', owner), null);
  for (const content of ['数据库连接失败', 'Bot 未允许其他用户发起群聊协同',
    '平台官方 Bot 暂时无法识别你的企业邮箱', '执行失败：脚本报告团队不存在']) {
    assert.equal(buildUserBotAccessGuidanceCard(row, content, owner), null);
  }
});

test('missing or invalid owner identity falls back without creating arbitrary mentions', () => {
  for (const ownerId of [null, '', 'all', 'ou_owner></at><at id=all']) {
    const card = buildUserBotAccessGuidanceCard(row, '消息处理失败：团队不存在', ownerId);
    const text = JSON.stringify(card);
    assert.doesNotMatch(text, /<at/);
    assert.match(text, /请联系 Bot 所有者/);
  }
});
