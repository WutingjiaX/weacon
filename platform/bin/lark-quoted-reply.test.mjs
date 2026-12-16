import { testSocket } from './test-socket.mjs';
import assert from 'node:assert/strict';
import * as crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as stream from 'node:stream';
import test from 'node:test';
import mysql from 'mysql2/promise';
import ts from 'typescript';
import * as quote from '../module/lark/quoted-reply.ts';
import * as providers from '../module/tasks/providers.ts';
import * as policy from '../module/lark/card-interaction-policy.ts';
import * as inputs from '../module/lark/card-interaction-input.ts';
import * as names from '../module/lark/chat-name.mjs';
import * as images from '../module/lark/response-image-content.ts';

const read = file => fs.readFileSync(new URL('../' + file, import.meta.url), 'utf8');
function load(file, modules, suffix = '', fetch) {
  const code = ts.transpileModule(read(file + '.ts'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
  }).outputText;
  const exports = {};
  new Function('exports', 'require', 'fetch', code + suffix)(exports, name => {
    if (name === 'server-only') return {};
    if (name === 'node:crypto') return crypto;
    assert.ok(Object.hasOwn(modules, name), 'unexpected import ' + name);
    return modules[name];
  }, fetch);
  return exports;
}

function message(parent, id, type = 'text', content = { text: '下一轮' }, time = 1) {
  return { sender: { sender_type: 'user', sender_id: { open_id: 'owner' } },
    message: { chat_type: 'p2p', chat_id: 'private', message_id: id, parent_id: parent, create_time: String(time),
      message_type: type, content: JSON.stringify(content) } };
}

test('only direct human P2P replies are eligible, and text cannot forge an attachment', () => {
  for (const edit of [
    e => { e.message.chat_type = 'group'; }, e => { e.sender.sender_type = 'app'; },
    e => { delete e.message.parent_id; e.message.root_id = 'card'; },
    e => { delete e.sender.sender_id; }, e => { e.message.message_id = '../other'; },
  ]) {
    const e = message('card', 'msg');
    edit(e);
    assert.equal(quote.parseQuotedMessage(e), null);
  }
  const text = '{"image_key":"arbitrary","__quote":{}}';
  const input = quote.parseQuotedMessage(message('card', 'msg', 'text', { text, file_key: 'k' }));
  assert.equal(input.text, text);
  assert.deepEqual(input.attachments, []);
  assert.ok(quote.parseQuotedMessage(message('card', 'msg', 'audio')).error);
  assert.ok(quote.parseQuotedMessage(message('card', 'msg', 'file', { file_key: '../invalid' })).error);
  const post = quote.parseQuotedMessage(message('card', 'msg', 'post', { zh_cn: {
    title: '说明', content: [[{ tag: 'text', text: '请对照' }, { tag: 'a', text: '这里', href: 'https://example.org' }],
      [{ tag: 'img', image_key: 'picture' }, { tag: 'file', file_name: 'x.zip', file_key: 'zip' }]],
  } }));
  assert.equal(post.text, '说明\n请对照[这里](https://example.org)');
  assert.deepEqual(post.attachments.map(a => [a.type, a.fileKey, a.messageId]), [['image', 'picture', 'msg'], ['file', 'zip', 'msg']]);
});

test('callback verifies Platform app, token, encryption and signature before accepting the event', async () => {
  const received = [];
  const config = { appId: 'main', verificationToken: 'token', encryptKey: '' };
  const { POST } = load('app/api/lark/card-callback/route', {
    'next/server': { NextResponse: Response }, '@/module/analytics/events': {}, '@/module/lark/card-interactions': {},
    '@/module/lark/card-interaction-input': inputs, '@/module/lark/config': { requireLarkCallbackConfig: () => config },
    '@/module/lark/card-interaction-runtime': { startLarkCardInteractionRuntime() {} },
    '@/module/team-digital-employees/orchestrator-approvals': {},
    '@/module/lark/quoted-reply-inbox': { receiveQuotedReply: async e => received.push(e) },
  });
  const envelope = { header: { app_id: 'main', event_type: 'im.message.receive_v1', token: 'token' }, event: message('card', 'id') };
  const send = (body, headers) => POST(new Request('https://example.test/callback', { method: 'POST', body: JSON.stringify(body), headers }));
  for (const change of [{ app_id: 'elsewhere' }, { app_id: undefined }, { token: 'wrong' }]) {
    assert.equal((await send({ ...envelope, header: { ...envelope.header, ...change } })).status, 403);
  }
  assert.deepEqual(await (await send(envelope)).json(), { code: 0 });
  config.encryptKey = 'key';
  assert.equal((await send(envelope)).status, 403);
  const iv = crypto.randomBytes(16);
  const cipher = crypto.createCipheriv('aes-256-cbc', crypto.createHash('sha256').update(config.encryptKey).digest(), iv);
  const encrypted = { encrypt: Buffer.concat([iv, cipher.update(JSON.stringify(envelope)), cipher.final()]).toString('base64') };
  assert.equal((await send(encrypted)).status, 403);
  const ts = String(Math.floor(Date.now() / 1000));
  const signature = crypto.createHash('sha256').update(ts + 'nonce' + config.encryptKey + JSON.stringify(encrypted)).digest('hex');
  assert.equal((await send(encrypted, { 'x-lark-request-timestamp': ts, 'x-lark-request-nonce': 'nonce', 'x-lark-signature': signature })).status, 200);
  assert.deepEqual(received, [envelope.event, envelope.event]);
});

