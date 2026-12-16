import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createHmac } from 'node:crypto';
import * as net from 'node:net';
import test from 'node:test';
import { parseNotifyFormSchema, buildNotifyFormCard } from '../module/bot/notify-form.ts';
import { groupInitializationLoader } from './group-initialization-test-loader.mjs';
import { load } from './digital-employee-fixture.mjs';

const fields = [{ key: 'value', label: '测试值', type: 'input' },
  { key: 'env', label: '环境', type: 'select', options: [{ value: 'test', label: '测试环境' }] }];
function schema(extra = {}) {
  return { version: 2, fields, actions: [{ key: 'send', type: 'webhook', label: '发送',
    url: 'https://example.com/webhook?keep=1', query: { source: 'weacon', value: '{{value.value}}' }, ...extra }] };
}

function fixture(input = schema()) {
  const state = { rows: [], posts: [], cards: [], validations: [], statuses: [], transitions: [], cardFailures: 0,
    interaction: { interaction_id: 'interaction', target_group_id: 'group', owner_sso_id: 'owner@example.test',
      operator_open_id: 'owner', schema_encrypted: JSON.stringify(input), chat_id: 'chat', task_id: 'task' } };
  function execute(sql, args = []) {
    assert.equal((sql.match(/\?/g) ?? []).length, args.length, sql);
    if (sql.startsWith('INSERT IGNORE')) {
      if (state.rows.some((row) => row.interaction_id === args[1] && row.action_key === args[2])) return { affectedRows: 0 };
      state.rows.push({ invocation_id: args[0], interaction_id: args[1], action_key: args[2],
        owner_sso_id: args[3], target_id: args[4], payload_encrypted: args[5], status: args[6], attempt_count: 0,
        bot_id: 1, message_id: 'message' });
      state.transitions.push(args[6]);
    } else if (sql.includes('SET operator_open_id')) {
      state.interaction.operator_open_id = args[0];
    } else if (!sql.includes('SET status = CASE')) {
      const row = state.rows.find((item) => item.invocation_id === args.at(-1));
      assert.ok(row, sql);
      row.status = /SET status = '([^']+)'/.exec(sql)?.[1] ?? args[0];
      state.transitions.push(row.status);
      if (sql.includes('attempt_count = attempt_count + 1')) row.attempt_count++;
    }
    return { affectedRows: 1 };
  }
  const api = groupInitializationLoader({
    'module/rds': { queryOneWeaconRow: async () => state.interaction, executeWeacon: async (...args) => execute(...args),
      withWeaconTransaction: async (fn) => fn({ execute: async (...args) => execute(...args),
        query: async (sql) => state.rows.filter((row) => sql.includes(`'${row.status}'`)).map((row) => ({ ...row })) }) },
    'module/user-bots/credentials': { encryptBotSecret: (raw) => `encrypted:${raw}`, decryptBotSecret: (raw) => raw.replace(/^encrypted:/, '') },
    'module/user-bot-gateway/notify-webhook-http': {
      safeWebhookUrl: async (url, direct) => { state.validations.push({ url, direct }); return { url, resolvedAddress: '8.8.8.8', resolvedFamily: 4 }; },
      postWebhook: async (target, body, headers) => { state.posts.push({ target, body, headers }); return state.statuses.shift() ?? 200; },
    },
  })('module/user-bot-gateway/notify-webhook.ts');
  const enqueue = (extra = {}) => api.enqueueNotifyWebhook({ botId: 1, messageId: 'message', chatId: 'group',
    operatorOpenId: 'owner', ownerOpenId: 'owner', actionIdentity: { action: 'trigger_weacon_notify_webhook', actionKey: 'send' },
    rawEvent: { action: { form_value: { value: '你好 & a=b? #中文', env: 'test' },
      value: { url: 'https://attacker.example/ignored' } } }, ...extra });
  const work = () => api.processNotifyWebhooks([1], async (card) => {
    state.cards.push(card);
    if (state.cardFailures > 0) { state.cardFailures--; throw new Error('temporary Feishu failure'); }
  });
  return { state, api, enqueue, work };
}

