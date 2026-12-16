import assert from 'node:assert/strict';
process.env.WEACON_AGENT_WS_GATEWAY_SECRET = 'test-gateway';
import fs from 'node:fs';
import test from 'node:test';
import ts from 'typescript';
import { callbackPolicyForFixture } from './local-callback-test-modules.mjs';
import * as platformUi from '../module/bot/notify-ui.ts';
import * as agentUi from '../../weacon-agent/src/notify-ui.ts';
import { buildAgentNotificationCard } from '../module/lark/notification-card.ts';
import { buildNotifyFormCard, parseNotifyFormSchema } from '../module/bot/notify-form.ts';

const input = { title: '部署完成', message: '**完成** <at id=all></at>', level: 'success', devboxName: 'devbox' };
const style = {
  header: { color: 'purple', subtitle: '测试环境', icon: { type: 'standard', token: 'computer_outlined' },
    tags: [{ text: '待验收', color: 'orange' }] },
  body: { format: 'plain', size: 'large', align: 'center', color: 'grey' },
};
const schema = parseNotifyFormSchema({ version: 1, fields: [{ key: 'reply', label: '答复', type: 'input' }] });

for (const [name, parser] of [['agent', agentUi], ['platform', platformUi]]) {
  test(`${name}: accepts bounded UI and preserves omitted defaults`, () => {
    assert.deepEqual(parser.parseNotifyUi(style), style);
    assert.deepEqual(parser.parseNotifyUi({}), {});
    assert.equal(parser.parseNotifyUiForChannel(undefined, 'platform'), undefined);
    assert.deepEqual(parser.parseNotifyUiForChannel(style, 'all'), style);
    for (const color of platformUi.HEADER_COLORS) assert.equal(parser.parseNotifyUi({ header: { color } }).header.color, color);
    assert.deepEqual(parser.parseNotifyUi({ header: { icon: { type: 'image', key: 'img_v3_test' } } }).header.icon,
      { type: 'image', key: 'img_v3_test' });
    assert.equal(parser.parseNotifyUi({ header: { subtitle: '😀'.repeat(120) } }).header.subtitle, '😀'.repeat(120));
  });

  test(`${name}: rejects malformed fields, unsupported styles and unsafe passthrough`, () => {
    for (const raw of [null, [], 'purple', { config: {} }, { body: null }, { header: [] },
      { header: { color: '#ffffff' } }, { body: { color: 'red' } }, { body: { format: 'markdown', color: 'red' } },
      { body: { format: 'html' } }, { body: { size: 'huge' } }, { body: { align: 'justify' } },
      { body: { format: 'plain', color: '#333333' } }, { body: { text_size: 'large' } },
      { header: { subtitle: '' } }, { header: { subtitle: 'a'.repeat(121) } },
      { header: { icon: { type: 'image', key: 'https://example.com/icon.png' } } },
      { header: { icon: { type: 'standard', token: 'ok', key: 'img_test' } } },
      { header: { icon: { type: 'standard', token: 'bad token' } } },
      { header: { icon: { type: 'image', key: 'img_test', token: 'ok' } } },
      { header: { icon: { type: 'url', url: 'https://example.com' } } },
      { header: { tags: Array(4).fill({ text: 'x', color: 'blue' }) } },
      { header: { tags: [{ text: 'a'.repeat(21), color: 'blue' }] } },
      { header: { tags: [{ text: 'x', color: 'blue', url: 'https://example.com' }] } },
      JSON.parse('{"__proto__": {"header": {"color": "red"}}}')]) {
      assert.throws(() => parser.parseNotifyUi(raw), undefined, JSON.stringify(raw));
    }
    assert.throws(() => parser.parseNotifyUiForChannel({}, 'platform'), /cannot be used/);
  });
}

test('ordinary cards keep the legacy defaults and level colors', () => {
  const card = buildAgentNotificationCard(input);
  assert.deepEqual(card, {
    schema: '2.0', config: { update_multi: true, summary: { content: 'Weacon · 部署完成' } },
    header: { template: 'green', title: { tag: 'plain_text', content: input.title } },
    body: { direction: 'vertical', elements: [
      { tag: 'markdown', content: input.message }, { tag: 'markdown', content: '来源：**devbox**' },
    ] },
  });
  for (const [level, color] of Object.entries({ info: 'blue', success: 'green', warning: 'orange', error: 'red' })) {
    assert.equal(buildAgentNotificationCard({ ...input, level }).header.template, color);
  }
});

test('regular and form cards share header and body styles without changing forms or attribution', () => {
  const regular = buildAgentNotificationCard({ ...input, ui: style });
  const form = buildNotifyFormCard({ ...input, schema, interactionId: 'notify_test', ui: style });
  const previousForm = buildNotifyFormCard({ ...input, schema, interactionId: 'notify_test' });
  assert.deepEqual(regular.header, form.header);
  assert.deepEqual(regular.header, {
    template: 'purple', title: { tag: 'plain_text', content: input.title },
    subtitle: { tag: 'plain_text', content: '测试环境' }, icon: { tag: 'standard_icon', token: 'computer_outlined' },
    text_tag_list: [{ tag: 'text_tag', text: { tag: 'plain_text', content: '待验收' }, color: 'orange' }],
  });
  assert.deepEqual(regular.body.elements[0], form.body.elements[0]);
  assert.deepEqual(regular.body.elements[0], { tag: 'div', text: {
    tag: 'plain_text', content: input.message, text_size: 'heading', text_align: 'center', text_color: 'grey',
  } });
  assert.deepEqual(form.body.elements.slice(1), previousForm.body.elements.slice(1));
  assert.deepEqual(regular.body.elements[1], previousForm.body.elements[1]);
});

