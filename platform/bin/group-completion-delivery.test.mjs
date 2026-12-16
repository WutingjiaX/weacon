import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import ts from 'typescript';

const source = readFileSync(new URL('../module/bot/group-completion-delivery.ts', import.meta.url), 'utf8');
const compiled = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText;

const job = {
  action_id: 'terminal-action', source_message_id: 42, recipient_sso_id: 'author', task_id: 'task', chat_id: 'chat',
  provider: 'codex', answer_encrypted: 'encrypted-reply', content_fallback: false, attempts: 1, lease_token: 'lease',
};

class LarkApiError extends Error {
  constructor(code, httpStatus) {
    super(`Lark API error ${code}`);
    this.code = code;
    this.httpStatus = httpStatus;
  }
}

class UnresolvedLarkRecipientsError extends Error {}

function harness() {
  const calls = { recipients: [], messages: [], memberPages: [], sends: [], analytics: [], fallback: [], sources: [] };
  const data = {
    source: {
      feishu_chat_id: 'oc_group', feishu_message_id: 'om_original', feishu_chat_mode: 'topic', feishu_thread_id: 'omt_thread',
      feishu_create_time: '1760000000123', sender_open_id: 'ou_source_app', app_id: 'cli_source', app_secret_encrypted: 'encrypted-app',
    },
    senderOpenId: 'ou_source_app',
    threadId: 'omt_thread',
    memberPages: {
      first: { items: [{ member_id: 'ou_other' }], has_more: true, page_token: 'second' },
      second: { items: [{ member_id: 'ou_source_app' }], has_more: false },
    },
    viewer: 'collaborator',
    user: { sso_id: 'author', email: 'source@example.test' },
    recipientError: null,
    sendResults: [],
    onFallback: null,
  };
  class Client {
    constructor(config) {
      calls.client = config;
      this.im = { v1: {
        message: { get: async ({ path }) => {
          calls.messages.push(path);
          return { code: 0, data: { items: [{ message_id: 'om_original', chat_id: 'oc_group', thread_id: data.threadId,
            sender: { id: data.senderOpenId, id_type: 'open_id', sender_type: 'user' } }] } };
        } },
        chatMembers: { get: async ({ params }) => {
          calls.memberPages.push(params);
          return { code: 0, data: data.memberPages[params.page_token ?? 'first'] };
        } },
      } };
    }
  }
  const modules = {
    'server-only': {},
    'node:crypto': crypto,
    '@larksuiteoapi/node-sdk': { Client, LoggerLevel: { fatal: 0 }, Domain: { Feishu: 0, Lark: 1 } },
    '../analytics/bot-links': {
      createTrackedBotLink: (link) => ({ ...link, url: 'https://weacon.example/tracked' }),
      recordBotPushSent: async (value) => calls.analytics.push(value),
    },
    '../auth/users': { getUserBySsoId: async () => data.user },
    '../lark/client': { LarkApiError },
    '../lark/config': { getLarkConfig: () => ({ apiBase: 'https://open.feishu.cn/open-apis' }) },
    '../lark/group-completion-card': { buildGroupCompletionCard: (input) => input },
    '../lark/group-message-link': { buildGroupMessageLink: ({ message, ...rest }) => ({ ...rest, kind: message ? 'message' : 'group' }) },
    '../lark/messages': { sendCardMessage: async (...args) => {
      calls.sends.push(args);
      const result = data.sendResults.shift();
      if (result instanceof Error) throw result;
      return 'om_platform_sent';
    } },
    '../lark/users': {
      UnresolvedLarkRecipientsError,
      resolveOpenIdsByEmails: async (emails) => {
        calls.recipients.push(emails);
        if (data.recipientError) throw data.recipientError;
        return ['ou_platform_app'];
      },
    },
    '../rds': { queryOneWeaconRow: async (query, params) => {
      calls.sources.push({ query, params });
      return data.source;
    } },
    '../tasks/registry': {
      getChatForViewer: async () => ({ task_id: 'task', provider: 'codex', viewer_access: data.viewer }),
      getTaskForViewer: async () => ({ task_id: 'task' }),
    },
    '../user-bots/credentials': { decryptBotSecret: (value) => value === 'encrypted-app' ? 'app-secret' : '本轮最终回复' },
    './group-completion-outbox': { markGroupCompletionFallback: async (input) => {
      calls.fallback.push(input);
      data.onFallback?.();
      return true;
    } },
  };
  const exports = {};
  new Function('exports', 'require', compiled)(exports, (name) => {
    assert.ok(Object.hasOwn(modules, name), `Unexpected import ${name}`);
    return modules[name];
  });
  return { deliver: (input = job, signal) => exports.deliverGroupCompletion(input, signal), data, calls };
}

