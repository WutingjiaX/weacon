import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { renderCardMentions } from '../module/user-bot-gateway/card-mentions.ts';
import { createOutboxMentionRenderer } from '../module/user-bot-gateway/outbox-mentions.ts';
import { guardBotReplyCard } from '../module/user-bot-gateway/bot-loop-guards.ts';

const members = [
  { name: '平台管理员', openId: 'ou_yu' },
  { name: '张三', openId: 'ou_zhang' },
  { name: '张三丰', openId: 'ou_feng' },
  { name: 'Alice Smith', openId: 'ou_alice' },
  { name: 'A+B (Dev)', openId: 'ou_dev' },
];
const at = (id) => `<at id=ou_${id}></at>`;
const row = { bot_id: 1, feishu_chat_id: 'oc_group', chat_type: 'group', card_kind: 'turn', card_state: 'conclusion' };
const page = (items = members) => ({ code: 0, data: {
  items: items.map(({ name, openId }) => ({ name, member_id: openId })), has_more: false,
} });
const client = (get, request = async () => ({ code: 0, data: { items: [] } })) => ({
  im: { v1: { chatMembers: { get } } }, request,
});

const botName = 'PM Agent 三号机- 铃原东治';
const botPage = (items = [{ bot_name: botName, bot_id: 'ou_bot' }]) => ({ code: 0, data: { items } });

test('group bot names become native mentions using the sending client and cached bot open IDs', async () => {
  const calls = [];
  const bot = client(async () => page(), async (request) => { calls.push(request); return botPage(); });
  const render = createOutboxMentionRenderer();
  const text = `@${botName} 麻烦再 @ 我一下。@平台管理员`;
  for (let i = 0; i < 2; i++) {
    assert.equal(await render(text, row, bot), `${at('bot')} 麻烦再 @ 我一下。${at('yu')}`);
  }
  assert.deepEqual(calls, [{ method: 'GET', url: '/open-apis/im/v1/chats/oc_group/members/bots' }]);
});

test('bot names share ambiguity, ID validation and markdown protection with human names', async () => {
  const bot = client(async () => page(), async () => botPage([
    { bot_name: botName, bot_id: 'ou_bot' }, { bot_name: botName, bot_id: 'ou_bot' },
    { bot_name: '张三', bot_id: 'ou_other_bot' },
    { bot_name: '同名机器人', bot_id: 'ou_bot_a' }, { bot_name: '同名机器人', bot_id: 'ou_bot_b' },
    { bot_name: '非法机器人', bot_id: 'cli_app' },
  ]));
  const protectedText = `\`@${botName}\` https://example.com/@${botName} <at id=ou_bot>@${botName}</at>`;
  const text = `@张三 @同名机器人 @非法机器人 @${botName}。\n${protectedText}`;
  assert.equal(await createOutboxMentionRenderer()(text, row, bot),
    `@张三 @同名机器人 @非法机器人 ${at('bot')}。\n${protectedText}`);
});

test('failed or incomplete bot lookup preserves all text and retries without caching partial identities', async () => {
  for (const request of [
    async () => { throw new Error('offline'); },
    async () => ({ code: 999 }),
    async () => ({ code: 0, data: {} }),
    async () => botPage([{ bot_id: 'ou_bot' }]),
    async () => botPage([{ bot_name: botName }]),
    async () => ({ code: 0, data: { items: [], has_more: true } }),
    async () => ({ code: 0, data: { items: [], trigger_security_conf_limit: true } }),
    () => new Promise(() => {}),
  ]) {
    const render = createOutboxMentionRenderer({ timeoutMs: 10 });
    const bot = client(async () => page(), request);
    const text = `@平台管理员 @${botName}`;
    assert.equal(await render(text, row, bot), text);
    bot.request = async () => botPage();
    assert.equal(await render(text, row, bot), `${at('yu')} ${at('bot')}`);
  }
});

test('native bot replacements still obey the final source-bot reply guard', async () => {
  const content = await createOutboxMentionRenderer()(`@${botName} @平台管理员`, row,
    client(async () => page(), async () => botPage()));
  const card = { content };
  assert.equal(guardBotReplyCard(card, { sender_kind: 'user' }), card);
  assert.deepEqual(guardBotReplyCard(card, { sender_kind: 'app', sender_open_bot_id: 'ou_bot' }),
    { content: `Bot ${at('yu')}` });
});