test('Platform accepts direct URLs and keeps the URL out of native button callback data', () => {
  const parsed = parseNotifyFormSchema(schema());
  assert.equal(parsed.actions[0].targetId, undefined);
  const card = buildNotifyFormCard({ title: '测试', message: '填写', level: 'info', devboxName: 'DevBox', interactionId: 'interaction', schema: parsed });
  const button = card.body.elements.at(-1).elements.at(-1);
  assert.equal(button.value.action, 'trigger_weacon_notify_webhook');
  assert.equal(button.value.actionKey, 'send');
  assert.equal(button.form_action_type, 'submit');
  assert.doesNotMatch(JSON.stringify(card), /example\.com|query|targetId/);
});

test('dynamic query encoding, labels and multi-select values cannot alter the URL host or inject parameters', () => {
  const { api } = fixture();
  const parsed = parseNotifyFormSchema(schema({ query: { source: 'weacon', value: '{{value.value}}', env: '{{env.label}}' } }));
  const url = new URL(api.resolveNotifyWebhookUrl(parsed.actions[0], parsed, { value: '你好 &evil=1#x', env: 'test' }));
  assert.equal(url.origin, 'https://example.com');
  assert.equal(url.searchParams.get('value'), '你好 &evil=1#x');
  assert.equal(url.searchParams.get('evil'), null);
  assert.equal(url.searchParams.get('env'), '测试环境');
  assert.equal(url.searchParams.get('keep'), '1');
  assert.throws(() => api.resolveNotifyWebhookUrl(parsed.actions[0], parsed, {}), /missing/);
  const multi = parseNotifyFormSchema({ ...schema({ query: { value: '{{choices.label}}' } }),
    fields: [{ key: 'choices', label: '选项', type: 'multi_select', options: [{ value: 'a', label: '甲' }, { value: 'b', label: '乙' }] }] });
  assert.equal(new URL(api.resolveNotifyWebhookUrl(multi.actions[0], multi, { choices: ['a', 'b'] })).searchParams.get('value'), '甲, 乙');
});

test('direct webhook stores an encrypted request snapshot and de-duplicates repeated clicks', async () => {
  const { state, enqueue, work } = fixture();
  assert.equal(await enqueue(), 'queued');
  assert.equal(await enqueue(), 'duplicate');
  assert.equal(state.rows.length, 1);
  assert.equal(state.rows[0].target_id, '@direct-url');
  assert.match(state.rows[0].payload_encrypted, /^encrypted:/);
  await work();
  assert.equal(state.rows[0].status, 'url_succeeded');
  const posted = state.posts[0];
  assert.equal(new URL(posted.target.url).searchParams.get('value'), '你好 & a=b? #中文');
  assert.equal(JSON.parse(posted.body).form.value, '你好 & a=b? #中文');
  assert.equal(posted.headers['x-weacon-event-id'], state.rows[0].invocation_id);
  assert.equal(posted.headers['x-weacon-signature'], undefined);
});

test('non-owner clicks and missing template fields cannot create outbound requests', async () => {
  const { state, enqueue } = fixture();
  assert.equal(await enqueue({ operatorOpenId: 'other' }), 'invalid');
  assert.equal(await enqueue({ ownerOpenId: undefined }), 'invalid');
  assert.equal(await enqueue({ rawEvent: { action: { form_value: {} } } }), 'invalid');
  assert.equal(state.rows.length, 0);
  assert.equal(state.validations.length, 0);
});

test('includeForm=false can render query fields without including answers in the JSON body', async () => {
  const { state, enqueue, work } = fixture(schema({ includeForm: false }));
  assert.equal(await enqueue(), 'queued');
  await work();
  assert.deepEqual(JSON.parse(state.posts[0].body).form, {});
  assert.equal(new URL(state.posts[0].target.url).searchParams.get('value'), '你好 & a=b? #中文');
});