test('completion loads the precise source and uses only the platform app recipient to send', async () => {
  const { deliver, calls } = harness();
  assert.deepEqual(await deliver(), { status: 'sent', messageId: 'om_platform_sent' });
  assert.deepEqual(calls.sources[0].params, [42, 'terminal-action', 'author', 'task', 'chat', 'codex']);
  assert.match(calls.sources[0].query, /trigger_source = 'mention'\s+AND message.mentioned_bot = 1/);
  assert.equal(calls.client.appId, 'cli_source');
  assert.deepEqual(calls.messages, [{ message_id: 'om_original' }]);
  assert.deepEqual(calls.memberPages.map((page) => [page.member_id_type, page.page_token]), [['open_id', undefined], ['open_id', 'second']]);
  assert.deepEqual(calls.recipients, [['source@example.test']]);
  const [openId, card, uuid] = calls.sends[0];
  assert.equal(openId, 'ou_platform_app');
  assert.equal(card.sourceLink.kind, 'message');
  assert.equal(card.sourceLink.expectedThreadId, 'omt_thread');
  assert.equal(card.sourceCreatedAt, new Date(1760000000123).toISOString());
  assert.equal(card.reply, '本轮最终回复');
  assert.match(uuid, /^[a-f0-9]{40}$/);
  assert.equal(calls.analytics[0].link.idempotencyKey, uuid);
  assert.equal(calls.analytics[0].replyEnabled, false);
});

test('a recipient who can only open a known link receives no Weacon button or Weacon analytics', async () => {
  const { deliver, data, calls } = harness();
  data.viewer = 'observer';
  await deliver();
  assert.equal(calls.sends[0][1].weaconUrl, undefined);
  assert.equal(calls.sends[0][1].reply, '本轮最终回复');
  assert.equal(calls.analytics.length, 0);
});

test('source author, thread or current membership mismatch keeps the reply out of the DM', async () => {
  for (const alter of [
    (data) => { data.senderOpenId = 'ou_different'; },
    (data) => { data.threadId = 'omt_different'; },
    (data) => { data.memberPages.second.items = []; },
    (data) => { data.memberPages.second.trigger_security_conf_limit = true; },
  ]) {
    const { deliver, data, calls } = harness();
    alter(data);
    await deliver();
    assert.equal(calls.sends[0][1].reply, null);
  }
});

test('a missing source, disabled source app or removed recipient skips before any Feishu call', async () => {
  for (const [reason, alter] of [
    ['invalid_source', (data) => { data.source = null; }],
    ['source_bot_unavailable', (data) => { data.source.app_id = null; }],
    ['recipient_unavailable', (data) => { data.user = null; }],
  ]) {
    const { deliver, data, calls } = harness();
    alter(data);
    assert.deepEqual(await deliver(), { status: 'skipped', reason });
    assert.equal(calls.recipients.length + calls.messages.length + calls.sends.length, 0);
  }
});

test('an exact recipient missing from the platform app visibility scope never receives a substituted message', async () => {
  const { deliver, data, calls } = harness();
  data.recipientError = new UnresolvedLarkRecipientsError();
  assert.deepEqual(await deliver(), { status: 'skipped', reason: 'recipient_unavailable' });
  assert.deepEqual(calls.recipients, [['source@example.test']]);
  assert.equal(calls.messages.length + calls.sends.length, 0);
});

test('definite content rejection persists fallback before send, then replays its UUID and same tracking key', async () => {
  const { deliver, data, calls } = harness();
  data.sendResults.push(new LarkApiError(230028, 200), new Error('fallback response lost'));
  data.onFallback = () => assert.equal(calls.sends.length, 1);
  await assert.rejects(deliver(), /fallback response lost/);
  const [normal, fallback] = calls.sends;
  assert.notEqual(normal[2], fallback[2]);
  assert.equal(fallback[1].reply, undefined);
  assert.equal(fallback[1].sourceLink.kind, 'message');
  await deliver({ ...job, content_fallback: true, answer_encrypted: null });
  assert.equal(calls.sends[2][2], fallback[2]);
  assert.equal(calls.analytics[0].link.idempotencyKey, normal[2]);
  assert.equal(calls.fallback.length, 1);
});

test('a limit is retryable and an unreachable recipient is permanently skipped', async () => {
  const { deliver, data, calls } = harness();
  data.sendResults.push(new LarkApiError(230028, 429), new LarkApiError(230053, 200));
  await assert.rejects(deliver(), { httpStatus: 429 });
  assert.deepEqual(await deliver(), { status: 'skipped', reason: 'delivery_rejected' });
  assert.equal(calls.fallback.length, 0);
  assert.equal(calls.analytics.length, 0);
});

test('an expired worker does not send a fallback after the delivery variant has been persisted', async () => {
  const { deliver, data, calls } = harness();
  const controller = new AbortController();
  data.sendResults.push(new LarkApiError(230028, 200));
  data.onFallback = () => controller.abort();
  await assert.rejects(deliver(job, controller.signal), { name: 'AbortError' });
  assert.equal(calls.fallback.length, 1);
  assert.equal(calls.sends.length, 1);
});