test('mentions match full Chinese/English names, punctuation and escaped regex characters', () => {
  const result = renderCardMentions('通知并艾特@平台管理员，@张三丰 / @张三。**@Alice Smith** (@A+B (Dev)) @未知 @张三丰丰', members);
  assert.equal(result.content, `通知并艾特${at('yu')}，${at('feng')} / ${at('zhang')}。**${at('alice')}** (${at('dev')}) @未知 @张三丰丰`);
  assert.equal(result.replaced, 5);
});

test('duplicate identities are deduplicated but ambiguous names and invalid IDs stay plain', () => {
  const result = renderCardMentions('@张三 @平台管理员 @坏人', [...members, members[0],
    { name: ' 张三 ', openId: 'ou_other' }, { name: '坏人', openId: 'all' }]);
  assert.equal(result.content, `@张三 ${at('yu')} @坏人`);
  assert.deepEqual(result.unresolved, ['张三', '坏人']);
});

test('code, existing tags, URLs, emails, destinations and escaped mentions stay intact', () => {
  const samples = [
    '`@平台管理员`', '``code ` @平台管理员``', '```ts\n@平台管理员\n```',
    '~~~~\n```\n@平台管理员\n~~~~', '````\n```\n@平台管理员\n````',
    '<at id=ou_existing>@平台管理员</at>', 'https://example.com/@平台管理员',
    'www.example.com/@平台管理员', 'mailto:foo@张三.com', 'foo@张三.com',
    'foo@Alice.com', '[label](./@平台管理员 "@张三")', '[label](./nested(@张三))',
    '[ref]: /@张三 "@平台管理员"', '\\@平台管理员',
  ];
  for (const sample of samples) {
    const source = `${sample}\n请 @平台管理员 查收`;
    assert.equal(renderCardMentions(source, members).content, `${sample}\n请 ${at('yu')} 查收`, sample);
  }
  for (const sample of ['```\n@平台管理员', '`@平台管理员', '[label](./@张三']) {
    assert.equal(renderCardMentions(sample, members).content, sample);
  }
});

test('space and tab indented code stays unchanged while following prose mentions render', () => {
  for (const indent of ['    ', '        ', '\t', '  \t']) {
    for (const newline of ['\n', '\r\n']) {
      const code = `${indent}@张三${newline}${indent}@平台管理员`;
      assert.equal(renderCardMentions(`${code}${newline}${newline}请 @张三 查收`, members).content,
        `${code}${newline}${newline}请 ${at('zhang')} 查收`);
    }
  }
});

test('same-line backtick runs are inline code, not unclosed fenced blocks', () => {
  for (const ticks of ['```', '````', '`````']) {
    for (const indent of ['', ' ', '   ']) {
      const code = `${indent}${ticks}示例 @平台管理员${ticks}`;
      assert.equal(renderCardMentions(`${code}\n请 @张三 查收`, members).content,
        `${code}\n请 ${at('zhang')} 查收`);
    }
  }
  // Tilde fences may have backticks in their info string.
  const code = '~~~example `code`\n@张三\n~~~';
  assert.equal(renderCardMentions(`${code}\n请 @张三 查收`, members).content,
    `${code}\n请 ${at('zhang')} 查收`);
});

test('Chinese punctuation separates prose mentions from bare URLs without exposing link destinations', () => {
  for (const url of ['https://example.com', 'www.example.com', 'https://example.com/@张三']) {
    for (const punctuation of ['，', '。', '！', '？', '、', '：', '；', '）', '】', '”']) {
      assert.equal(renderCardMentions(`${url}${punctuation}@张三 请查收`, members).content,
        `${url}${punctuation}${at('zhang')} 请查收`);
    }
  }
  for (const link of ['[链接](https://example.com/，@张三)', '[链接](./，@张三)', '[ref]: https://example.com/，@张三']) {
    assert.equal(renderCardMentions(`${link}\n请 @张三 查收`, members).content,
      `${link}\n请 ${at('zhang')} 查收`);
  }
});

