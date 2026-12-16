import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import ts from 'typescript';
import { isTopicAutoReplyCandidate } from '../module/user-bots/topic-auto-reply.ts';
import { resolveTopicRoot } from '../module/user-bot-gateway/group-info.ts';

function loadInbox(rds) {
  const modules = { 'server-only': {}, 'node:crypto': { randomUUID }, '../rds': rds,
    '../user-bots/credentials': { encryptBotSecret: (s) => `encrypted:${s}`, decryptBotSecret: (s) => s.slice(10) } };
  const exports = {};
  const code = ts.transpileModule(readFileSync(new URL('../module/user-bot-gateway/topic-inbox.ts', import.meta.url), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  new Function('exports', 'require', code)(exports, (name) => {
    assert.ok(Object.hasOwn(modules, name), `unexpected import ${name}`);
    return modules[name];
  });
  return exports;
}
const message = { messageId: 'om_root', chatId: 'oc_group', chatType: 'group', mentionedBot: false,
  mentionAll: false, threadId: 'omt_a', content: '新话题', raw: { sender: { sender_type: 'user' } } };
const config = { topicAutoReplyEnabled: true, topicAutoReplyScope: 'selected', topicAutoReplyChatIds: ['oc_group'] };

test('topic queue survives lookup failure and worker reload, with duplicate delivery and fenced completion', async () => {
  let row;
  const execute = async (sql, values = []) => {
    assert.equal((sql.match(/\?/g) ?? []).length, values.length);
    if (sql.startsWith('INSERT')) {
      row ??= { id: 1, bot_id: values[0], payload_encrypted: values[2], status: 'pending' };
    } else if (sql.includes("SET status = 'processing'")) {
      row.status = 'processing'; row.claim_token = values[0];
    } else if (sql.includes("SET status = 'done'")) {
      if (row.claim_token === values[1]) { row.status = 'done'; row.payload_encrypted = null; }
    } else if (sql.includes("SET status = 'pending'")) {
      if (row.claim_token === values[2]) row.status = 'pending';
    }
    return { affectedRows: 1 };
  };
  const rds = { executeWeacon: execute, withWeaconTransaction: (fn) => fn({
    execute,
    query: async (sql, values) => {
      assert.match(sql, /connection.lease_expires_at > CURRENT_TIMESTAMP/);
      assert.match(sql, /FOR UPDATE SKIP LOCKED/);
      return values[0] === 'holder' && row?.status !== 'done' ? [{ ...row }] : [];
    },
  }) };
  let inbox = loadInbox(rds);
  await inbox.enqueueTopicMessage(7, message);
  assert.ok(row.payload_encrypted.startsWith('encrypted:'));
  await inbox.processTopicInbox([7], 'holder', async () => { throw new Error('metadata timeout'); });
  assert.equal(row.status, 'pending');
  assert.ok(row.payload_encrypted);
  // A fresh module/worker after process restart consumes the same persistent row.
  inbox = loadInbox(rds);
  await inbox.enqueueTopicMessage(7, message);
  let accepted = 0;
  await inbox.processTopicInbox([7], 'other-holder', async () => { accepted++; });
  assert.equal(accepted, 0);
  await inbox.processTopicInbox([7], 'holder', async (botId, restored) => {
    assert.equal(botId, 7); assert.deepEqual(restored, message); accepted++;
  });
  assert.equal(row.status, 'done');
  assert.equal(row.payload_encrypted, null);
  await inbox.enqueueTopicMessage(7, message);
  await inbox.processTopicInbox([7], 'holder', async () => { accepted++; });
  assert.equal(accepted, 1);
  // An expired processing lease may be reclaimed; the previous token cannot settle it.
  row.status = 'processing'; row.payload_encrypted = `encrypted:${JSON.stringify(message)}`;
  await inbox.processTopicInbox([7], 'holder', async () => { row.claim_token = 'new-worker-token'; });
  assert.equal(row.status, 'processing');
});

test('metadata API errors and temporarily missing message detail remain retryable', async () => {
  for (const response of [{ code: 999 }, { code: 0, data: { items: [] } }]) {
    await assert.rejects(resolveTopicRoot({ im: { v1: { message: { get: async () => response } } } },
      { messageId: 'om_root', chatId: 'oc_group' }));
  }
});

test('@all passes SDK policy only for business-layer topic evaluation', () => {
  const sdk = readFileSync(new URL('../node_modules/@larksuiteoapi/node-sdk/lib/index.js', import.meta.url), 'utf8');
  const start = sdk.indexOf('class PolicyGate {');
  const PolicyGate = new Function(`${sdk.slice(start, sdk.indexOf('\nclass ', start + 1))};return PolicyGate;`)();
  const all = { ...message, mentionAll: true };
  assert.equal(new PolicyGate({ requireMention: false, respondToMentionAll: true }, {}).evaluate(all).allowed, true);
  assert.equal(isTopicAutoReplyCandidate(config, all, 'user'), true);
  assert.equal(isTopicAutoReplyCandidate(config, { ...all, mentionedBot: true }, 'user'), true);
  assert.equal(isTopicAutoReplyCandidate(config, { ...all, replyToMessageId: 'om_parent' }, 'user'), false);
  assert.equal(isTopicAutoReplyCandidate(config, all, 'app'), false);
  assert.equal(isTopicAutoReplyCandidate({ ...config, topicAutoReplyEnabled: false }, all, 'user'), false);
  const runtime = readFileSync(new URL('../module/user-bot-gateway/runtime.ts', import.meta.url), 'utf8');
  assert.match(runtime, /if \(message.mentionAll && !topicCreated\) return/);
});

test('only private replies to group workflow cards are silently suppressed', async () => {
  let lookups = 0;
  const inbox = loadInbox({ queryOneWeaconRow: async (sql, values) => {
    lookups++;
    assert.match(sql, /delivered_chat_id = \? AND outbox.feishu_chat_id <> \?/);
    return values[0] === 7 && values[1] === 'oc_dm' && ['om_processing', 'om_terminal', 'om_setup'].includes(values[3]) ? { id: 1 } : null;
  } });
  for (const parent of ['om_processing', 'om_terminal', 'om_setup']) {
    assert.equal(await inbox.isPrivateGroupCardReply(7, { ...message, chatType: 'p2p', chatId: 'oc_dm', replyToMessageId: parent }), true);
  }
  assert.equal(await inbox.isPrivateGroupCardReply(8, { ...message, chatType: 'p2p', chatId: 'oc_dm', replyToMessageId: 'om_terminal' }), false);
  assert.equal(await inbox.isPrivateGroupCardReply(7, { ...message, chatType: 'p2p', chatId: 'oc_dm', replyToMessageId: 'om_private' }), false);
  const before = lookups;
  assert.equal(await inbox.isPrivateGroupCardReply(7, { ...message, chatType: 'p2p' }), false);
  assert.equal(await inbox.isPrivateGroupCardReply(7, { ...message, replyToMessageId: 'om_terminal' }), false);
  assert.equal(lookups, before);
  const runtime = readFileSync(new URL('../module/user-bot-gateway/runtime.ts', import.meta.url), 'utf8');
  assert.ok(runtime.indexOf('if (await isPrivateGroupCardReply') < runtime.indexOf("addReaction(message.messageId, 'Typing')"));
});