test('Markdown, image icons and Unicode truncation render correctly', () => {
  const card = buildAgentNotificationCard({ ...input, title: '😀'.repeat(25), message: '😀'.repeat(4000),
    ui: { header: { icon: { type: 'image', key: 'img_v3_test' } }, body: { size: 'small', align: 'right' } } });
  assert.equal(card.header.title.content, `${'😀'.repeat(20)}...`);
  assert.deepEqual(card.header.icon, { tag: 'custom_icon', img_key: 'img_v3_test' });
  assert.deepEqual(card.body.elements[0], { tag: 'markdown', content: '😀'.repeat(3000), text_size: 'notation', text_align: 'right' });
  assert.match(card.body.elements[1].content, /内容已截断/);
});

function notifierFixture() {
  const sent = [];
  const interactions = [];
  const source = fs.readFileSync(new URL('../module/bot/agent-notifier.ts', import.meta.url), 'utf8');
  const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  const modules = {
    'server-only': {}, './notify-ui': platformUi,
    '../agents/registry': { getAgent: async () => ({ agent_id: 'agent', owner_sso_id: 'owner', name: 'devbox' }) },
    '../auth/users': { getUserBySsoId: async () => ({ email: 'owner@example.com' }) },
    '../lark/cards': { buildAgentNotificationCard }, './notify-form': { buildNotifyFormCard, parseNotifyFormSchema },
    '../tasks/claude': { getInteractiveChatContext: async () => ({ task: { agent_id: 'agent', task_id: 'task' }, chat: { chat_id: 'chat', session_id: 'session', provider: 'codex' } }) },
    '../user-bot-gateway/notify-form-interactions': { createNotifyFormInteraction: async (value) => interactions.push(value) },
    '../lark/messages': { sendCardMessage: async (id, card, eventId) => sent.push({ id, card, eventId }) },
    '../lark/users': { resolveOpenIdByEmail: async () => 'owner-open-id' },
    '../user-bots/registry': { getUserBotNotificationConfig: async () => ({ id: 'bot', appId: 'app', appSecret: 'test', ownerOpenId: 'owner-open-id' }) },
    '../user-bots/lark-app': { sendUserBotCardMessage: async (value) => { sent.push(value); return 'message-id'; } },
  };
  const exports = {};
  new Function('exports', 'require', compiled)(exports, (name) => {
    assert.ok(Object.hasOwn(modules, name), `unexpected dependency ${name}`);
    return modules[name];
  });
  return { ...exports, sent, interactions };
}

test('notifier carries validated UI to platform Bot, User Bot and interactive cards', async () => {
  const fixture = notifierFixture();
  const base = { eventId: 'event', agentId: 'agent', payload: { ...input, channel: 'all', ui: style } };
  await fixture.notifyAgentOwnerByBot(base);
  await fixture.notifyAgentOwnerByBot({ ...base, payload: { ...base.payload, botId: 'app' } });
  await fixture.notifyAgentOwnerByBot({ ...base, payload: { ...base.payload, channel: 'bot', botId: 'app', groupId: 'group', chatId: 'chat',
    interaction: { type: 'form', schema } } });
  assert.equal(fixture.sent.length, 3);
  for (const item of fixture.sent) {
    assert.equal(item.card.header.template, 'purple');
    assert.equal(item.card.body.elements[0].tag, 'div');
  }
  assert.equal(fixture.interactions.length, 1);
  assert.equal(fixture.sent[2].idempotencyKey, 'event');
  await assert.rejects(fixture.notifyAgentOwnerByBot({ ...base, payload: { ...base.payload, ui: { body: { color: 'red' } } } }), /requires body format plain/);
  await assert.rejects(fixture.notifyAgentOwnerByBot({ ...base, payload: { ...base.payload, channel: 'platform' } }), /cannot be used/);
  assert.equal(fixture.sent.length, 3);
});

test('callback rejects invalid UI before writing notifications or calling Bot APIs', async () => {
  const source = fs.readFileSync(new URL('../app/api/callback/route.ts', import.meta.url), 'utf8');
  const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  let effects = 0;
  const modules = {
    'next/server': { NextResponse: { json: (body, options) => ({ body, status: options?.status ?? 200 }) } },
    '@/module/bot/notify-ui': platformUi,
    '@/module/tasks/chat-operation-requests': { acceptChatOperationCallback: async () => {} },
    '@/module/agents/registry': { recordCallback: async () => { effects++; return { id: 1 }; } },
    '@/module/bot/agent-notifier': { notifyAgentOwnerByBot: async () => { effects++; } },
  };
  modules['@/module/local-chats/callback-policy'] = callbackPolicyForFixture(modules);
  const exports = {};
  new Function('exports', 'require', compiled)(exports, (name) => modules[name] ?? {});
  for (const payload of [{ channel: 'all', ui: { body: { color: 'red' } } }, { channel: 'platform', ui: {} }]) {
    const result = await exports.POST({ headers: new Headers({ authorization: 'Bearer test-gateway' }), json: async () => ({ agentId: 'agent', actionType: 'agent-notify', type: 'notify', payload }) });
    assert.equal(result.status, 400);
    assert.equal(result.body.ok, false);
  }
  assert.equal(effects, 0);
});
