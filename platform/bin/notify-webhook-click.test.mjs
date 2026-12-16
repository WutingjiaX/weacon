import assert from 'node:assert/strict';
import test from 'node:test';
import { createLarkChannel, DefaultCache } from '@larksuiteoapi/node-sdk';
import { groupInitializationLoader } from './group-initialization-test-loader.mjs';

function fixture() {
  const schema = { version: 2, fields: [{ key: 'value', label: '测试值', type: 'input', required: true }],
    actions: [{ key: 'send', type: 'webhook', label: '发送', url: 'https://example.com/webhook', query: { value: '{{value.value}}' } }] };
  const results = [], rows = [], errors = [];
  const loader = groupInitializationLoader({
    'module/rds': { queryOneWeaconRow: async () => ({ interaction_id: 'interaction', target_group_id: 'group',
      owner_sso_id: 'owner@example.test', schema_encrypted: JSON.stringify(schema), chat_id: 'chat', task_id: 'task' }),
      executeWeacon: async (sql, args) => {
        if (sql.startsWith('INSERT')) { if (rows.length) return { affectedRows: 0 }; rows.push(args); }
        return { affectedRows: 1 };
      } },
    'module/user-bots/credentials': { encryptBotSecret: (value) => value, decryptBotSecret: (value) => value },
    'module/user-bot-gateway/notify-webhook-http': { safeWebhookUrl: async (url) => {
      if (errors.length) throw errors.shift();
      return { url, resolvedAddress: '8.8.8.8', resolvedFamily: 4 };
    } },
  });
  const { enqueueNotifyWebhook } = loader('module/user-bot-gateway/notify-webhook.ts');
  const { parseNotifyFormCardAction } = loader('module/bot/notify-form.ts');
  const { installNotifyWebhookClickIdentity } = loader('module/user-bot-gateway/notify-webhook-click.ts');
  function channel(realDispatcher = false) {
    let handlers;
    const channel = createLarkChannel({ appId: 'offline-webhook-test', appSecret: 'offline-webhook-test',
      cache: new DefaultCache(), includeRawEvent: true, safety: { chatQueue: { enabled: true } },
      logger: { trace() {}, debug() {}, info() {}, warn() {}, error() {} } });
    if (!realDispatcher) channel.dispatcher = { register(value) { handlers = value; } };
    installNotifyWebhookClickIdentity(channel);
    channel.registerDispatcherHandlers();
    channel.on('cardAction', async (event) => {
      try {
        results.push(await enqueueNotifyWebhook({ botId: 1, messageId: event.messageId, chatId: event.chatId,
          operatorOpenId: event.operator.openId, ownerOpenId: 'owner', actionIdentity: parseNotifyFormCardAction(event.action), rawEvent: event.raw }));
      } catch (error) { results.push(error.message); }
    });
    return { click: (raw) => {
      if (!realDispatcher) return handlers['card.action.trigger'](raw);
      const { header, ...body } = raw;
      return channel.dispatcher.invoke({ schema: '2.0', header: { event_type: 'card.action.trigger', ...header }, event: body }, { needCheck: false });
    }, close: () => channel.safety.dispose(), channel };
  }
  return { channel, results, rows, errors };
}

function event(form, extra = {}) {
  return { context: { open_message_id: 'message', open_chat_id: 'group' }, operator: { open_id: 'owner' },
    action: { tag: 'button', name: 'weacon_notify_form_webhook_index_0',
      value: { action: 'trigger_weacon_notify_webhook', interactionId: 'interaction', actionKey: 'send' }, form_value: form }, ...extra };
}

test('real SDK allows correcting a blank webhook form while deduplicating event redelivery', async () => {
  const f = fixture(), channel = f.channel();
  const blank = event({}, { header: { event_id: 'first' } });
  const filled = event({ value: '补填的值' }, { header: { event_id: 'second' } });
  const before = structuredClone(filled);
  try {
    await channel.click(blank);
    await channel.click(filled);
    await channel.click(blank);
    await channel.click(filled);
    assert.deepEqual(f.results, ['invalid', 'queued']);
    assert.equal(f.rows.length, 1);
    assert.deepEqual(filled, before, 'adapter must not mutate the raw callback');
  } finally { await channel.close(); }
});

test('native callbacks without value payloads can be corrected using the button slot name', async () => {
  const f = fixture(), channel = f.channel();
  try {
    for (const form of [{}, { value: '改正' }]) {
      const raw = event(form); delete raw.action.value;
      await channel.click(raw); await channel.click(raw);
    }
    assert.deepEqual(f.results, ['invalid', 'queued']);
  } finally { await channel.close(); }
});

test('the real EventDispatcher flattens event IDs without losing correction or replay handling', async () => {
  const f = fixture(), channel = f.channel(true);
  const first = event({}, { header: { event_id: 'first' } });
  const corrected = event({ value: '补填的值' }, { header: { event_id: 'corrected' } });
  try {
    await channel.click(first); await channel.click(corrected);
    await channel.click(first); await channel.click(corrected);
    assert.deepEqual(f.results, ['invalid', 'queued']);
    assert.equal(f.rows.length, 1);
  } finally { await channel.close(); }
});

test('callback tokens let the owner retry unchanged input after a DNS failure', async () => {
  const f = fixture(), channel = f.channel();
  f.errors.push(new Error('temporary DNS failure'));
  try {
    const first = event({ value: '相同内容' }, { token: 'first-click-token' });
    const retry = event({ value: '相同内容' }, { token: 'retry-click-token' });
    await channel.click(first); await channel.click(first);
    await channel.click(retry); await channel.click(retry);
    assert.deepEqual(f.results, ['temporary DNS failure', 'queued']);
    assert.equal(f.rows.length, 1);
  } finally { await channel.close(); }
});

test('SDK cache resets do not bypass the database action uniqueness constraint', async () => {
  const f = fixture(), first = f.channel(), restarted = f.channel();
  const raw = event({ value: '内容' }, { token: 'same-click' });
  try {
    await first.click(raw); await restarted.click(raw);
    assert.deepEqual(f.results, ['queued', 'duplicate']);
    assert.equal(f.rows.length, 1);
  } finally { await first.close(); await restarted.close(); }
});

test('other button actions keep the SDK existing deduplication policy', async () => {
  const f = fixture(), channel = f.channel(), seen = [];
  channel.channel.on('cardAction', (event) => seen.push(event));
  try {
    const first = event({}, { token: 'one' });
    first.action = { tag: 'button', value: { action: 'retry_group_worktree', revision: '1' } };
    await channel.click(first); await channel.click({ ...first, token: 'two' });
    assert.equal(seen.length, 1);
    assert.deepEqual(seen[0].action.value, first.action.value);
  } finally { await channel.close(); }
});