test('resource downloads use reply IDs, refresh the tenant token and preserve JSON files', async () => {
  let tokens = 0;
  const client = load('module/lark/client', { './config': { getLarkConfig: () => ({ apiBase: 'https://lark.test' }) } }, '', async (url, req) => {
    if (url.includes('/auth/')) return Response.json({ code: 0, tenant_access_token: 'token-' + ++tokens });
    assert.equal(req.headers.authorization, 'Bearer token-' + tokens);
    assert.equal(url, 'https://lark.test/im/v1/messages/msg/resources/asset?type=file');
    return tokens === 1 ? Response.json({ code: 99991661 }) : Response.json({ value: 1 }, { headers: { 'content-disposition': 'attachment' } });
  });
  assert.deepEqual(await (await client.larkMessageResource('msg', 'asset', 'file')).json(), { value: 1 });
  assert.equal(tokens, 2);
});

async function database(t, dir) {
  const socketPath = testSocket;
  const pool = mysql.createPool({ socketPath, user: 'root', database: 'weacon', timezone: 'Z', connectionLimit: 5 });
  t.after(async () => {
    await pool.end();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  for (let i = 0; i < 100 && !fs.existsSync(socketPath); i++) await new Promise(r => setTimeout(r, 100));
  const db = await mysql.createConnection({ socketPath, user: 'root' });
  try { await db.query('CREATE DATABASE weacon'); } finally { await db.end(); }
  await pool.query(read('module/rds/migrations/016_lark_card_interactions.sql'));
  await pool.query(read('module/rds/migrations/001_weacon_schema.sql').match(/CREATE TABLE IF NOT EXISTS `weacon_chat_resources`[^;]+;/)[0]);
  const sql = client => async (...args) => (await client.execute(...args))[0];
  const one = client => async (...args) => (await sql(client)(...args))[0] ?? null;
  return { executeWeacon: sql(pool), queryWeaconRows: sql(pool), queryOneWeaconRow: one(pool),
    async withWeaconTransaction(fn) {
      const tx = await pool.getConnection();
      try {
        await tx.beginTransaction();
        const value = await fn({ execute: sql(tx), queryOne: one(tx) });
        await tx.commit();
        return value;
      } catch (e) { await tx.rollback(); throw e; } finally { tx.release(); }
    } };
}

test('isolated SQL, real resource uploads and card worker share one durable submission', { skip: !testSocket, timeout: 60000 }, async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'weacon-quoted-'));
  const rds = await database(t, dir);
  const store = load('module/lark/card-interactions', { '../rds': rds });
  const links = load('module/analytics/bot-links', { jsonwebtoken: {}, '../auth': {}, './events': {} });
  const cards = load('module/lark/cards', { '../tasks/providers': providers, './card-interaction-input': inputs,
    './chat-name.mjs': names, './response-image-content.ts': images, './notification-card.ts': {} });
  const chat = { chat_id: 'chat_1234', task_id: 'task_1234', provider: 'codex', owner_sso_id: 'actor',
    session_id: 'native-thread', chat_kind: 'task-chat' };
  const task = { agent_id: 'device', task_id: chat.task_id, status: 'ready' };
  const originalCard = cards.withBotReplyForm(cards.buildChatCompletionCard({
    title: 'title', answer: 'Original answer', url: 'https://example.test/chat',
    images: [{ imageKey: 'old_image', alt: 'old' }],
  }), 'file');
  const create = (id, cardType = 'chat_completed') => store.createLarkPromptInteraction({
    messageId: id, pushId: links.stablePushId({ cardType, idempotencyKey: id }), actionId: id, actorSsoId: 'actor',
    provider: chat.provider, chatId: chat.chat_id, taskId: chat.task_id, openId: 'owner', card: originalCard,
  });
  const sent = [], updates = [], notices = [], downloads = [], analytics = [];
  let failPatch = false, failDownload = false, allowed = true, response = { ok: true, status: 200, body: { type: 'task-chat-send-codex', ok: true } }, receipt;
  const messages = {
    sendReplyNotice: async (...args) => notices.push(args),
    updateCardMessage: async (...args) => { updates.push(args); if (failPatch) throw new Error('timeout'); },
  };
  const registry = { getChat: async () => chat, getChatById: async () => chat, getTaskForChatOwner: async () => task,
    touchChatUserMessage: async () => {} };
  const agent = load('../weacon-agent/src/actions/chat-resources', {
    'node:fs': fs, 'node:path': path, '../identity.js': { ensureResourcesRoot: () => dir },
  });
  const resources = load('module/tasks/resources', { '../rds': rds, './registry': registry, './resource-path': {},
    '../agents/registry': { dispatchAction: async (device, action) => {
      assert.equal(device, task.agent_id);
      assert.equal(action.type, 'chat-resource');
      const body = agent.chatResource(action.payload);
      return { ok: body.ok, body };
    } },
  });
  const { receiveQuotedReply: receive } = load('module/lark/quoted-reply-inbox', {
    '../analytics/bot-links': links, '../rds': rds, '../tasks/resources': resources,
    './card-interactions': store, './quoted-reply': quote, './messages': messages,
  });
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
  const file = Buffer.alloc(800 * 1024, 77);
  const attachment = load('module/user-bot-gateway/attachments', { '../tasks/resources': resources, './resource-refs': {} });
  const uploads = load('module/lark/quoted-reply-resources', {
    'node:stream': stream, '../agents/access': { canUseDevbox: async () => allowed },
    '../auth/users': { getUserBySsoId: async id => ({ sso_id: id }) }, '../rds': rds, '../tasks/resources': resources,
    '../user-bot-gateway/attachments': attachment, './card-interactions': store,
    './client': { larkMessageResource: async (id, key, type) => {
      downloads.push([id, key, type]);
      if (failDownload && type === 'file') throw new Error('offline');
      return type === 'image' ? new Response(png, { headers: { 'Content-Type': 'image/png' } }) : new Response(file);
    } },
  });
  const localSends = [];
  const local = load('module/lark/local-card-prompts', {
    './card-interactions': store, '../tasks/registry': registry,
    '../analytics/events': { analyticsEventId: () => 'id', recordAnalyticsBestEffort: async () => {} },
    '../local-chats/control': { localChatControl: async (_actor, _chat, op, input) => {
      if (op === 'local-control') return { body: { supported: true, canSend: true, runId: 'a'.repeat(64) } };
      localSends.push({ op, input });
      return { body: { delivery: { status: 'accepted' } } };
    } },
  });
  const worker = load('module/lark/card-interaction-runtime', {
    'node:fs': fs, '../analytics/events': { analyticsEventId: (key, id) => key + id,
      recordAnalyticsBestEffort: async e => analytics.push(e), deleteAnalyticsEventBestEffort: async () => {},
      markAnalyticsEventSucceededBestEffort: async () => {} },
    '../agents/registry': { dispatchAction: async (...args) => { sent.push(args); return response; },
      getAgentActionResult: async () => receipt },
    '../tasks/subagent-policy': { prepareSubagentTurn: async () => false, subagentFullAccess: () => false },
    '../tasks/chat-status-lifecycle': load('module/tasks/chat-status-lifecycle', { '../rds': rds, '../rds/schema': {} }),
    '../tasks/app-server': { chatSettings: () => ({}) }, '../tasks/resources': resources,
    '../tasks/subagent-injection-control': { captureSubagentInjectionPause: () => null, dispatchUserTurn: (_, fn) => fn() },
    '../tasks/claude': { getInteractiveChatContext: async () => ({ chat, task }) }, '../tasks/providers': providers,
    '../tasks/registry': registry, './local-card-prompts': local, './cards': cards, './card-interactions': store,
    './quoted-reply': quote, './quoted-reply-resources': uploads, './messages': messages, './card-interaction-policy': policy,
  }, '\nexports.process = processInteraction;');
  const processNext = async id => {
    await rds.executeWeacon('UPDATE weacon_lark_card_interactions SET next_attempt_at = NOW() WHERE message_id = ?', [id]);
    const claimed = (await Promise.all([store.claimLarkCardInteractionWork(), store.claimLarkCardInteractionWork()])).flat();
    assert.deepEqual(claimed.map(c => c.message_id), [id]);
    await worker.process(claimed[0]);
    return store.getLarkCardInteraction(id);
  };

  await create('collab', 'collaboration_requested');
  await create('card');
  await receive(message('collab', 'unrelated'));
  const stranger = message('card', 'wrong-owner');
  stranger.sender.sender_id.open_id = 'stranger';
  await receive(stranger);
  for (const id of ['card', 'collab']) assert.equal((await store.getLarkCardInteraction(id)).status, 'pending');
  const image = message('card', 'a', 'post', { content: [[{ tag: 'text', text: '图' }, { tag: 'img', image_key: 'img' }]] }, 2);
  const pdf = message('card', 'b', 'file', { file_key: 'pdf', file_name: 'doc.pdf' }, 3);
  await receive(image);
  await Promise.all([receive(image), receive(pdf), receive(message('card', 'c', 'text', { text: '请对照' }))]);
  assert.equal((await store.enqueueLarkCardInteraction('card', { prompt: 'conflict' })).enqueued, false);
  assert.deepEqual(await store.claimLarkCardInteractionWork(), []);
  assert.equal(sent.length, 0);
  const batch = await store.getLarkCardInteraction('card');
  const actionId = batch.submission_action_id;
  assert.equal(store.quotedReply(batch).parts.length, 3);
  failDownload = true;
  assert.equal((await processNext('card')).status, 'quote_queued');
  assert.equal(sent.length, 0);
  failDownload = false;
  failPatch = true;
  assert.equal((await processNext('card')).status, 'dispatched');
  assert.deepEqual(downloads, [['a', 'img', 'image'], ['b', 'pdf', 'file'], ['b', 'pdf', 'file']]);
  assert.equal(sent.length, 1);
  const [device, { type, payload }, opts] = sent[0];
  assert.equal(device, task.agent_id);
  assert.equal(type, 'task-chat-send-codex');
  assert.equal(opts.actionId, actionId);
  assert.equal(opts.persistedRequestPayload.text, undefined);
  assert.equal(payload.text, '请对照\n图');
  assert.equal(payload.sessionId, chat.session_id);
  assert.equal(payload.resume, true);
  assert.deepEqual(payload.resources.map(r => r.kind), ['image', 'file']);
  for (const [i, ref] of payload.resources.entries()) {
    const row = await resources.getOwnedChatResource('actor', chat.chat_id, ref.resourceId);
    assert.ok(row.used_at);
    assert.deepEqual(fs.readFileSync(agent.resolveReadyChatResource(chat.chat_id, ref.resourceId).absolutePath), [png, file][i]);
  }
  const updated = JSON.stringify(updates[0][1]);
  assert.match(updated, /已回复.*1 张图片、1 个文件/);
  assert.match(updated, /Original answer.*old_image.*example.test/);
  assert.doesNotMatch(updated, /prompt_form|继续对话|doc.pdf|__quote|请对照/);
  assert.equal(analytics[0].properties.attachment_count, 2);
  assert.doesNotMatch(JSON.stringify(analytics), /doc.pdf|请对照/);
  failPatch = false;
  const submitted = await processNext('card');
  assert.equal(submitted.status, 'submitted');
  assert.equal(sent.length, 1);
  assert.doesNotMatch(JSON.stringify(submitted.answers_json), /doc.pdf|请对照|__quote/);
  await receive(pdf);
  assert.equal(notices.length, 0);
  await receive(message('card', 'another'));
  assert.match(notices.at(-1)[1], /已回复/);

  await create('limit');
  const large = message('limit', 'many', 'post', { content: [Array.from({ length: 5 }, (_, i) => ({ tag: 'img', image_key: 'img_' + i }))] });
  await receive(large);
  assert.equal((await processNext('limit')).status, 'pending');
  assert.match(notices.at(-1)[1], /最多 4/);
  await receive(large);
  assert.equal((await store.getLarkCardInteraction('limit')).status, 'pending');
  assert.equal((await store.enqueueLarkCardInteraction('limit', { prompt: 'form won' })).enqueued, true);
  await receive(message('limit', 'blocked'));
  assert.equal((await processNext('limit')).status, 'submitted');
  assert.equal(sent.at(-1)[1].payload.text, 'form won');

  await create('denied');
  allowed = false;
  await receive(message('denied', 'e', 'image', { image_key: 'secret' }));
  assert.equal((await processNext('denied')).status, 'pending');
  assert.equal(downloads.length, 3);
  allowed = true;
  response = { ok: false, status: 504 };
  await create('timeout');
  await receive(message('timeout', 'd', 'image', { image_key: 'img' }));
  assert.equal((await processNext('timeout')).status, 'dispatch_unknown');
  receipt = { status: 'failed', responseStatus: 504, actionType: type };
  assert.equal((await processNext('timeout')).status, 'dispatch_unknown');
  receipt = { status: 'accepted', responseStatus: 200, actionType: type, result: { type, ok: true } };
  assert.equal((await processNext('timeout')).status, 'submitted');
  assert.equal(sent.length, 3);
  assert.equal(sent.at(-1)[1].payload.text, '');
  assert.equal(downloads.length, 4);

  await create('old');
  await rds.executeWeacon("UPDATE weacon_lark_card_interactions SET created_at = DATE_SUB(NOW(), INTERVAL 15 DAY) WHERE message_id = 'old'");
  await receive(message('old', 'f'));
  response = { ok: true, status: 200, body: { type: 'task-chat-send-codex', ok: true } };
  assert.equal((await processNext('old')).status, 'submitted');
  assert.match(notices.at(-1)[1], /超过飞书的更新期限/);
  assert.notEqual(notices.at(-1)[2], sent.at(-1)[2].actionId, 'must not suppress the next completion card');
  assert.equal(updates.some(([id]) => id === 'old'), false);

  // A worker dying before the send can be replaced. Once sending, only a receipt can close the attempt.
  await create('lease');
  await receive(message('lease', 'lease-msg'));
  await rds.executeWeacon("UPDATE weacon_lark_card_interactions SET next_attempt_at = NOW() WHERE message_id = 'lease'");
  const [stale] = await store.claimLarkCardInteractionWork();
  const expire = () => rds.executeWeacon("UPDATE weacon_lark_card_interactions SET submitting_at = DATE_SUB(NOW(), INTERVAL 6 MINUTE) WHERE message_id = 'lease'");
  await expire();
  const [fresh] = await store.claimLarkCardInteractionWork();
  assert.equal(fresh.status, 'quote_sending');
  await assert.rejects(store.beginQuotedDispatch(stale), /reservation_changed/);
  await store.beginQuotedDispatch(fresh);
  await expire();
  const [check] = await store.claimLarkCardInteractionWork();
  assert.equal(check.status, 'checking_unknown');
  assert.equal(await store.resetRejectedLarkCardInteraction(fresh, 'late_rejection'), false);
  receipt = null;
  chat.settings_json = { chatStatusLifecycle: { chatId: chat.chat_id, stage: 'started', actionId: fresh.submission_action_id } };
  await worker.process(check);
  assert.equal((await store.getLarkCardInteraction('lease')).status, 'submitted');
  assert.equal(sent.length, 4);

  await create('retry');
  response = { ok: false, status: 503, notDispatched: true };
  const retry = message('retry', 'retry1', 'image', { image_key: 'retry-img' });
  await receive(retry);
  const late = message('retry', 'late');
  await rds.executeWeacon("UPDATE weacon_lark_card_interactions SET next_attempt_at = NOW() WHERE message_id = 'retry'");
  await receive(late);
  assert.match(notices.at(-1)[1], /本条未发送/);
  assert.equal((await processNext('retry')).status, 'pending');
  const resource = sent.at(-1)[1].payload.resources[0];
  assert.equal((await resources.getOwnedChatResource('actor', chat.chat_id, resource.resourceId)).status, 'deleted');
  await receive(retry);
  await receive(late);
  assert.equal((await store.getLarkCardInteraction('retry')).status, 'pending');
  response = { ok: true, status: 200, body: { ok: true, type } };
  await receive(message('retry', 'retry2'));
  assert.equal((await processNext('retry')).status, 'submitted');

  for (const provider of ['pi', 'dsh']) {
    chat.provider = provider;
    await create(provider);
    await receive(message(provider, provider + '-file', 'file', { file_key: 'secret' }));
    assert.equal((await processNext(provider)).status, 'pending');
    assert.match(notices.at(-1)[1], /仅支持图片/);
  }
  chat.provider = 'codex';
  chat.chat_kind = 'local-chat';
  await create('local');
  await receive(message('local', 'local_img', 'image', { image_key: 'img' }));
  assert.equal((await processNext('local')).status, 'pending');
  assert.match(notices.at(-1)[1], /本地终端/);
  assert.equal(localSends.length, 0);
  await receive(message('local', 'local_text'));
  assert.equal((await processNext('local')).status, 'submitted');
  assert.equal(localSends.length, 1);
  assert.equal(localSends[0].input.text, '下一轮');
  assert.equal(localSends[0].input.expectedRunId, 'a'.repeat(64));
  assert.equal(downloads.length, 5);
});
