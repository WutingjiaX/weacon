import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { groupInitializationLoader } from './group-initialization-test-loader.mjs';

const load = groupInitializationLoader();
const { buildUserBotTurnCard, buildUserBotWorktreeCard, buildUserBotHelpCard, buildGroupArchiveCard } = load('module/user-bot-gateway/cards.ts');
const base = { state: 'queued', content: 'queued', platformUrl: 'https://example.test/chat',
  turnControl: { id: 'opaque-control', revision: 7, cancel: true, insert: true, stop: false, preview: 'hihi' } };
const flatten = value => Array.isArray(value) ? value.flatMap(flatten)
  : value && typeof value === 'object' ? [value, ...Object.values(value).flatMap(flatten)] : [];
const controls = card => flatten(card).filter(v => v.tag === 'button' && v.behaviors?.some(b => b.type === 'callback'));

test('queued card controls bind the individual message with an opaque ID and revision', () => {
  const card = buildUserBotTurnCard(base);
  assert.equal(card.header.title.content, '已加入队列');
  assert.deepEqual(controls(card).map(b => b.text.content), ['插入', '撤回']);
  for (const b of controls(card)) {
    assert.deepEqual(Object.keys(b.behaviors[0].value).sort(), ['action','controlId','operation','revision']);
    assert.equal(b.behaviors[0].value.controlId, 'opaque-control');
    assert.equal(b.behaviors[0].value.revision, 7);
    assert.notEqual(b.width, 'fill');
  }
  assert.ok(JSON.stringify(card).includes('hihi'));
});

test('unsupported insert is hidden while cancellation remains available', () => {
  assert.deepEqual(controls(buildUserBotTurnCard({ ...base, turnControl: { ...base.turnControl, insert: false } })).map(b => b.text.content), ['撤回']);
  assert.equal(controls(buildUserBotTurnCard({ ...base, turnControl: undefined })).length, 0);
});

test('running card groups its red text stop with the platform link below one divider', () => {
  const card = buildUserBotTurnCard({ ...base, state: 'processing', turnControl: { ...base.turnControl, stop: true, cancel: false, insert: false } });
  assert.deepEqual(controls(card).map(b => b.text.content), ['停止']);
  const columns = flatten(card).filter(v => v.tag === 'column');
  assert.deepEqual(columns.map(v => v.width), ['auto', 'auto', 'auto']);
  assert.equal(controls(card)[0].type, 'danger_text');
  assert.equal(card.body.elements.filter(v => v.tag === 'hr').length, 1);
  assert.equal(card.body.elements.at(-1).tag, 'column_set');
  assert.ok(JSON.stringify(card).includes('排队消息仍会继续执行'));
});

test('pending and terminal controls disappear, including an obsolete question form', () => {
  for (const state of ['confirming','inserted','cancelled','stopped','ended']) {
    const card = buildUserBotTurnCard({ ...base, state: 'awaiting_user', questions: [{ question: 'question' }],
      turnControl: { ...base.turnControl, state, stop: false, cancel: false, insert: false } });
    assert.equal(controls(card).length, 0, state);
    assert.equal(flatten(card).filter(v => v.tag === 'form').length, 0, state);
    assert.ok(flatten(card).some(v => v.tag === 'button' && v.behaviors?.some(b => b.type === 'open_url')), state);
  }
});

test('platform action order, separators, colors and callback fences are preserved', () => {
  const card = buildUserBotTurnCard({ ...base, turnControl: { ...base.turnControl, stop: true } });
  const footer = card.body.elements.at(-1);
  const actions = flatten(footer).filter(v => v.tag === 'button');
  assert.deepEqual(actions.map(v => v.text.content), ['点击进入平台','停止','插入','撤回']);
  assert.deepEqual(actions.map(v => v.type), ['primary_text','danger_text','primary_text','text']);
  assert.equal(flatten(footer).filter(v => v.tag === 'markdown' && v.content === '·').length, 3);
  assert.ok(actions.every(v => v.width === 'default' && v.size === 'tiny'));
  for (const button of actions.slice(1)) {
    assert.equal(button.behaviors[0].value.controlId, base.turnControl.id);
    assert.equal(button.behaviors[0].value.revision, base.turnControl.revision);
  }
  const pending = buildUserBotTurnCard({ ...base, turnControl: { ...base.turnControl, state: 'confirming' } });
  assert.equal(controls(pending).length, 0, 'stale capability flags must not expose controls while confirming');
});

test('user-configured help and welcome buttons keep their original appearance and payloads', () => {
  const custom = [
    { type: 'url', label: '自定义链接', value: 'https://example.test/custom' },
    { type: 'new_chat', label: '自定义新建', value: 'custom prompt' },
    { type: 'webhook', label: '自定义操作', value: 'custom-hook' },
  ];
  const help = buildUserBotHelpCard({ content: '帮助', actions: custom });
  const ready = buildUserBotWorktreeCard({ state: 'conclusion', content: '就绪', platformUrl: 'https://example.test/task', welcomeActions: custom });
  for (const card of [help, ready]) {
    const buttons = flatten(card).filter(v => v.tag === 'button' && custom.some(a => a.label === v.text.content));
    assert.deepEqual(buttons.map(v => v.type), ['default','primary','default']);
    assert.ok(buttons.every(v => v.width === 'fill'));
    assert.equal(buttons[0].behaviors[0].default_url, custom[0].value);
    assert.equal(buttons[1].behaviors[0].value.actionIndex, 1);
    assert.equal(buttons[2].behaviors[0].value.actionIndex, 2);
  }
  assert.equal(ready.body.elements.at(-1).columns[0].elements[0].type, 'primary_text');
});

test('archive confirmation retains its confirmation dialog in the red text footer', () => {
  const card = buildGroupArchiveCard({ stage: 'ready', requirement: { id: 1, name: '需求' },
    tasks: [{ taskId: 'task', name: 'Task', devbox: 'DevBox', status: 'pending' }] });
  assert.equal(card.body.elements.at(-2).tag, 'hr');
  const button = card.body.elements.at(-1).columns[0].elements[0];
  assert.equal(button.type, 'danger_text');
  assert.equal(button.behaviors[0].value.action, 'confirm_group_archive');
  assert.equal(button.confirm.title.content, '确认归档？');
});

test('processing and queued cards are eligible quoted targets without success-only filtering', async () => {
  let sql;
  const loader = groupInitializationLoader({
    'module/rds': { queryOneWeaconRow: async query => { sql = query; return { content_encrypted: 'hihi', card_state: 'processing',
      target_task_id: 'task', target_chat_id: 'chat', target_provider: 'codex' }; } },
    'module/rds/schema': {}, 'module/analytics/bot-links': {},
    'module/user-bots/credentials': { decryptBotSecret: x => x },
    'module/user-bot-gateway/logs': {},
  });
  const { resolveReferencedBotTurn } = loader('module/user-bot-gateway/store.ts');
  const turn = await resolveReferencedBotTurn({ botId: 1, chatId: 'group', sentMessageId: 'card' });
  assert.equal(turn.chatId, 'chat');
  assert.equal(turn.cardState, 'processing');
  assert.match(sql, /outbox\.bot_id = \? AND outbox\.feishu_chat_id = \?/);
  assert.doesNotMatch(sql, /card_state = 'conclusion'|status = 'succeeded'/);
});

test('an unresolved known Bot card cannot fall back to an unrelated new conversation', () => {
  const source = readFileSync(new URL('../module/user-bot-gateway/dispatcher.ts', import.meta.url), 'utf8');
  assert.match(source, /if \(referencedTurn && !resumableReferencedChat\)[\s\S]*TaskPendingError/);
});