test('transient retries retain the original URL, body and id even if the source schema changes', async () => {
  const { state, enqueue, work } = fixture();
  await enqueue();
  state.statuses.push(503, 200);
  await work();
  assert.equal(state.rows[0].status, 'url_queued');
  state.interaction.schema_encrypted = JSON.stringify(schema({ url: 'https://changed.example/' }));
  await work();
  assert.equal(state.rows[0].status, 'url_succeeded');
  assert.equal(state.posts.length, 2);
  assert.deepEqual(state.posts[0].target, state.posts[1].target);
  assert.equal(state.posts[0].body, state.posts[1].body);
  assert.equal(state.posts[0].headers['x-weacon-event-id'], state.posts[1].headers['x-weacon-event-id']);
});

test('card update retry never repeats a delivered webhook; permanent failures update the card once', async () => {
  const success = fixture();
  await success.enqueue();
  success.state.cardFailures = 1;
  await success.work();
  assert.equal(success.state.rows[0].status, 'url_delivered');
  await success.work();
  assert.equal(success.state.rows[0].status, 'url_succeeded');
  assert.equal(success.state.posts.length, 1);
  const failure = fixture();
  await failure.enqueue();
  failure.state.statuses.push(403);
  await failure.work();
  assert.equal(failure.state.rows[0].status, 'url_failed');
  await failure.work();
  assert.equal(failure.state.rows[0].status, 'url_failed_done');
  assert.equal(failure.state.posts.length, 1);
  assert.match(failure.state.cards[0].message, /发送失败/);
});

test('legacy targets retain their old encrypted payload format and HMAC signature', async (t) => {
  const previous = process.env.WEACON_NOTIFY_WEBHOOK_TARGETS;
  t.after(() => { if (previous === undefined) delete process.env.WEACON_NOTIFY_WEBHOOK_TARGETS; else process.env.WEACON_NOTIFY_WEBHOOK_TARGETS = previous; });
  process.env.WEACON_NOTIFY_WEBHOOK_TARGETS = JSON.stringify({ legacy: { ownerSsoId: 'owner@example.test', url: 'https://legacy.example/', secret: 'test-secret-at-least-16' } });
  const { state, enqueue, work } = fixture(schema({ url: undefined, query: undefined, targetId: 'legacy' }));
  await enqueue();
  assert.equal(state.rows[0].target_id, 'legacy');
  assert.equal(state.rows[0].status, 'queued');
  await work();
  const post = state.posts[0];
  assert.equal(JSON.parse(post.body).event, 'weacon.card.action');
  const expected = createHmac('sha256', 'test-secret-at-least-16').update(`${post.headers['x-weacon-timestamp']}.${post.body}`).digest('hex');
  assert.equal(post.headers['x-weacon-signature'], `v1=${expected}`);
  assert.equal(state.rows[0].status, 'succeeded');
});

test('every direct request state remains invisible to the old worker through rollback and resume', async () => {
  // Frozen predicates from the legacy consumer: both its SELECT and stale recovery must skip new rows.
  const legacyStates = new Set(['queued', 'delivered', 'failed', 'delivering', 'updating_card']);
  const success = fixture();
  await success.enqueue();
  const frozen = structuredClone(success.state.rows[0]);
  assert.equal(frozen.status, 'url_queued');
  // A rolled-back worker cannot claim or recover this row; restoring the new worker resumes it.
  assert.equal(legacyStates.has(frozen.status), false);
  assert.deepEqual(success.state.rows[0], frozen);
  success.state.statuses.push(503, 200);
  await success.work();
  success.state.cardFailures = 1;
  await success.work();
  assert.equal(success.state.rows[0].status, 'url_delivered');
  await success.work();
  assert.equal(success.state.rows[0].status, 'url_succeeded');
  assert.equal(success.state.posts.length, 2, 'card-only retry must not repeat the POST');
  const failure = fixture();
  await failure.enqueue();
  failure.state.statuses.push(403);
  await failure.work(); await failure.work();
  assert.equal(failure.state.rows[0].status, 'url_failed_done');
  for (const status of [...success.state.transitions, ...failure.state.transitions]) {
    assert.ok(status.startsWith('url_'), status);
    assert.equal(legacyStates.has(status), false, status);
  }
  assert.ok(success.state.transitions.includes('url_delivering'));
  assert.ok(success.state.transitions.includes('url_updating_card'));
});