test('only group conclusion turns with at text request members', async () => {
  const render = createOutboxMentionRenderer();
  let calls = 0;
  const bot = client(async () => { calls++; return page(); });
  for (const change of [
    { chat_type: 'p2p' }, { chat_type: null }, { card_kind: 'help' },
    { card_kind: 'worktree_setup' }, { card_kind: 'group_archive' },
    ...['queued', 'processing', 'awaiting_user', 'error'].map((card_state) => ({ card_state })),
  ]) assert.equal(await render('@平台管理员', { ...row, ...change }, bot), '@平台管理员');
  assert.equal(await render('没有提及', row, bot), '没有提及');
  assert.equal(calls, 0);
  assert.equal(await render('@平台管理员', row, bot), at('yu'));
  assert.equal(calls, 1);
});

test('all pages are loaded before detecting duplicate names', async () => {
  const calls = [];
  const bot = client(async (request) => {
    calls.push(request);
    return request.params.page_token
      ? page([{ name: '平台管理员', openId: 'ou_other' }])
      : { ...page(), data: { ...page().data, has_more: true, page_token: 'next' } };
  });
  assert.equal(await createOutboxMentionRenderer()('@平台管理员', row, bot), '@平台管理员');
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0], { path: { chat_id: row.feishu_chat_id }, params: {
    member_id_type: 'open_id', page_size: 100, page_token: undefined,
  } });
});

test('cache coalesces requests, expires after five minutes and isolates bots, groups and client replacement', async () => {
  let now = 0;
  let calls = 0;
  const get = async () => { calls++; return page(); };
  const bot = client(get);
  const render = createOutboxMentionRenderer({ now: () => now });
  assert.deepEqual(await Promise.all([render('@平台管理员', row, bot), render('@平台管理员', row, bot)]), [at('yu'), at('yu')]);
  assert.equal(calls, 1);
  now = 299_999;
  await render('@平台管理员', row, bot);
  assert.equal(calls, 1);
  now = 300_000;
  await render('@平台管理员', row, bot);
  await render('@平台管理员', { ...row, bot_id: 2 }, bot);
  await render('@平台管理员', { ...row, feishu_chat_id: 'oc_other' }, bot);
  await render('@平台管理员', row, client(get));
  assert.equal(calls, 5);
});

test('cache evicts its oldest entry at capacity', async () => {
  let calls = 0;
  const bot = client(async () => { calls++; return page(); });
  const render = createOutboxMentionRenderer({ maxEntries: 2 });
  for (const bot_id of [1, 2, 3, 1]) await render('@平台管理员', { ...row, bot_id }, bot);
  assert.equal(calls, 4);
});

test('lookup errors, invalid pages and timeouts preserve text and do not poison the cache', async () => {
  for (const get of [
    async () => { throw new Error('offline'); },
    async () => ({ code: 999 }),
    async () => ({ code: 0, data: {} }),
    async () => ({ ...page(), data: { ...page().data, trigger_security_conf_limit: true } }),
    async () => ({ code: 0, data: { items: [{ member_id: 'ou_unknown' }] } }),
    async () => ({ ...page(), data: { ...page().data, has_more: true } }),
    async () => ({ ...page(), data: { ...page().data, has_more: true, page_token: 'same' } }),
    () => new Promise(() => {}),
  ]) {
    const render = createOutboxMentionRenderer({ timeoutMs: 10 });
    const bot = client(get);
    assert.equal(await render('@平台管理员', row, bot), '@平台管理员');
    bot.im.v1.chatMembers.get = async () => page();
    assert.equal(await render('@平台管理员', row, bot), at('yu'));
  }
});

test('outbox wires source chat type and uses the sending REST client before building turn cards', async () => {
  const read = (file) => readFile(new URL(`../module/user-bot-gateway/${file}`, import.meta.url), 'utf8');
  const [store, runtime, requirements] = await Promise.all([
    read('store.ts'),
    read('runtime.ts'),
    read('../user-bots/open-platform-requirements.ts'),
  ]);
  assert.match(store, /SELECT o\.\*, bot\.owner_sso_id, message\.target_provider, message\.chat_type/);
  assert.match(runtime, /await renderOutboxMentions\(outboxContent, row, outbound\.client\)/);
  assert.match(runtime, /buildUserBotTurnCard\(\{\s*state: row.card_state,\s*content: mentionedContent/);
  assert.match(requirements, /requiredTenantScopes:[\s\S]*'im:chat\.members:read'/);
});