function network(addresses, request) {
  return load('module/user-bot-gateway/notify-webhook-http.ts', {
    'node:net': net,
    'node:dns/promises': { lookup: async () => addresses },
    'node:https': { request },
  });
}

test('DNS policy rejects private and mapped addresses, with a narrow configured Platform-origin exception', async (t) => {
  const previous = process.env.WEACON_PUBLIC_URL;
  process.env.WEACON_PUBLIC_URL = 'https://weacon.example.test/weacon';
  t.after(() => { if (previous === undefined) delete process.env.WEACON_PUBLIC_URL; else process.env.WEACON_PUBLIC_URL = previous; });
  const api = network([{ address: '10.0.0.103', family: 4 }]);
  await assert.rejects(api.safeWebhookUrl('https://example.com/', true), /unsafe address/);
  await assert.rejects(api.safeWebhookUrl('https://weacon.example.test/', false), /unsafe address/);
  assert.equal((await api.safeWebhookUrl('https://weacon.example.test/devbox/webhook', true)).resolvedAddress, '10.0.0.103');
  await assert.rejects(api.safeWebhookUrl('https://weacon.example.test:444/', true), /unsafe address/);
  for (const address of ['127.0.0.1', '169.254.169.254', '100.64.0.1', '::1', '::ffff:7f00:1', '::ffff:a9fe:a9fe', 'fe80::1', '224.0.0.1']) {
    assert.equal(api.webhookAddressAllowed(address, true), false, address);
  }
  assert.equal(api.webhookAddressAllowed('8.8.8.8', false), true);
  assert.equal(api.webhookAddressAllowed('2606:4700:4700::1111', false), true);
  assert.equal(api.webhookAddressAllowed('fd00::1', false), false);
  assert.equal(api.webhookAddressAllowed('fd00::1', true), true);
  await assert.rejects(network([{ address: '8.8.8.8', family: 4 }, { address: '127.0.0.1', family: 4 }]).safeWebhookUrl('https://example.com'), /unsafe address/);
});

test('HTTP transport pins DNS, keeps POST, does not follow redirects and limits response size', async () => {
  for (const oversized of [false, true]) {
    let calls = 0;
    const api = network([], (url, options, callback) => {
      calls++;
      assert.equal(url, 'https://example.com/webhook');
      assert.equal(options.method, 'POST');
      assert.equal(options.family, 4);
      options.lookup('example.com', {}, (error, address, family) => {
        assert.equal(error, null); assert.equal(address, '8.8.8.8'); assert.equal(family, 4);
      });
      const request = new EventEmitter();
      request.destroy = (error) => { request.emit('error', error); request.emit('close'); };
      request.end = () => queueMicrotask(() => {
        const response = new EventEmitter(); response.statusCode = 302;
        callback(response);
        response.emit('data', Buffer.alloc(oversized ? 65537 : 10));
        response.emit('end'); request.emit('close');
      });
      return request;
    });
    const result = api.postWebhook({ url: 'https://example.com/webhook', resolvedAddress: '8.8.8.8', resolvedFamily: 4 }, '{}', {});
    if (oversized) await assert.rejects(result, /64 KiB/);
    else assert.equal(await result, 302);
    assert.equal(calls, 1);
  }
});
