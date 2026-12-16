import { currentSchema } from './schema-test-contract.mjs';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { Readable } from 'node:stream';
import test from 'node:test';
import ts from 'typescript';
import {
	bestEffortMap,
	boundedGroupHistoryText,
	GROUP_HISTORY_ITEM_MAX_BYTES,
	GROUP_HISTORY_TOTAL_MAX_BYTES,
	parseGroupHistoryItem,
	priorGroupHistoryItems,
	quotedAttachmentReport,
	selectRequestAttachmentRefs,
	strictMap,
} from '../module/user-bot-gateway/attachment-policy.ts';
import { extractAbsoluteImagePaths, extractImagePaths } from '../module/tasks/response-content.ts';
import { chatResourceImportPathPayload, resolveChatResourceCwd } from '../module/tasks/resource-path.ts';
import { buildCardMessageRequest } from '../module/lark/message-request.ts';
import { parseCardActionIndex } from '../module/user-bot-gateway/card-action-payload.ts';
import { buildCallbackButton } from '../module/user-bot-gateway/card-elements.ts';
import {
	assertFeishuCardUpdateSucceeded,
	isFeishuCardContentRejection,
	isPermanentFeishuClientError,
	sanitizeUserBotCardMarkdown,
} from '../module/user-bot-gateway/card-content.ts';
import { commandNeedsGroupTarget } from '../module/user-bot-gateway/command-policy.ts';
import * as mergedForward from '../module/user-bot-gateway/merged-forward.ts';
import { parseBotCommand, renderCommandHelp } from '../module/user-bot-gateway/commands.ts';
import { decideBotReplyRouting } from '../module/user-bot-gateway/reply-routing.mjs';
import { externalAppMentionAllowed } from '../module/user-bot-gateway/external-app-policy.mjs';
import { parseStoredWorktreeActions, parseWorktreeWelcomeActions } from '../module/user-bots/worktree-welcome.ts';
import {
	buildNotifyFormCard,
	parseNotifyFormCardAction,
	parseNotifyFormSchema,
	resolveNotifyFormCardAction,
} from '../module/bot/notify-form.ts';

const read = async (path) => {
	const source = await readFile(new URL(`../${path}`, import.meta.url), 'utf8');
	if (path !== 'module/user-bot-gateway/dispatcher.ts') return source;
	return [source, ...await Promise.all(['bot-prompt-context.ts', 'bot-chat.ts'].map((name) => readFile(new URL(`../module/user-bot-gateway/${name}`, import.meta.url), 'utf8')))].join('\n');
};

test('native email mentions survive card sanitization without exposing prose emails', () => {
	for (const attribute of ['email=sample.user@example.test', 'email="sample.user@example.test"', "email='sample.user@example.test'"]) {
		const mention = `<at ${attribute}></at>`;
		assert.equal(sanitizeUserBotCardMarkdown(`${mention} 请评审 MR；联系 other@example.com`),
			`${mention} 请评审 MR；联系 〔邮箱地址已隐藏，请进入平台查看〕`);
	}
});

test('multiple native mentions and surrounding image sanitization remain independent', () => {
	const mentions = '<at email=a@example.com></at> <at id=ou_member></at> <at email="b@example.com"></at>';
	assert.equal(sanitizeUserBotCardMarkdown(`${mentions}\n![图](/tmp/chart.png)`), `${mentions}\n〔本地图片：图〕`);
	for (const tag of ['<at email=bad></at>', '<at email="a@example.com" id=all></at>',
		'<at email="a@example.com">unexpected</at>', '<at email="a@example.com other@example.com"></at>']) {
		assert.equal(sanitizeUserBotCardMarkdown(tag), '〔无效的邮箱提及，请进入平台查看〕');
	}
});

test('user Bot card Markdown removes local images and redacts email addresses', () => {
	const content = sanitizeUserBotCardMarkdown([
		'结果：![二维码](/tmp/lark-login.png)',
		'相对图片：![图表](output/chart.webp)',
		'远程图片：![官网](https://example.com/image.png)',
		'联系 alice.smith+bot@example.com 查看。',
	].join('\n'));
	assert.match(content, /〔本地图片：二维码〕/);
	assert.match(content, /〔本地图片：图表〕/);
	assert.match(content, /!\[官网\]\(https:\/\/example\.com\/image\.png\)/);
	assert.doesNotMatch(content, /lark-login\.png|output\/chart\.webp|alice\.smith/);
	assert.match(content, /邮箱地址已隐藏/);
});

test('user Bot outbox distinguishes card rejection, permanent 4xx, and transient failures', () => {
	const rejected = { response: { status: 400, data: { code: 230028 } } };
	assert.equal(isFeishuCardContentRejection(rejected), true);
	assert.equal(isPermanentFeishuClientError(rejected), true);
	assert.equal(isFeishuCardContentRejection({ response: { status: 400, data: { code: 230099 } } }), true);
	assert.equal(isPermanentFeishuClientError({ response: { status: 403, data: {} } }), true);
	assert.equal(isPermanentFeishuClientError({ response: { status: 429, data: {} } }), false);
	assert.equal(isPermanentFeishuClientError({ response: { status: 503, data: {} } }), false);
});

test('user Bot card updates accept success without data and reject HTTP 200 business failures', () => {
	assert.doesNotThrow(() => assertFeishuCardUpdateSucceeded({ code: 0, msg: 'success' }));
	for (const code of [230028, 230099, 99991400, undefined]) {
		assert.throws(() => assertFeishuCardUpdateSucceeded({ code, msg: 'update rejected' }), (error) => {
			assert.match(error.message, /update rejected/);
			assert.ok(error.message.includes(String(code ?? 'unknown')));
			assert.equal(error.response.data.code, code);
			const contentRejected = code === 230028 || code === 230099;
			assert.equal(isFeishuCardContentRejection(error), contentRejected);
			assert.equal(isPermanentFeishuClientError(error), contentRejected);
			return true;
		});
	}
});

async function loadRuntimeFunction(name, nextName, dependencies) {
	const runtime = await read('module/user-bot-gateway/runtime.ts');
	const source = runtime.slice(runtime.indexOf(`async function ${name}(`), runtime.indexOf(nextName));
	const compiled = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
	return new Function(...Object.keys(dependencies), `${compiled}\nreturn ${name};`)(...Object.values(dependencies));
}

test('group inbox resolves the exact quoted envelope, without downloading or repeating its children', async () => {
	const row = { bot_id: 2, feishu_chat_id: 'oc_group', feishu_chat_mode: 'group', feishu_message_id: 'request',
		feishu_parent_message_id: 'root' };
	const root = { chat_id: 'oc_group', message_id: 'root', msg_type: 'merge_forward', create_time: '1' };
	const child = { upper_message_id: 'root', message_id: 'child', msg_type: 'text', body: { content: '{"text":"quoted text"}' } };
	let calls = 0;
	const rawClient = { im: { v1: { message: {
		get: async ({ path }) => {
			calls++;
			return { data: { items: path.message_id === 'root' ? [child, root] : [{ ...root, message_id: path.message_id }] } };
		},
		list: async () => ({ data: { items: [root] } }),
	} } } };
	const processInbox = await loadRuntimeFunction('processInbox', 'async function processOutbox', {
		...mergedForward, priorGroupHistoryItems, boundedGroupHistoryText, parseGroupHistoryItem,
		claimQueuedBotMessages: async () => [row], userBotTraceId: () => 'trace', recordUserBotLogBestEffort: () => {},
		isUserBotConversationEnabled: async () => true, loadBotSentMessageContents: async () => new Map(),
		processBotMessage: async (_row, _config, _notify, history, _download, quote) => {
			const result = await quote('oc_group', 'root');
			assert.match(result.text, /quoted text/);
			assert.deepEqual(result.attachments, []);
			const prior = await history('oc_group', 'request', '2');
			assert.doesNotMatch(prior.text, /quoted text/);
			assert.equal(calls, 1);
			assert.equal(await quote('oc_group', 'empty'), null, 'unreadable required context must fail closed');
			return { kind: 'queued' };
		},
	});
	await processInbox({ channels: new Map([[2, { config: { id: 2 }, channel: { rawClient } }]]) });
	assert.equal(calls, 2);
});

test('quoted forwards deliver only scoped downloads and keep visible card content when Feishu rejects one part', async () => {
  const row = { bot_id: 2, feishu_chat_id: 'oc_group', feishu_chat_mode: 'group', feishu_message_id: 'om_trigger',
    feishu_parent_message_id: 'om_root' };
  const root = { chat_id: 'oc_group', message_id: 'om_root', msg_type: 'merge_forward' };
  const child = (id, type, content, extra = {}) => ({
    message_id: id, upper_message_id: 'om_root', msg_type: type, body: { content: JSON.stringify(content) }, ...extra,
  });
  const screenshot = child('om_post', 'post', { content: [[{ tag: 'img', image_key: 'img_test' }],
    [{ tag: 'text', text: '这个提示是什么意思？' }]] });
  const card = child('om_card', 'interactive', {
    schema: '2.0', header: { title: { tag: 'plain_text', content: '处理完成' } },
    body: { elements: [{ tag: 'markdown', content: '这是一条卡片回复' }, { tag: 'img', img_key: 'img_denied' },
      { tag: 'button', text: { content: '详情' }, value: { token: 'secret', image_key: 'forged' } }] },
  }, { sender: { id_type: 'app_id', id: 'another', sender_type: 'app' } });
  const own = child('om_own', 'image', { image_key: 'img_bot' },
    { sender: { id_type: 'app_id', id: 'cli_test', sender_type: 'app' } });
  const requests = [];
  const mockImage = { getReadableStream: () => Readable.from(['bytes']), headers: { 'content-type': 'image/png' } };
  const rawClient = { im: { v1: {
    message: { get: async (request) => {
      requests.push(request);
      return { data: { items: [screenshot, root, card, own] } };
    } },
    messageResource: { get: async (request) => {
      requests.push(request);
      if (request.path.file_key === 'img_denied') throw Object.assign(new Error('restricted'), { response: { data: { code: 234043 } } });
      return mockImage;
    } },
    image: { get: async (request) => { requests.push(request); return mockImage; } },
  } } };
  const downloadBotAttachment = await loadRuntimeFunction('downloadBotAttachment', 'async function reconcileConnections', {
    actionableFeishuError: (err) => err, imageMimeType: (headers) => headers['content-type'],
    readableToLimitedBuffer: async (stream) => { for await (const chunk of stream) return Buffer.from(chunk); },
  });
  const processInbox = await loadRuntimeFunction('processInbox', 'async function processOutbox', {
    ...mergedForward, strictMap, downloadBotAttachment,
    claimQueuedBotMessages: async () => [row], userBotTraceId: () => 'trace', recordUserBotLogBestEffort: () => {},
    isUserBotConversationEnabled: async () => true, loadBotSentMessageContents: async () => new Map(),
    processBotMessage: async (_row, _config, _notify, _history, download, quote) => {
      const result = await quote('oc_group', 'om_root');
      assert.match(result.text, /引用附件 #1[\s\S]*这个提示[\s\S]*处理完成[\s\S]*卡片回复[\s\S]*详情/);
      assert.doesNotMatch(result.text, /secret|forged|img_|interactive消息/);
      assert.equal(result.attachments.length, 3);
      const delivered = await download(result.attachments, 'quoted');
      assert.deepEqual(delivered.map((file) => file.messageId), ['om_post', 'om_own']);
      assert.equal(delivered[0].bytes.toString(), 'bytes');
      const note = quotedAttachmentReport(result.attachments, result.attachments, delivered, 1);
      assert.match(note, /#1 对应本轮第 2 个附件/);
      assert.match(note, /#2 未能从飞书读取/);
      assert.match(note, /#3 对应本轮第 3 个附件/);
      assert.doesNotMatch(note, /img_|secret/);
      assert.deepEqual(requests, [
        { path: { message_id: 'om_root' }, params: { with_sender_name: true, card_msg_content_type: 'user_card_content' } },
        { path: { message_id: 'om_post', file_key: 'img_test' }, params: { type: 'image' } },
        { path: { message_id: 'om_card', file_key: 'img_denied' }, params: { type: 'image' } },
        { path: { image_key: 'img_bot' } },
      ]);
      await assert.rejects(download([{ ...result.attachments[2], fileKey: 'img_denied' }], 'current'), /restricted/);
      assert.equal(requests.at(-1).path.message_id, 'om_own');
      return { kind: 'queued' };
    },
  });
  await processInbox({ channels: new Map([[2, { config: { id: 2, appId: 'cli_test' }, channel: { rawClient } }]]) });
  assert.equal(requests.length, 5);
});

test('user Bot Outbox only marks successful card updates delivered and routes business failures', async () => {
	for (const codes of [[0], [99991400], [undefined], [230028, 0], [230099, 230099]]) {
		const results = codes.map((code) => ({ code, msg: 'update result' }));
		const delivered = [], retried = [], failed = [];
		let patches = 0;
		const row = { id: 1, bot_id: 1, idempotency_key: 'turn:action', sent_message_id: 'message',
			card_kind: 'turn', card_state: 'conclusion', platform_url: '', response_images_error: null };
		const processOutbox = await loadRuntimeFunction('processOutbox', 'async function processProvisioning', {
			claimBotOutbox: async () => [row],
			recordUserBotLogBestEffort: () => {},
			isUserBotConversationEnabled: async () => true,
			botOutboxImages: () => [],
			botOutboxContent: () => 'answer',
			renderOutboxMentions: async (content) => content,
			buildUserBotAccessGuidanceCard: () => null,
			turnControlView: async () => undefined,
			buildUserBotTurnCard: (input) => input,
			botOutboxQuestions: () => [],
			guardBotReplyCard: (card) => card,
			assertFeishuCardUpdateSucceeded, isFeishuCardContentRejection, isPermanentFeishuClientError,
			markBotOutboxDelivered: async (...args) => delivered.push(args),
			retryBotOutbox: async (...args) => retried.push(args),
			failBotOutbox: async (...args) => failed.push(args),
		});
		await processOutbox({ outboundClients: new Map([[1, { config: {}, client: { im: { v1: { message: {
			patch: async () => { patches++; return results.shift(); },
		} } } } }]]) });
		assert.equal(patches, codes.length);
		assert.equal(delivered.length, codes.at(-1) === 0 ? 1 : 0);
		assert.equal(retried.length, codes[0] === 99991400 || codes[0] === undefined ? 1 : 0);
		assert.equal(failed.length, codes.at(-1) === 230099 ? 1 : 0);
		if (delivered.length) assert.deepEqual(delivered[0].slice(0, 3), [1, 'message', 'conclusion']);
	}
});

test('private setup delivery keeps the source group visible and updates only the owner DM', async () => {
  const row = { id: 1, bot_id: 1, idempotency_key: 'group-setup:1:test', card_kind: 'worktree_setup',
    card_state: 'processing', feishu_chat_id: 'oc_group', source_chat_name: '讨论群',
    receive_id_type: 'open_id', receive_id: 'ou_owner', platform_url: '' };
  const created = [], patched = [], delivered = [], failed = [];
  const processOutbox = await loadRuntimeFunction('processOutbox', 'async function processProvisioning', {
    claimBotOutbox: async () => [row], recordUserBotLogBestEffort: () => {},
    isUserBotConversationEnabled: async () => true, botOutboxImages: () => [], botOutboxContent: () => '初始化中',
    renderOutboxMentions: async content => content, buildUserBotAccessGuidanceCard: () => null,
    groupInitializationCardProps: async () => ({}), buildUserBotWorktreeCard: input => input,
    parseStoredWorktreeActions, guardBotReplyCard: card => card,
    assertFeishuCardUpdateSucceeded, isPermanentFeishuClientError,
    markBotOutboxDelivered: async (...args) => delivered.push(args),
    failBotOutbox: async id => failed.push(id),
  });
  let reject = false;
  const message = {
    create: async request => {
      created.push(request);
      if (reject) throw { response: { status: 403 } };
      return { data: { message_id: 'om_setup', chat_id: 'oc_dm' } };
    },
    patch: async request => { patched.push(request); return { code: 0 }; },
  };
  const state = { outboundClients: new Map([[1, { config: { ownerOpenId: 'ou_owner' }, client: { im: { v1: { message } } } }]]) };
  await processOutbox(state);
  assert.deepEqual(delivered, [[1, 'om_setup', 'processing', 'oc_dm']]);
  assert.match(JSON.parse(created[0].data.content).content, /讨论群（oc_group）/);
  Object.assign(row, { sent_message_id: 'om_setup', delivered_chat_id: 'oc_dm', card_state: 'conclusion',
    worktree_welcome_text: '准备完成', worktree_welcome_actions_json: [] });
  await processOutbox(state);
  assert.equal(created.length, 1);
  assert.equal(patched[0].path.message_id, 'om_setup');
  assert.match(JSON.parse(patched[0].data.content).content, /讨论群（oc_group）[\s\S]+准备完成/);
  assert.deepEqual(delivered[1], [1, 'om_setup', 'conclusion', 'oc_dm']);

  // A failed initial DM must never be retried as a group post, even without a stored recipient ID.
  reject = true;
  Object.assign(row, { id: 2, idempotency_key: 'group-setup:1:another', receive_id: null,
    sent_message_id: null, delivered_chat_id: null, card_state: 'processing' });
  await processOutbox(state);
  assert.deepEqual(failed, [2]);
  assert.deepEqual(created.map(r => [r.params.receive_id_type, r.data.receive_id]),
    [['open_id', 'ou_owner'], ['open_id', 'ou_owner']]);
});

test('replacement cards patch an existing terminal message and retry failed updates', async () => {
  for (const codes of [[0], [99991400], [230028, 0]]) {
    const row = { id: 1, bot_id: 1, idempotency_key: 'turn:action', sent_message_id: 'original',
      terminal_message_id: 'terminal', processing_card_retracted_at: 'already', delivery_mode: 'replace_with_new_card',
      card_kind: 'turn', card_state: 'conclusion', platform_url: '' };
    const delivered = [], retried = [], patched = [];
    const results = [...codes];
    const processOutbox = await loadRuntimeFunction('processOutbox', 'async function processProvisioning', {
      claimBotOutbox: async () => [row], recordUserBotLogBestEffort: () => {},
      isUserBotConversationEnabled: async () => true, botOutboxImages: () => [], botOutboxContent: () => 'done',
      renderOutboxMentions: async s => s, buildUserBotAccessGuidanceCard: () => null,
      turnControlView: async () => ({ state: 'cancelled' }), buildUserBotTurnCard: input => input,
      botOutboxQuestions: () => [], guardBotReplyCard: card => card,
      assertFeishuCardUpdateSucceeded, isFeishuCardContentRejection, isPermanentFeishuClientError,
      markBotReplacementDelivered: async (...args) => delivered.push(args),
      retryBotOutbox: async (...args) => retried.push(args), failBotOutbox: async () => assert.fail('unexpected permanent failure'),
    });
    await processOutbox({ outboundClients: new Map([[1, { config: {}, client: { im: { v1: { message: {
      patch: async request => { patched.push(request); return { code: results.shift() }; },
      reply: async () => assert.fail('must update the existing replacement'),
      delete: async () => assert.fail('must not retract twice'),
    } } } } }]]) });
    assert.equal(patched.length, codes.length);
    for (const request of patched) {
      assert.equal(request.path.message_id, 'terminal');
      assert.equal(JSON.parse(request.data.content).turnControl.state, 'cancelled');
    }
    assert.equal(delivered.length, codes.at(-1) === 0 ? 1 : 0);
    assert.equal(retried.length, codes[0] === 99991400 ? 1 : 0);
    if (delivered.length) assert.deepEqual(delivered[0].slice(0, 3), [1, 'terminal', 'conclusion']);
  }
});

test('notify form card updates propagate business failure to the existing retry worker', async () => {
	for (const code of [0, 99991400]) {
		const processNotifyFormWork = await loadRuntimeFunction('processNotifyFormWork', 'export function startUserBotGatewayRuntime', {
			processNotifyWebhooks: async (botIds, updateCard) => updateCard({ botId: botIds[0], messageId: 'message', message: 'done' }),
			buildNotifyActionSucceededCard: (message) => ({ message }),
			assertFeishuCardUpdateSucceeded,
		});
		const work = processNotifyFormWork({ outboundClients: new Map([[1, { client: { im: { v1: { message: {
			patch: async () => ({ code, msg: 'update result' }),
		} } } } }]]) });
		if (code === 0) await assert.doesNotReject(work);
		else await assert.rejects(work, /99991400.*update result/);
	}
});

test('notify form submit buttons have unique names and recover action keys without value payloads', () => {
	const schema = parseNotifyFormSchema({
		version: 2,
		fields: [
			{ key: 'request', label: '需求', type: 'textarea' },
			{ key: 'submit_weacon_notify_form__x', label: '历史碰撞字段', type: 'input' },
		],
		actions: [
			{ key: 'resume', type: 'submit_prompt', label: '续聊', conversationKind: 'resume_chat' },
			{ key: 'create', type: 'submit_prompt', label: '新建', conversationKind: 'new_chat' },
			{ key: 'sync', type: 'webhook', label: '同步', targetId: 'sync_target' },
		],
	});
	const card = buildNotifyFormCard({
		title: '选择操作', message: '请选择', level: 'info', devboxName: 'devbox', interactionId: 'notify_test', schema,
	});
	const form = card.body.elements.at(-1);
	const buttons = form.elements.filter((element) => element.tag === 'button');
	assert.deepEqual(buttons.map((button) => button.name), [
		'weacon_notify_form_submit_index_0',
		'weacon_notify_form_submit_index_1',
		'weacon_notify_form_webhook_index_2',
	]);
	const nativeNames = form.elements.flatMap((element) => typeof element.name === 'string' ? [element.name] : []);
	assert.equal(new Set(nativeNames).size, nativeNames.length);
	const createIdentity = parseNotifyFormCardAction({ name: buttons[1].name });
	assert.deepEqual(createIdentity, {
		action: 'submit_weacon_notify_form', actionIndex: 1,
	});
	assert.equal(resolveNotifyFormCardAction(schema, createIdentity, 'submit_prompt')?.key, 'create');
	const webhookIdentity = parseNotifyFormCardAction({ name: buttons[2].name });
	assert.deepEqual(webhookIdentity, {
		action: 'trigger_weacon_notify_webhook', actionIndex: 2,
	});
	assert.equal(resolveNotifyFormCardAction(schema, webhookIdentity, 'webhook')?.key, 'sync');
});

test('durable User Bot outbox rows are never silently discarded before delivery', async () => {
	const store = await read('module/user-bot-gateway/store.ts');
	const claim = store.slice(store.indexOf('export async function claimBotOutbox'), store.indexOf('export function botOutboxContent'));
	assert.doesNotMatch(claim, /status = 'discarded'/);
	assert.doesNotMatch(claim, /outbox expired before first delivery/);
	assert.match(claim, /FOR UPDATE SKIP LOCKED/);
});

test('never starts processing a User Bot inbox message after ten minutes', async () => {
	const store = await read('module/user-bot-gateway/store.ts');
	assert.match(store, /error = 'inbox expired before processing'/);
	assert.match(store, /status = 'queued' AND bot_id IN/);
	assert.match(store, /created_at <= DATE_SUB\(CURRENT_TIMESTAMP\(3\), INTERVAL 10 MINUTE\)/);
});

test('notify form card actions accept legacy value payloads and reject conflicting identities', () => {
	assert.deepEqual(parseNotifyFormCardAction({
		name: 'submit_weacon_notify_form',
		value: { action: 'submit_weacon_notify_form', actionKey: 'resume' },
	}), { action: 'submit_weacon_notify_form', actionKey: 'resume' });
	assert.equal(parseNotifyFormCardAction({
		name: 'weacon_notify_form_submit_index_1',
		value: { action: 'submit_weacon_notify_form', actionKey: 'resume' },
	})?.actionIndex, 1);
	const schema = parseNotifyFormSchema({
		version: 2,
		fields: [{ key: 'request', label: '需求', type: 'input' }],
		actions: [
			{ key: 'resume', type: 'submit_prompt', label: '续聊' },
			{ key: 'create', type: 'submit_prompt', label: '新建' },
		],
	});
	const conflicting = parseNotifyFormCardAction({
		name: 'weacon_notify_form_submit_index_1',
		value: { action: 'submit_weacon_notify_form', actionKey: 'resume' },
	});
	assert.equal(resolveNotifyFormCardAction(schema, conflicting, 'submit_prompt'), null);
});

test('Card 2.0 standalone callback buttons put their payload in behaviors', () => {
  assert.deepEqual(buildCallbackButton({
    action: 'start_user_bot_help_chat',
    text: '问好',
    type: 'primary',
    value: { actionIndex: 0 },
  }), {
    tag: 'button',
    text: { tag: 'plain_text', content: '问好' },
    type: 'primary',
    width: 'fill',
    behaviors: [{
      type: 'callback',
      value: { action: 'start_user_bot_help_chat', actionIndex: 0 },
    }],
  });
});

test('Card 2.0 callback action indexes fail closed', () => {
  assert.equal(parseCardActionIndex({ actionIndex: 0 }), 0);
  assert.equal(parseCardActionIndex({ actionIndex: 4 }), 4);
  for (const value of [null, {}, { actionIndex: null }, { actionIndex: '' }, { actionIndex: '0' },
    { actionIndex: -1 }, { actionIndex: 1.5 }, { actionIndex: Number.MAX_SAFE_INTEGER + 1 }]) {
    assert.equal(parseCardActionIndex(value), null);
  }
});

test('/help does not depend on a group Worktree while management commands do', () => {
  assert.equal(commandNeedsGroupTarget('help'), false);
  assert.equal(commandNeedsGroupTarget('archive'), true);
  assert.equal(commandNeedsGroupTarget('connect-meego'), true);
  assert.equal(commandNeedsGroupTarget(null), true);
});

test('worktree welcome actions normalize values and reject unsafe configurations', () => {
  assert.deepEqual(parseWorktreeWelcomeActions([
    { type: 'new_chat', value: '  开始实现需求  ' },
    { type: 'url', value: 'https://example.com/task' },
    { type: 'webhook', value: 'release_hook' },
  ]), [
    { type: 'new_chat', label: '新建对话', value: '开始实现需求' },
    { type: 'url', label: '打开链接', value: 'https://example.com/task' },
    { type: 'webhook', label: '调用 Webhook', value: 'release_hook' },
  ]);
  assert.deepEqual(parseWorktreeWelcomeActions([{ type: 'new_chat', label: '  开始开发  ', value: 'x' }]),
    [{ type: 'new_chat', label: '开始开发', value: 'x' }]);
  assert.throws(() => parseWorktreeWelcomeActions([{ type: 'new_chat', label: ' ', value: 'x' }]), /按钮文案无效/);
  assert.throws(() => parseWorktreeWelcomeActions([{ type: 'url', value: 'http://example.com' }]), /HTTPS/);
  assert.throws(() => parseWorktreeWelcomeActions([{ type: 'webhook', value: '../unsafe' }]), /Target ID/);
  assert.throws(() => parseWorktreeWelcomeActions([{ type: 'prompt', value: 'x' }]), /类型无效/);
  assert.deepEqual(parseStoredWorktreeActions([
    { type: 'prompt', value: 'legacy' },
    { type: 'new_chat', label: '不能错位', value: 'x' },
  ]), []);
  assert.throws(() => parseWorktreeWelcomeActions(Array.from({ length: 6 }, () => ({ type: 'new_chat', value: 'x' }))), /最多配置 5 个/);
});

test('user Bot help prepends configured copy for private and group chats', () => {
  const privateHelp = renderCommandHelp('p2p', '  使用前请阅读团队规范。  ');
  assert.match(privateHelp, /^使用前请阅读团队规范。\n\n### 私聊支持的命令/);
  assert.match(privateHelp, /\*\*\/new\*\*/);
  assert.doesNotMatch(privateHelp, /connect-meego/);

  const groupHelp = renderCommandHelp('group', '群内提问请附上需求链接。');
  assert.match(groupHelp, /^群内提问请附上需求链接。\n\n### 群聊 @ Bot支持的命令/);
  assert.match(groupHelp, /\*\*\/connect-meego <Meego 需求链接>\*\*/);
  assert.match(groupHelp, /\*\*\/archive\*\*/);
  assert.doesNotMatch(groupHelp, /\*\*\/new\*\*/);
  assert.match(groupHelp, /\/tasks 与普通群聊 @ 共用协同权限配置/);

  assert.match(renderCommandHelp('p2p'), /^### 私聊支持的命令/);
  assert.match(renderCommandHelp('group', '   '), /^### 群聊 @ Bot支持的命令/);
  assert.deepEqual(parseBotCommand('/archive', 'group'), { name: 'archive', args: '', scope: 'group' });
  assert.equal(parseBotCommand('/archive', 'p2p'), null);
});

test('user Bot help config is owner-scoped, bounded, persisted, and loaded by the gateway', async () => {
  const [route, registry, migration] = await Promise.all([
    read('app/api/user/bots/[botId]/help-config/route.ts'),
    Promise.all([read('module/user-bots/registry.ts'), read('module/user-bots/configuration.ts')]).then((parts) => parts.join('\n')),
    read('module/rds/migrations/037_devbox_team_shares.sql'),
  ]);
  assert.match(route, /parseSession\(token\)/);
  assert.match(route, /body\.helpText\.length > 16_000/);
  assert.match(route, /updateUserBotHelpText\(actor, botId/);
  assert.match(registry, /WHERE id = \? AND owner_sso_id = \?/);
  assert.match(registry, /helpText: row\.help_text \|\| ''/);
  assert.match(migration, /ADD COLUMN `help_text` TEXT NOT NULL DEFAULT \(''\)/);
});

test('Lark card idempotency UUID is sent in the message body, not the query', () => {
  const request = buildCardMessageRequest('oc_group', 'chat_id', { schema: '2.0' }, 'event-id-123');
  assert.equal(request.query.toString(), 'receive_id_type=chat_id');
  assert.deepEqual(request.body, {
    receive_id: 'oc_group',
    msg_type: 'interactive',
    content: JSON.stringify({ schema: '2.0' }),
    uuid: 'event-id-123',
  });
});

test('agent responses expose up to four unique absolute image paths in source order', () => {
  const response = [
    '先看 /tmp/first.gif，然后是 ![chart](</tmp/work tree/chart.png>)',
    '另一个 `/tmp/work tree/photo.jpg`，重复 /tmp/work\\ tree/chart.png。',
    'Windows C:\\repo\\shot.webp and ignore /tmp/note.txt',
    '路径：/tmp/chinese.png。',
    '/tmp/a.gif /tmp/b.png',
  ].join('\n');
  assert.deepEqual(extractAbsoluteImagePaths(response), [
    '/tmp/first.gif',
    '/tmp/work tree/chart.png',
    '/tmp/work tree/photo.jpg',
    'C:\\repo\\shot.webp',
  ]);
});

test('quoted image paths accept common Chinese and ASCII punctuation boundaries', () => {
  const cases = [
    ['图片路径：`/tmp/from-colon.jpg`', '/tmp/from-colon.jpg'],
    ['图片路径:`/tmp/from-ascii-colon.jpg`', '/tmp/from-ascii-colon.jpg'],
    ['结果（`/tmp/from-parenthesis.webp`）', '/tmp/from-parenthesis.webp'],
    ['结果，["/tmp/from-bracket.png"]', '/tmp/from-bracket.png'],
    ['注意！\'C:\\work tree\\shot.gif\'', 'C:\\work tree\\shot.gif'],
    ['`/tmp/from-line-start.jpeg`', '/tmp/from-line-start.jpeg'],
  ];
  for (const [response, expected] of cases) {
    assert.deepEqual(extractAbsoluteImagePaths(response), [expected], response);
  }
});

test('response image extraction ignores non-image and non-absolute quoted values', () => {
  const response = [
    '文本：`relative/image.png`',
    '网址：`https://example.com/image.png`',
    '裸网址：https://example.com/image.png',
    '协议相对网址：//cdn.example.com/image.png',
    '引用协议相对网址：`//cdn.example.com/quoted.png`',
    '文件网址：file:///tmp/image.png',
    '远程 Markdown：![chart](https://example.com/chart.png)',
    '文件：`/tmp/readme.txt`',
    '普通的 `inline code`',
  ].join('\n');
  assert.deepEqual(extractAbsoluteImagePaths(response), []);
});

test('agent responses expose relative image paths for cwd-based importing', () => {
  const response = [
    '生成完成：![二维码](sample_auth_qr.png)',
    '另一个结果 `output/chart.webp`。',
    '忽略 https://example.com/remote.png 和 ../not-an-image.txt',
  ].join('\n');
  assert.deepEqual(extractImagePaths(response), ['sample_auth_qr.png', 'output/chart.webp']);
});

test('relative and absolute response images keep source order together', () => {
  assert.deepEqual(extractImagePaths('先看 local.png，随后 /tmp/absolute.png。'), [
    'local.png',
    '/tmp/absolute.png',
  ]);
});

test('absolute image paths with spaces are not also extracted as relative suffixes', () => {
  assert.deepEqual(extractImagePaths([
    '先看 local.png。',
    '再看 ![x](</tmp/work tree/absolute.png>)。',
    '最后 later.png。',
  ].join('\n')), ['local.png', '/tmp/work tree/absolute.png', 'later.png']);
  assert.deepEqual(extractImagePaths('先看 local.png，再看 `/tmp/work\\ tree/absolute.png`。'), [
    'local.png',
    '/tmp/work tree/absolute.png',
  ]);
});

test('response resource cwd normalizes legacy repo-prefixed cwd paths', () => {
  const repos = [{ name: 'repo', branch: 'main', targetPath: 'nested/repo' }];
  assert.equal(resolveChatResourceCwd(repos, { cwdRepo: 'repo', cwdPath: 'src' }), 'nested/repo/src');
  assert.equal(resolveChatResourceCwd(repos, { cwdRepo: 'repo', cwdPath: 'nested/repo/src' }), 'nested/repo/src');
  assert.equal(resolveChatResourceCwd(repos, { cwdRepo: 'repo', cwdPath: 'nested/repo' }), 'nested/repo');
});

test('absolute response images retain the old Agent protocol field during rollout', () => {
  assert.deepEqual(chatResourceImportPathPayload('/tmp/result.png'), {
    imagePath: '/tmp/result.png',
    absolutePath: '/tmp/result.png',
  });
  assert.deepEqual(chatResourceImportPathPayload('result.png'), { imagePath: 'result.png' });
});

test('URI filtering preserves local paths after prose labels', () => {
  const response = [
    '路径:/tmp/from-chinese-label.png',
    'Path: /tmp/from-english-label.jpg',
    'Windows:C:\\tmp\\from-windows-label.webp',
  ].join('\n');
  assert.deepEqual(extractAbsoluteImagePaths(response), [
    '/tmp/from-chinese-label.png',
    '/tmp/from-english-label.jpg',
    'C:\\tmp\\from-windows-label.webp',
  ]);
});

test('user Bot response images use generic resources, durable image keys, and card tail images', async () => {
  const [agentResource, platformResource, runtime, store, cards, migration] = await Promise.all([
    read('../weacon-agent/src/actions/chat-resources.ts'),
    read('module/tasks/resources.ts'),
    read('module/user-bot-gateway/runtime.ts'),
    read('module/user-bot-gateway/store.ts'),
    read('module/user-bot-gateway/cards.ts'),
    read('module/rds/migrations/024_chat_queue_bot_images_and_auto_continue.sql'),
  ]);
  assert.match(agentResource, /operation === 'import-local'/);
  assert.match(agentResource, /local output is not a regular file/);
  assert.match(platformResource, /importLocalChatResource/);
  assert.match(await read('module/tasks/response-resources.ts'), /IMPORT_ATTEMPTS = 3/);
  assert.match(runtime, /im\.v1\.image\.create/);
  assert.match(await read('module/lark/response-images.ts'), /RESPONSE_IMAGE_UPLOAD_ATTEMPTS = 3/);
  assert.match(runtime, /return uploadResponseImage\(/);
  assert.match(runtime, /appendResponseImageError/);
  assert.match(runtime, /图片 \$\{image\.fileName\} 处理失败/);
  assert.match(runtime, /saveBotOutboxImages/);
  assert.match(store, /response_images_json/);
  assert.match(cards, /buildResponseImageElements/);
  assert.match(migration, /response_images_json/);
});

test('user Bot credentials stay owner-scoped, encrypted, and masked at the HTTP boundary', async () => {
  const [registry, credentials, route, migration] = await Promise.all([
    Promise.all([read('module/user-bots/registry.ts'), read('module/user-bots/configuration.ts')]).then((parts) => parts.join('\n')),
    read('module/user-bots/credentials.ts'),
    read('app/api/user/bots/route.ts'),
    read('module/rds/migrations/020_user_bots.sql'),
  ]);
  assert.match(registry, /WHERE owner_sso_id = \?/);
  assert.match(registry, /encryptBotSecret\(appSecret\)/);
  assert.match(registry, /appSecretMasked: '\*\*\*\*\*\*\*\*'/);
  assert.doesNotMatch(registry, /appSecret:\s*appSecret/);
  assert.match(credentials, /aes-256-gcm/);
  assert.match(credentials, /dedicated\.length < 32[\s\S]*必须配置 WEACON_BOT_CREDENTIAL_KEY/);
  assert.match(route, /createUserBot\(actor\.ssoId/);
  assert.match(migration, /UNIQUE KEY `uniq_user_bots_owner_app` \(`owner_sso_id`,`app_id`\)/);
});

test('user Bot metadata uses the submitted app identity to inspect applications\/me on every list', async () => {
  const [registry, larkApp] = await Promise.all([
    Promise.all([read('module/user-bots/registry.ts'), read('module/user-bots/configuration.ts')]).then((parts) => parts.join('\n')),
    read('module/user-bots/lark-app.ts'),
  ]);
  assert.match(registry, /mapWithConcurrency\(rows, METADATA_CONCURRENCY, enrich\)/);
  assert.match(larkApp, /tenant_access_token\/internal/);
  assert.match(larkApp, /application\/v6\/applications\/me\?lang=zh_cn/);
  assert.match(larkApp, /app_name/);
  assert.match(larkApp, /avatar_url/);
  assert.match(larkApp, /description/);
});

test('user Bot metadata refresh has one deadline per Bot and bounded list concurrency', async () => {
  const [registry, larkApp] = await Promise.all([
    Promise.all([read('module/user-bots/registry.ts'), read('module/user-bots/configuration.ts')]).then((parts) => parts.join('\n')),
    read('module/user-bots/lark-app.ts'),
  ]);
  assert.match(larkApp, /AbortSignal\.timeout\(LARK_METADATA_TIMEOUT_MS\)/);
  assert.ok((larkApp.match(/signal,/g) ?? []).length >= 3);
  assert.match(larkApp, /if \(signal\.aborted\)/);
  assert.match(registry, /const METADATA_CONCURRENCY = 5/);
  assert.match(registry, /mapWithConcurrency\(rows, METADATA_CONCURRENCY, enrich\)/);
  assert.doesNotMatch(registry, /Promise\.all\(rows\.map\(enrich\)\)/);
});

test('user Bot gateway durably queues p2p messages and serializes each conversation', async () => {
  const [store, runtime, dispatcher, migration, callback] = await Promise.all([
    read('module/user-bot-gateway/store.ts'),
    read('module/user-bot-gateway/runtime.ts'),
    read('module/user-bot-gateway/dispatcher.ts'),
    read('module/rds/migrations/020_user_bots.sql'),
    read('app/api/callback/route.ts'),
  ]);
  assert.match(runtime, /createLarkChannel/);
  assert.match(runtime, /dmMode: 'allowlist'/);
  assert.match(store, /input\.chatType === 'p2p'/);
  assert.match(store, /const ownerSender = input\.senderKind === 'user' && \(input\.senderOpenId === input\.ownerOpenId/);
  assert.match(store, /earlier\.status = 'queued'/);
  assert.match(store, /completeBotCommand[\s\S]*?completed_at = CURRENT_TIMESTAMP\(3\)[\s\S]*?export async function queueBotProcessingCard/);
  assert.match(store, /settleBotTurn[\s\S]*?completed_at = CURRENT_TIMESTAMP\(3\)[\s\S]*?export async function claimBotOutbox/);
  assert.match(dispatcher, /executeBotCommand\(command/);
  assert.match(dispatcher, /createBotChat/);
  assert.match(callback, /settleBotTurn/);
  assert.match(callback, /normalizeAgentError\(body\.payload/);
  assert.match(callback, /agentErrorText\(normalizedFailure\)/);
  assert.match(migration, /UNIQUE KEY `uniq_user_bot_message` \(`bot_id`,`feishu_message_id`\)/);
  assert.match(migration, /CREATE TABLE IF NOT EXISTS `weacon_user_bot_outbox`/);
});

test('user Bot gateway updates one idempotent processing card into the terminal conclusion', async () => {
  const [runtime, dispatcher, store, cards, callback, progressMigration] = await Promise.all([
    read('module/user-bot-gateway/runtime.ts'),
    read('module/user-bot-gateway/dispatcher.ts'),
    read('module/user-bot-gateway/store.ts'),
    read('module/user-bot-gateway/cards.ts'),
    read('app/api/callback/route.ts'),
    read('module/rds/migrations/037_devbox_team_shares.sql'),
  ]);
  assert.match(dispatcher, /queueBotProcessingCard/);
  assert.match(store, /during the ingress[\s\S]*card_state, delivery_mode, platform_url\)[\s\S]*'processing'/);
  assert.match(runtime, /addReaction\(message\.messageId, 'Typing'\)/);
  assert.match(runtime, /removeReactionByEmoji\(row\.reply_to_message_id, 'Typing'\)/);
  assert.match(runtime, /row\.card_state !== 'processing'[\s\S]*removeReactionByEmoji/);
  assert.doesNotMatch(runtime, /setTimeout\([\s\S]{0,500}removeReactionByEmoji/);
  assert.match(runtime, /void runOutbox\(state\);[\s\S]*void runInbox\(state\);/);
  assert.match(runtime, /while \(outboxRequested\)/);
  assert.match(runtime, /processBotMessage\(row, active\.config, \(\) => void runOutbox\(state\)/);
  assert.match(dispatcher, /queueBotProcessingCard[\s\S]*onProcessingCardReady\?\.\(\)/);
  assert.match(store, /weacon_user_bot_outbox\.sent_message_id IS NULL[\s\S]*weacon_user_bot_outbox\.pending_card_state/);
  assert.match(store, /weacon_user_bot_outbox\.sent_message_id IS NULL AND weacon_user_bot_outbox\.status = 'sending'/);
  assert.match(store, /weacon_user_bot_outbox\.content_encrypted/);
  assert.doesNotMatch(store, /sent_message_id IS NULL AND status = 'sending'/);
  assert.match(store, /status = IF\(weacon_user_bot_outbox\.sent_message_id IS NOT NULL, 'pending', weacon_user_bot_outbox\.status\)/);
  assert.match(dispatcher, /persist: true/);
  assert.match(dispatcher, /persistedRequestPayload:[\s\S]*origin: 'user_bot'/);
  assert.doesNotMatch(dispatcher.match(/persistedRequestPayload:[\s\S]*?\n\s*},/)?.[0] ?? '', /text/);
  assert.match(runtime, /message\.reply/);
  assert.match(runtime, /uuid: row\.idempotency_key\.slice\(0, 50\)/);
  assert.match(runtime, /outbound\.client\.im\.v1\.message\.patch/);
  const outboxRuntime = runtime.slice(
    runtime.indexOf('async function processOutbox'),
    runtime.indexOf('async function processProvisioning'),
  );
  assert.ok(
    outboxRuntime.indexOf('const outbound = state.outboundClients.get(row.bot_id)')
      < outboxRuntime.indexOf('if (!await isUserBotConversationEnabled(row.bot_id))'),
    'outbox must snapshot its REST client before an async enabled check',
  );
  assert.doesNotMatch(outboxRuntime, /state\.channels\.get\(row\.bot_id\)[\s\S]{0,200}retryBotOutbox/);
  assert.match(runtime, /retryBotOutbox\(row\.id, 'Bot 出站客户端配置暂不可用', \{ transient: true \}\)/);
  assert.match(runtime, /recordBotPushSent/);
  assert.match(store, /pending_card_state = IF\(sent_message_id IS NULL/);
  assert.match(store, /status = IF\(pending_card_state IS NOT NULL, 'pending'/);
  assert.match(store, /next_attempt_at = NULL, error = NULL/);
  assert.match(store, /options\.transient \? 2 : null/);
  assert.match(store, /attempt = IF\(\? IS NULL, attempt, GREATEST\(0, attempt - 1\)\)/);
  assert.match(cards, /schema: '2\.0'/);
  assert.match(cards, /buildPlatformLink\(input\.platformUrl\)/);
  assert.match(cards, /正在排队中/);
  assert.match(store, /updateBotTurnProgress/);
  assert.match(store, /当前排在第 \$\{input\.position\} 位/);
  assert.match(store, /card_state IN \('queued','processing'\)/);
  assert.match(store, /progress_seq < \?/);
  assert.match(store, /pending_card_state IS NULL OR pending_card_state IN \('queued','processing'\)/);
  assert.match(store, /weacon_user_bot_messages\.status IN \('processing','dispatching','running'\)/);
  assert.match(callback, /seq: progressSeq/);
  assert.match(progressMigration, /ADD COLUMN `progress_seq` bigint NOT NULL DEFAULT -1/);
  assert.match(runtime, /row\.card_state !== 'processing' && row\.card_state !== 'queued'/);
  assert.match(callback, /updateBotTurnProgress/);
  assert.match(callback, /state: 'queued'/);
  assert.match(callback, /state: 'processing'/);
  assert.match(callback, /body\.type === 'chat-failed'[\s\S]*settleBotTurn/);
});

test('group User Bot reply mode is snapshotted and terminal replacement is restart-safe', async () => {
  const [migration, registry, route, component, store, runtime] = await Promise.all([
    read('module/rds/migrations/051_user_bot_group_reply_mode.sql'),
    Promise.all([read('module/user-bots/registry.ts'), read('module/user-bots/configuration.ts')]).then((parts) => parts.join('\n')),
    read('app/api/user/bots/[botId]/worktree-config/route.ts'),
    read('app/components/UserBotGroupConfigCard.tsx'),
    read('module/user-bot-gateway/store.ts'),
    read('module/user-bot-gateway/runtime.ts'),
  ]);
  assert.match(migration, /group_reply_mode[\s\S]*DEFAULT 'update_card'/);
  assert.match(migration, /delivery_mode[\s\S]*processing_card_retracted_at[\s\S]*terminal_message_id/);
  assert.match(migration, /group_reply_mode. varchar\(32\).*NOT NULL DEFAULT 'update_card'/i);
  assert.match(
    migration,
    /delivery_mode. VARCHAR\(32\)[\s\S]*processing_card_retracted_at. DATETIME\(3\)[\s\S]*terminal_message_id. VARCHAR\(128\)/i,
  );
  assert.match(registry, /replace_with_new_card/);
  assert.match(route, /isGroupReplyMode\(groupReplyMode\)/);
  assert.match(component, /更新消息卡片（默认）/);
  assert.match(component, /撤回处理中卡片并发送结论/);
  assert.match(store, /input\.chatType === 'group'[\s\S]*input\.groupReplyMode === 'replace_with_new_card'/);
  assert.match(runtime, /row\.delivery_mode === 'replace_with_new_card'/);
  assert.match(runtime, /message\.delete\(\{ path: \{ message_id: row\.sent_message_id!/);
  assert.match(runtime, /markBotProcessingCardRetracted\(row\.id\)/);
  assert.match(runtime, /uuid: `\$\{row\.idempotency_key\}:terminal`\.slice\(0, 50\)/);
  assert.match(runtime, /markBotReplacementDelivered\(row\.id, deliveredMessageId, row\.card_state, deliveredChatId\)/);
  assert.match(store, /CASE WHEN terminal_message_id IN \(\$\{placeholders\}\) THEN terminal_message_id ELSE sent_message_id END/);
  assert.match(store, /outbox\.sent_message_id = \? OR outbox\.terminal_message_id = \?/);
});

test('user Bot group hook creates one requirement and task binding, then injects 30-message context', async () => {
  const [runtime, dispatcher, groupWorktrees, commands, store, larkConfig, larkUsers, migration, requirements] = await Promise.all([
    read('module/user-bot-gateway/runtime.ts'),
    read('module/user-bot-gateway/dispatcher.ts'),
    read('module/user-bot-gateway/group-worktrees.ts'),
    read('module/user-bot-gateway/commands.ts'),
    read('module/user-bot-gateway/store.ts'),
    read('module/lark/config.ts'),
    read('module/lark/users.ts'),
    read('module/rds/migrations/020_user_bots.sql'),
    read('module/user-bots/open-platform-requirements.ts'),
  ]);
  assert.match(runtime, /channel\.on\('botAdded'/);
  assert.match(runtime, /getGroupInfo\(channel\.rawClient, event\.chatId\)/);
  assert.match(runtime, /page_size: 50/);
  assert.match(runtime, /filter\([\s\S]*beforeMessageId[\s\S]*slice\(0, 30\)/);
  assert.match(runtime, /group history unavailable/);
  assert.match(runtime, /申请所需权限/);
  assert.match(runtime, /查看飞书排障建议/);
  assert.match(runtime, /throw actionable/);
  assert.match(runtime, /acceptsMessage[\s\S]*message\.mentionedBot/);
  assert.ok(runtime.indexOf("addReaction(message.messageId, 'Typing')") < runtime.indexOf('ensureGroupWorktree({'));
  assert.match(store, /classifyIncomingBotMessage/);
  assert.match(store, /input\.chatType === 'group' && !input\.groupTargetReady && commandNeedsGroupTarget\(command\?\.name\) \? 'provisioning' : 'queued'/);
  assert.match(store, /missingPrivateTarget = accepted && input\.chatType === 'p2p' && !command && !input\.privateTargetConfigured/);
  assert.match(store, /configuration:\$\{input\.botId\}:\$\{input\.feishuMessageId\}/);
  assert.match(store, /机器人长连接已建立，但尚未配置 DevBox、Task 和 AI Agent/);
  assert.match(store, /请完成配置之后，重新发起对话～/);
  assert.match(store, /publicBotConfigUrl\(input\.botId\)/);
  assert.match(runtime, /const privateTargetConfigured = Boolean\(config\.agentId && config\.taskId && config\.provider\)/);
  assert.match(runtime, /message\.chatType !== 'p2p' \|\| privateTargetConfigured/);
  assert.match(runtime, /getGroupTurnReadiness\(config, message\.chatId, command \? undefined : message\.replyToMessageId \|\| undefined\)/);
  assert.match(runtime, /parseBotMessageCommand\(message\.content, message\.chatType, attachmentRefs\.length > 0\)/);
  assert.match(runtime, /message\.chatType === 'group' && commandNeedsGroupTarget\(command\?\.name\)/);
  assert.match(runtime, /groupPreflightError: groupReadiness && !groupReadiness\.ready\s*&& !\(topicCreated && groupReadiness\.recoverable\) \? groupReadiness\.error : null/);
  assert.match(runtime, /groupTargetReady: groupReadiness\?\.ready === true/);
  assert.match(runtime, /message\.chatType !== 'group' \|\| groupReadiness\?\.ready === true/);
  assert.match(groupWorktrees, /群聊工作环境尚未初始化完成/);
  assert.match(groupWorktrees, /ready: false, recoverable: true/);
  assert.match(groupWorktrees, /getGroupTurnReadiness[\s\S]*resolveBotAgentConfig\(config\)/);
  assert.match(groupWorktrees, /Bot 绑定的 Agent 配置不存在或已不可访问/);
  assert.match(groupWorktrees, /SELECT agent_id FROM weacon_agents WHERE agent_id = \? AND owner_sso_id = \?/);
  assert.match(groupWorktrees, /Bot 配置的 DevBox 不存在或已不可访问/);
  assert.match(groupWorktrees, /row\.status !== 'ready' && row\.status !== 'ready_with_warnings'/);
  assert.match(store, /claimGroupProvisioningMessages[\s\S]*status = 'provisioning'/);
  assert.match(store, /bot_id IN \(\$\{placeholders\}\)/);
  assert.doesNotMatch(store.match(/claimGroupProvisioningMessages[\s\S]*?return rows;/)?.[0] ?? '', /action_id IS NOT NULL/);
  assert.doesNotMatch(store.match(/claimGroupProvisioningMessages[\s\S]*?return rows;/)?.[0] ?? '', /earlier\.conversation_id/);
  assert.match(store, /claimQueuedBotMessages[\s\S]*EXISTS \([\s\S]*weacon_user_bot_group_worktrees[\s\S]*OR \([\s\S]*active\.conversation_id = m\.conversation_id/);
  assert.match(store, /recoverStaleBotTurns[\s\S]*关联 Task 已删除[\s\S]*LEFT JOIN weacon_tasks[\s\S]*LEFT JOIN weacon_task_chats[\s\S]*settleBotTurn/);
  assert.match(store, /row\.status === 'succeeded' \|\| row\.status === 'failed'/);
  assert.match(store, /activateProvisionedGroupMessage[\s\S]*status = 'queued'[\s\S]*status = 'provisioning'/);
  assert.match(store, /deferGroupProvisioningMessage[\s\S]*INTERVAL 5 SECOND/);
  assert.match(runtime, /recordIncomingBotMessage[\s\S]*runProvisioning\(state\)/);
  assert.match(runtime, /claimGroupProvisioningMessages[\s\S]*const batches = new Map[\s\S]*row\.bot_id[\s\S]*row\.feishu_chat_id[\s\S]*ensureGroupWorktree[\s\S]*batch\.map\(\(row\) => activateProvisionedGroupMessage/);
  assert.match(runtime, /if \(!readiness\.ready\)[\s\S]*if \(readiness\.recoverable\)[\s\S]*deferGroupProvisioningMessage/);
  assert.match(runtime, /ensureGroupWorktree[\s\S]*settleBotTurn\(row\.action_id, \{ error: detail \}\)/);
  assert.match(runtime, /row\.action_id[\s\S]*settleBotTurn[\s\S]*completeBotCommand/);
  assert.doesNotMatch(groupWorktrees, /getUserSettings|selectedTeamId/);
  assert.match(groupWorktrees, /resolveGroupTemplate\(input\.config, input\.config\.repositoryTemplateId\)/);
  assert.match(groupWorktrees, /const templateTeamId = template\.teamId/);
  assert.match(groupWorktrees, /repositoryTemplateId/);
  assert.match(groupWorktrees, /action_type = 'task-create'/);
  assert.match(groupWorktrees, /materializeTeamRepositoryConfigs/);
  assert.match(groupWorktrees, /template\.repos\.map\(\(repo\) => \(\{ name: repo\.name, gitPath: repo\.gitUrl \}\)\)/);
  assert.match(groupWorktrees, /JSON\.stringify\(\{ taskId, repos, managedConfigs \}\)/);
  assert.doesNotMatch(groupWorktrees, /featureId: String\(requirementId\)/);
  assert.match(groupWorktrees, /meegoLinkFromChatDescription/);
  assert.match(groupWorktrees, /getMeegoWorkItem/);
  assert.match(groupWorktrees, /loadMeegoSourceBestEffort/);
  assert.match(groupWorktrees, /Meego description auto-link skipped/);
  assert.match(groupWorktrees, /return null;/);
  assert.match(groupWorktrees, /connectGroupRequirementToMeego[\s\S]*loadMeegoUrl/);
  assert.match(groupWorktrees, /INSERT INTO weacon_requirement_meego_links/);
  assert.match(groupWorktrees, /if \(existing\)[\s\S]*attachMeegoSource/);
  assert.match(commands, /const COMMANDS:/);
  assert.match(commands, /name: 'connect-meego'/);
  assert.match(commands, /scopes: \['group'\]/);
  assert.match(commands, /executeBotCommand/);
  assert.match(commands, /name: 'help'/);
  assert.match(commands, /scopes: \['p2p', 'group'\]/);
  assert.match(commands, /usage: '\/help'/);
  assert.match(commands, /renderCommandHelp\(scope, services\.helpText\)/);
  assert.match(commands, /helpText\.trim\(\)/);
  assert.match(commands, /COMMANDS\.filter\(\(definition\) => definition\.scopes\.includes\(scope\)\)/);
  assert.match(dispatcher, /connectGroupRequirementToMeego/);
  assert.match(dispatcher, /parseBotCommand\(text, groupTurn \? 'group' : 'p2p'\)/);
  assert.match(dispatcher, /const groupTurn = row\.chat_type === 'group'/);
  assert.match(runtime, /allowGroupMentionsFromOthers/);
  assert.match(runtime, /includeRawEvent: true/);
  assert.match(runtime, /sender_id\?\.user_id/);
  assert.match(runtime, /senderEmailResolver/);
  assert.doesNotMatch(runtime, /resolveLarkUserByOpenId/);
  assert.match(runtime, /senderResolutionMessage/);
  assert.match(runtime, /senderResolutionError = '未找到对应的 Weacon 用户/);
  assert.doesNotMatch(larkConfig, /enabled:/);
  assert.match(larkConfig, /LARK_APP_ID and LARK_APP_SECRET are required/);
  assert.match(larkUsers, /user_id_type=user_id/);
  assert.doesNotMatch(larkUsers, /getLarkConfig/);
  assert.match(store, /sender_sso_id/);
  assert.match(store, /identity:\$\{input\.botId\}:\$\{input\.feishuMessageId\}/);
  assert.match(store, /input\.senderResolutionError[\s\S]*'error'/);
  assert.match(dispatcher, /buildObserverInquiryPrompt/);
  assert.match(dispatcher, /createChatCollaboration/);
  assert.match(dispatcher, /sourceOwnerSsoId: collaborationActor\.ssoId/);
  assert.match(dispatcher, /targetOwnerSsoId: config\.ownerSsoId/);
  assert.match(dispatcher, /const botSystemPrompt/);
  assert.match(dispatcher, /buildUserBotIdentitySystemPrompt\(config\.appId\)/);
  assert.match(dispatcher, /<user-bot-identity>/);
  assert.doesNotMatch(dispatcher, /<user-bot-initiator>/);
  assert.match(dispatcher, /const turnContext = await botTurnContext\(row, config\)/);
  assert.match(dispatcher, /turnContext,/);
  assert.match(dispatcher, /buildFeishuGroupSystemPrompt\(row\.feishu_chat_id\)/);
  assert.match(dispatcher, /<feishu-group-context>/);
  assert.match(dispatcher, /!persistedSessionId && groupTurn/);
  assert.match(dispatcher, /<feishu-current-request priority="core">/);
  assert.match(dispatcher, /buildFeishuCurrentRequestPrompt\(currentRequest\)/);
  assert.match(dispatcher, /<feishu-group-history relevance="optional">/);
  assert.match(dispatcher, /buildFeishuGroupHistoryPrompt\(groupHistory\.text\)/);
  assert.match(dispatcher, /不得从历史消息继承任务/);
  assert.match(migration, /UNIQUE KEY `uniq_requirements_team_feishu_chat`/);
  assert.match(migration, /UNIQUE KEY `uniq_user_bot_group_worktree`/);
  assert.match(dispatcher, /<feishu-group-history relevance="optional">/);
  assert.match(dispatcher, /groupTurn \? null : conversation\.current_chat_id/);
  assert.match(dispatcher, /TASK_PENDING_STATUSES = new Set\(\['creating', 'preparing'\]\)/);
  assert.match(dispatcher, /row\.age_seconds >= TASK_INITIALIZATION_WAIT_SECONDS[\s\S]*Task 初始化超过 30 分钟/);
  assert.match(dispatcher, /error instanceof TaskPendingError[\s\S]*deferBotMessage\(row\.id, message\)/);
  assert.match(store, /TIMESTAMPDIFF\(SECOND, m\.created_at, CURRENT_TIMESTAMP\(3\)\) AS age_seconds/);
  assert.match(runtime, /claimQueuedBotMessages\(\[\.\.\.state\.channels\.keys\(\)\], state\.holderId\)/);
  assert.match(runtime, /claimBotOutbox\(\[\.\.\.state\.outboundClients\.keys\(\)\]\)/);
  assert.match(runtime, /claimGroupProvisioningMessages\(\[\.\.\.state\.channels\.keys\(\)\], state\.holderId\)/);
  assert.doesNotMatch(runtime, /processNotifyFormCardUpdates\(botIds, state\.holderId/);
  assert.match(runtime, /processNotifyWebhooks\(botIds, async/);
  assert.match(store, /connection\.holder_id = \? AND connection\.status = 'connected'/);
  assert.match(store, /m\.bot_id IN \(\$\{placeholders\}\)/);
  assert.match(store, /o\.bot_id IN \(\$\{placeholders\}\)/);
  assert.doesNotMatch(runtime, /pendingConnections[\s\S]{0,120}\.slice\(0, 10\)/);
  assert.match(store, /deferBotMessage[\s\S]*status = 'queued'[\s\S]*lease_expires_at = DATE_ADD/);
  assert.match(requirements, /requiredAppEvents:[\s\S]*im\.chat\.member\.bot\.added_v1/);
});

test('group worktree setup uses one durable card through repo, automation, and ready stages', async () => {
  const [migration, groupWorktrees, store, setupCard, runtime, cards, callback] = await Promise.all([
    read('module/rds/migrations/025_user_agent_configs_and_bot_workflows.sql'),
    read('module/user-bot-gateway/group-worktrees.ts'),
    read('module/user-bot-gateway/store.ts'),
    read('module/user-bot-gateway/worktree-setup-card.ts'),
    read('module/user-bot-gateway/runtime.ts'),
    read('module/user-bot-gateway/cards.ts'),
    read('app/api/callback/route.ts'),
  ]);
  assert.match(migration, /ADD COLUMN `card_kind`/);
  assert.match(migration, /ADD COLUMN `target_task_id`/);
  assert.match(migration, /ADD COLUMN `target_action_id`/);
  assert.match(migration, /ADD COLUMN `setup_stage_rank`/);
  assert.match(migration, /UNIQUE KEY `uk_user_bot_outbox_worktree_task`/);
  assert.match(groupWorktrees, /insertGroupWorktreeSetupCard\(transaction/);
  const worker = await read('module/user-bot-gateway/group-initialization-worker.ts');
  const initializationStore = await read('module/user-bot-gateway/group-initialization-store.ts');
  const initializationActions = await read('module/user-bot-gateway/group-initialization-actions.ts');
  assert.match(worker, /updateGroupWorktreeSetupCard\(task.task_id, 'failed'/);
  assert.match(store, /card_kind: 'turn' \| 'worktree_setup' \| 'group_archive'/);
  assert.match(store, /task\.worktree_status AS target_worktree_status/);
  assert.match(setupCard, /worktree:\$\{input\.botId\}:\$\{input\.taskId\}/);
  assert.match(setupCard, /stage === 'worktree-done'/);
  assert.match(setupCard, /stage === 'setup-step-finished'/);
  assert.match(setupCard, /stage === 'done'[\s\S]*Worktree Ready/);
  assert.match(initializationStore, /pending_content_encrypted = IF\(status = 'sending'/);
  assert.match(initializationStore, /content_encrypted = IF\(status = 'sending', content_encrypted/);
  assert.match(setupCard, /FOR UPDATE/);
  assert.match(setupCard, /nextRank < currentRank/);
  assert.match(setupCard, /row\.card_state === 'conclusion' \|\| row\.card_state === 'error'/);
  assert.match(setupCard, /options\.actionType === 'task-automation-retry'/);
  assert.match(setupCard, /options\.actionType === 'task-create' && row\.card_state === 'error'/);
  assert.match(setupCard, /retryGroupWorktreeSetup/);
  assert.match(initializationActions, /owner_open_id !== input\.operatorOpenId/);
  assert.match(worker, /groupRetryKind\(task\)/);
  assert.match(worker, /retry: true/);
  assert.match(callback, /updateGroupWorktreeSetupCard\(taskId, body\.type/);
  assert.match(callback, /actionId: body\.actionId/);
  assert.match(runtime, /row\.card_kind === 'worktree_setup'/);
  assert.match(runtime, /receive_id_type: row\.receive_id_type/);
  assert.match(runtime, /outbound\.client\.im\.v1\.message\.patch/);
  assert.match(runtime, /action === 'retry_group_worktree'/);
  assert.match(runtime, /retryGroupWorktreeSetup/);
  assert.match(runtime, /groupInitializationCardProps\(row.id, outbound.config\)/);
  assert.match(cards, /function buildUserBotWorktreeCard|export function buildUserBotWorktreeCard/);
  assert.match(cards, /Worktree Ready/);
  assert.match(cards, /action: 'retry_group_worktree'/);
  assert.match(cards, /failed && input\.retryable === true/);
  assert.match(cards, /重新初始化/);
});

test('worktree and help cards share labeled actions without configurable resume prompts', async () => {
	const [migration, helpMigration, route, helpRoute, openUrlRoute, links, registry, groupCard, actionEditor, setupCard, cards, runtime, action, store, dispatcher, botsView, botConfigCards] = await Promise.all([
		read('module/rds/migrations/043_notify_form_card_updates.sql'),
		read('module/rds/migrations/044_user_bot_help_card_actions.sql'),
    read('app/api/user/bots/[botId]/worktree-config/route.ts'),
    read('app/api/user/bots/[botId]/help-config/route.ts'),
    read('app/api/user-bot/card-action/open-url/route.ts'),
    read('module/user-bot-gateway/card-action-links.ts'),
    Promise.all([read('module/user-bots/registry.ts'), read('module/user-bots/configuration.ts')]).then((parts) => parts.join('\n')),
    read('app/components/UserBotGroupConfigCard.tsx'),
    read('app/components/UserBotCardActionEditor.tsx'),
    read('module/user-bot-gateway/worktree-setup-card.ts'),
    read('module/user-bot-gateway/cards.ts'),
    read('module/user-bot-gateway/runtime.ts'),
    read('module/user-bot-gateway/worktree-welcome-actions.ts'),
    read('module/user-bot-gateway/store.ts'),
    read('module/user-bot-gateway/dispatcher.ts'),
    read('app/bots-view.tsx'),
    read('app/components/BotConfigCards.tsx'),
  ]);
  assert.match(migration, /worktree_welcome_text/);
  assert.match(migration, /worktree_welcome_actions_json/);
  assert.match(migration, /weacon_user_bot_worktree_welcome_invocations/);
  assert.match(route, /parseWorktreeWelcomeActions/);
  assert.match(route, /hasOwnProperty\.call\(body, 'worktreeWelcomeText'\)/);
  assert.match(registry, /input\.worktreeWelcomeText \?\? row\.worktree_welcome_text/);
  assert.match(registry, /worktree_welcome_actions_json = \?/);
  assert.match(groupCard, /欢迎语自定义配置/);
  assert.match(groupCard, /UserBotCardActionEditor/);
  assert.match(actionEditor, /value: 'new_chat'/);
  assert.doesNotMatch(actionEditor, /value: 'prompt'/);
  assert.match(cards, /content: action\.label/);
  assert.match(setupCard, /SELECT[\s\S]*worktree_welcome_text[\s\S]*worktree_welcome_actions_json/);
  assert.match(cards, /start_worktree_welcome_chat/);
  assert.match(runtime, /row\.worktree_welcome_text\.trim\(\)/);
  assert.match(runtime, /action === 'start_worktree_welcome_chat'/);
  assert.match(action, /action\.type !== 'new_chat'/);
  assert.match(action, /feishuParentMessageId: null/);
  assert.match(action, /allowCommands: false/);
  assert.match(store, /input\.allowCommands !== false/);
  assert.doesNotMatch(action, /continueWorktreeWelcomeChat|action\.type !== 'prompt'/);
  assert.match(action, /INSERT IGNORE INTO weacon_user_bot_worktree_welcome_invocations/);
  assert.match(action, /weacon_user_bot_worktree_welcome_cooldowns/);
  assert.match(action, /INTERVAL 10 SECOND/);
  assert.match(action, /card-action:\$\{triggerId\}/);
  assert.match(runtime, /操作太频繁，请 10 秒后重试/);
  assert.match(action, /replyToMessageId: input\.messageId/);
  assert.match(store, /input\.replyToMessageId \?\? input\.feishuMessageId/);
  assert.match(dispatcher, /row\.routing_intent === 'new_chat'/);
  assert.match(dispatcher, /resume: Boolean\(persistedSessionId\)/);
  assert.doesNotMatch(action, /answerNotifyFormInteraction|resume: true/);
  assert.match(helpMigration, /help_actions_json/);
  assert.match(helpMigration, /routing_intent/);
  assert.match(helpMigration, /card_action_conversation_kind/);
  assert.match(helpRoute, /parseWorktreeWelcomeActions/);
  assert.match(registry, /help_actions_json = \?/);
  assert.match(botsView, /BotHelpConfigCard value=\{helpText\} actions=\{helpActions\}/);
  assert.match(botConfigCards, /UserBotCardActionEditor value=\{props\.actions\}/);
  assert.match(cards, /buildUserBotHelpCard/);
  assert.match(store, /options\.helpActions \? 'help' : 'turn'/);
  assert.match(action, /authorizedOperator/);
  assert.match(action, /allowCrossTeamGroupMentions/);
  assert.match(action, /startHelpChat/);
  assert.match(action, /runHelpAction/);
  assert.match(action, /feishuMessageId: `card-action:\$\{input\.eventId\}`/);
  assert.match(action, /INSERT IGNORE INTO weacon_user_bot_worktree_welcome_invocations/);
  assert.match(action, /eventId: input\.eventId/);
  assert.match(runtime, /action === 'start_user_bot_help_chat'/);
  assert.match(runtime, /parseCardActionIndex\(event\.action\.value\)/);
  assert.match(runtime, /createUserBotCardActionUrl/);
  assert.match(cards, /behaviors: \[\{ type: 'open_url'/);
  assert.match(openUrlRoute, /resolveUserBotCardActionUrl/);
  assert.match(links, /resolveRequirementForTask/);
  assert.match(links, /weacon-user-bot-card-action/);
  assert.match(action, /cardActionConversationKind: 'new_chat'/);
  assert.match(store, /card_action_operator_open_id/);
  assert.match(cards, /由 <at id=\$\{input\.cardActionOperatorOpenId\}><\/at> 发起的/);
  assert.match(cards, /'新建' : '续聊'/);
  assert.match(runtime, /cardActionOperatorOpenId: row\.card_action_operator_open_id/);
});

test('group /archive uses one durable interactive card and the existing archive job runtime', async () => {
  const [commands, store, dispatcher, archiveCard, runtime, cards, archiveRegistry] = await Promise.all([
    read('module/user-bot-gateway/commands.ts'),
    read('module/user-bot-gateway/store.ts'),
    read('module/user-bot-gateway/dispatcher.ts'),
    read('module/user-bot-gateway/group-archive-card.ts'),
    read('module/user-bot-gateway/runtime.ts'),
    read('module/user-bot-gateway/cards.ts'),
    read('module/task-archive/registry.ts'),
  ]);
  assert.match(commands, /name: 'archive'[\s\S]*scopes: \['group'\][\s\S]*usage: '\/archive'/);
  assert.match(store, /command\?\.name === 'archive'[\s\S]*'group_archive'[\s\S]*stage: 'searching'/);
  assert.match(dispatcher, /prepareGroupArchiveCard/);
  assert.match(archiveCard, /requirement\.feishu_chat_id = \?/);
  assert.match(archiveCard, /if \(!outbox\.sent_message_id\) return false/);
  assert.match(archiveCard, /LEFT JOIN weacon_agents/);
  assert.match(archiveCard, /agent\.device_type = 'devbox' OR agent\.agent_id IS NULL/);
  assert.doesNotMatch(archiveCard, /WHERE task\.owner_sso_id = \?/);
  assert.match(archiveCard, /tasksByOwner/);
  assert.match(archiveCard, /jobIds/);
  assert.match(archiveCard, /jobsByOwner/);
  assert.match(archiveCard, /allTerminal/);
  assert.match(archiveCard, /enqueueTaskArchiveJob/);
  assert.match(archiveCard, /FOR UPDATE/);
  assert.match(archiveCard, /enqueueTaskArchiveJobInTransaction/);
  assert.match(archiveCard, /waitForCard: true/);
  assert.match(archiveCard, /row\.status !== 'waiting_result'/);
  assert.match(archiveCard, /releaseTaskArchiveJobAfterCard/);
  assert.match(archiveCard, /stage: 'archiving'/);
  assert.match(archiveCard, /refreshGroupArchiveCards/);
  assert.match(runtime, /channel\.on\('cardAction'/);
  assert.match(runtime, /confirmGroupArchive/);
  assert.match(runtime, /refreshGroupArchiveCards/);
  assert.match(runtime, /group archive card refresh failed/);
  assert.match(runtime, /outbound\.client\.im\.v1\.message\.patch/);
  assert.match(cards, /action: 'confirm_group_archive'/);
  assert.match(cards, /type: 'danger'/);
  assert.match(cards, /归档中/);
  assert.match(cards, /input\.stage === 'ready'/);
  assert.match(cards, /inlineMarkdown/);
  assert.match(archiveRegistry, /status = 'waiting_card'[\s\S]*INTERVAL 15 MINUTE/);
  assert.match(archiveRegistry, /SET archive_job_id = NULL[\s\S]*status = 'failed'/);
});

test('user Bot AskUserQuestion keeps one durable interactive turn card', async () => {
  const [callback, store, cards, runtime, interaction, migration, schema] = await Promise.all([
    read('app/api/callback/route.ts'),
    read('module/user-bot-gateway/store.ts'),
    read('module/user-bot-gateway/cards.ts'),
    read('module/user-bot-gateway/runtime.ts'),
    read('module/user-bot-gateway/ask-user-question.ts'),
    read('module/rds/migrations/041_user_bot_ask_user_question.sql'),
    read('module/rds/schema.ts'),
  ]);
  assert.match(callback, /beginBotTurnInteraction\(\{/);
  assert.doesNotMatch(callback, /Bot 私聊暂不支持 AskUserQuestion/);
  assert.match(store, /card_state = 'awaiting_user'/);
  assert.match(store, /interaction_operator_open_id = \?/);
  assert.match(cards, /name: 'submit_user_bot_answers'/);
  assert.match(cards, /form_action_type: 'submit'/);
  assert.match(runtime, /action === 'submit_user_bot_answers'/);
  assert.match(runtime, /answerUserBotInteraction/);
  assert.match(interaction, /operator_open_id !== input\.operatorOpenId/);
  assert.match(interaction, /operation: 'answer-interaction'/);
  assert.match(interaction, /interaction_status = 'queued'/);
  assert.match(interaction, /processUserBotInteractions/);
  assert.match(interaction, /interaction_status = 'dispatch_unknown'/);
  assert.match(interaction, /getOwnedActionResult/);
  assert.match(interaction, /interaction_submission_action_id = \?/);
  assert.match(runtime, /Number\(row\?\.version\) >= 45/);
  assert.ok(schema.includes(`EXPECTED_VERSION = '${currentSchema.version}'`));
  assert.match(migration, /interaction_request_id. VARCHAR\(128\)/i);
  assert.match(runtime, /channel\.send\(event\.operator\.openId/);
  assert.match(cards, /boundedPlainText/);
  assert.match(migration, /interaction_request_id/);
});

test('agent notify form is group-actionable, durable, and can resume or create a chat', async () => {
  const notifier = await read('module/bot/agent-notifier.ts');
  const form = await read('module/bot/notify-form.ts');
  const interactions = await read('module/user-bot-gateway/notify-form-interactions.ts');
  const webhooks = await read('module/user-bot-gateway/notify-webhook.ts');
  const runtime = await read('module/user-bot-gateway/runtime.ts');
  const migration = await read('module/rds/migrations/042_agent_notify_form_interactions.sql');
  const cardUpdateMigration = await read('module/rds/migrations/043_notify_form_card_updates.sql');
  const conversationMigration = await read('module/rds/migrations/045_notify_form_conversation_kind.sql');
  assert.match(notifier, /getInteractiveChatContext\(agent\.owner_sso_id, chatId\)/);
  assert.match(notifier, /context\.task\.agent_id !== agent\.agent_id/);
  assert.match(form, /submit_weacon_notify_form/);
  assert.match(form, /conversationKind: 'resume_chat' \| 'new_chat'/);
  assert.match(form, /conversationKind !== 'resume_chat' && conversationKind !== 'new_chat'/);
  assert.match(form, /renderNotifyFormPrompt\(schema: NotifyFormSchema, answers: Record<string, NotifyFormAnswer>, actionKey\?: string\)/);
  assert.match(form, /required: false/);
  assert.doesNotMatch(form, /required: field\.required/);
  assert.match(form, /rendered\.trim\(\)\.slice\(0, 4000\) \|\| '用户提交了表单。'/);
  assert.doesNotMatch(form, /at most one submit_prompt/);
  assert.match(interactions, /submission_action_key/);
  assert.match(interactions, /submitAction\.conversationKind === 'new_chat'/);
  assert.match(interactions, /createChat\(\{ chatId: dispatchedChatId/);
  assert.match(interactions, /clearMissingChatSession\(dispatchedChatId, sessionId\)/);
  assert.match(interactions, /deleteChatById\(dispatchedChatId\)/);
  assert.match(conversationMigration, /submission_action_key/);
  assert.match(conversationMigration, /dispatched_chat_id/);
  assert.match(runtime, /actionIdentity: notifyFormAction, rawEvent: event\.raw/);
  assert.match(form, /prompt template placeholder is invalid/);
  assert.match(form, /type: 'open_url'/);
  assert.match(form, /behaviors: \[\{ type: 'open_url', default_url: action\.url \}\]/);
  assert.match(form, /URL must be HTTPS without credentials/);
  assert.match(form, /type: 'webhook'/);
  assert.match(runtime, /enqueueNotifyWebhook/);
  assert.match(runtime, /processNotifyWebhooks/);
  assert.match(webhooks, /status IN \('delivering','updating_card'\)/);
  assert.match(webhooks, /WHEN completed_at IS NULL THEN 'delivered'/);
  assert.match(webhooks, /ELSE 'failed'/);
  assert.match(interactions, /submission_action_id/);
  assert.match(interactions, /const provider = row\.provider;[\s\S]*providerAction\(provider\)/);
  assert.match(interactions, /dispatch_unknown/);
  assert.match(interactions, /acceptedByAgent[\s\S]*status = 'dispatch_unknown'/);
  assert.match(interactions, /expires_at > CURRENT_TIMESTAMP\(3\)/);
  assert.match(runtime, /enqueueNotifyFormChat/);
  assert.doesNotMatch(runtime, /active\.channel\.updateCard\(messageId, buildNotifyFormSubmittedCard\(\)\)/);
  assert.match(interactions, /recordIncomingBotMessage\(\{/);
  assert.match(interactions, /replyToMessageId: input\.messageId/);
  assert.match(interactions, /targetChatId: submitAction\.conversationKind === 'resume_chat' \? row\.chat_id : null/);
  assert.match(interactions, /cardActionConversationKind: submitAction\.conversationKind/);
  assert.match(migration, /CREATE TABLE IF NOT EXISTS `weacon_notify_form_interactions`/);
  assert.match(cardUpdateMigration, /card_update_status/);
  assert.match(interactions, /processNotifyFormCardUpdates/);
  assert.match(interactions, /card_update_status = 'done'/);
  assert.doesNotMatch(interactions, /operator_open_id !== input\.operatorOpenId/);
  assert.match(interactions, /idempotencyKey: `notify-form-\$\{row\.interaction_id\}`/);
  assert.ok(interactions.indexOf('await announceDispatch') < interactions.indexOf("SET card_update_status = 'done'"));
  assert.match(runtime, /void runOutbox\(state\);[\s\S]*void runInbox\(state\)/);
});

test('user Bot image and rich-text messages become durable Agent chat resources', async () => {
	const [attachments, runtime, store, dispatcher, resources, requirements] = await Promise.all([
		read('module/user-bot-gateway/attachments.ts'),
		read('module/user-bot-gateway/runtime.ts'),
		read('module/user-bot-gateway/store.ts'),
		read('module/user-bot-gateway/dispatcher.ts'),
		read('module/tasks/resources.ts'),
		read('module/user-bots/open-platform-requirements.ts'),
	]);
	assert.match(runtime, /message\.rawContentType === 'post'/);
	assert.match(runtime, /message\.rawContentType === 'image'/);
	assert.match(runtime, /messageAttachmentRefs\(message\)/);
	assert.match(runtime, /messageResource\.get/);
	assert.match(runtime, /parseQuotedMessage\(item, detail\.items, active\.config\.appId, overrides\.get\(messageId\)\)/);
	assert.doesNotMatch(runtime, /historical attachment unavailable/);
	assert.match(dispatcher, /selectRequestAttachmentRefs\([\s\S]*referencedMessage\?\.attachments/);
	assert.match(dispatcher, /downloadAttachments\(currentAttachmentRefs, 'current'\)[\s\S]*downloadAttachments\(quotedAttachmentRefs, 'quoted'\)/);
	assert.doesNotMatch(dispatcher, /groupHistory\.attachments/);
	assert.doesNotMatch(dispatcher, /historyAttachmentRefs/);
	assert.match(runtime, /return \{ text: parsed\.line, attachments: parsed\.attachments \}/);
	assert.match(runtime, /下载消息附件/);
	assert.match(runtime, /响应详情/);
	assert.match(store, /supportedMessage[\s\S]*input\.messageType === 'post'/);
	assert.match(store, /hasAttachments/);
	assert.match(attachments, /STORED_MESSAGE_PREFIX/);
	assert.match(attachments, /CHAT_RESOURCE_MAX_BYTES/);
	assert.match(dispatcher, /uploadChatResourceBytes/);
	assert.match(dispatcher, /resources: resources\.map/);
	assert.match(dispatcher, /attachment_count: resources\.length/);
	assert.match(dispatcher, /markResourcesUsed/);
	assert.match(resources, /export async function uploadChatResourceBytes/);
	assert.match(requirements, /requiredTenantScopes:[\s\S]*'im:resource'/);
	assert.match(requirements, /requiredTenantScopes:[\s\S]*'contact:user\.employee_id:readonly'/);
});

test('user Bot selects only current and directly quoted images with current-message priority', () => {
	const ref = (messageId, fileKey) => ({ messageId, fileKey, type: 'image' });
	const selected = selectRequestAttachmentRefs(
		[ref('current', '1'), ref('current', '1'), ref('current', '2')],
		[ref('current', '2'), ref('quoted', '1'), ref('quoted', '2'), ref('quoted', '3')],
	);
	assert.deepEqual(selected.current, [ref('current', '1'), ref('current', '2')]);
	assert.deepEqual(selected.quoted, [ref('quoted', '1'), ref('quoted', '2')]);

	const currentFillsLimit = selectRequestAttachmentRefs(
		[ref('current', '1'), ref('current', '2'), ref('current', '3'), ref('current', '4')],
		[ref('quoted', '1')],
	);
	assert.equal(currentFillsLimit.quoted.length, 0);
	assert.deepEqual(selectRequestAttachmentRefs([ref('current', '1')], [ref('quoted', '1')], -1), {
		current: [], quoted: [],
	});
});

test('user Bot history accepts only real image messages and deduplicates post payloads', () => {
	const interactive = parseGroupHistoryItem({
		message_id: 'om_card',
		msg_type: 'interactive',
		body: { content: JSON.stringify({ image_key: 'img_placeholder', text: '处理中' }) },
	});
	assert.deepEqual(interactive.attachments, []);

	const postPayload = JSON.stringify({ content: [[
		{ tag: 'text', text: '截图' },
		{ tag: 'img', image_key: 'img_real' },
		{ tag: 'img', image_key: 'img_real' },
	]] });
	const post = parseGroupHistoryItem({
		message_id: 'om_post',
		msg_type: 'post',
		body: { content: postPayload, content_v2: postPayload },
	});
	assert.deepEqual(post.attachments, [{ messageId: 'om_post', fileKey: 'img_real', type: 'image' }]);
	assert.equal(post.line.match(/截图/g)?.length, 1);
});

test('user Bot group history restores Weacon cards and excludes messages after the triggering mention', () => {
	const restored = parseGroupHistoryItem({
		message_id: 'om_weacon',
		create_time: '200',
		msg_type: 'interactive',
		sender: { id: 'bot' },
		body: { content: JSON.stringify({ text: '请升级至最新版本客户端，以查看内容' }) },
	}, { content: '平台保存的原始结论', cardState: 'conclusion' });
	assert.equal(restored.line, '[200] bot [Weacon · 处理完成]: 平台保存的原始结论');

	const prior = priorGroupHistoryItems([
		{ message_id: 'later', create_time: '301' },
		{ message_id: 'trigger', create_time: '300' },
		{ message_id: 'earlier', create_time: '299' },
	], 'trigger');
	assert.deepEqual(prior.map((item) => item.message_id), ['earlier']);

	const delayedPrior = priorGroupHistoryItems([
		{ message_id: 'much-later', create_time: '900' },
		{ message_id: 'still-earlier', create_time: '299' },
	], 'trigger-no-longer-on-page', '300');
	assert.deepEqual(delayedPrior.map((item) => item.message_id), ['still-earlier']);

	const longRestored = parseGroupHistoryItem({
		message_id: 'om_long',
		msg_type: 'interactive',
	}, { content: '长'.repeat(20_000), cardState: 'conclusion' });
	assert.ok(Buffer.byteLength(longRestored.line, 'utf8') < GROUP_HISTORY_ITEM_MAX_BYTES + 100);
	assert.match(longRestored.line, /本条 Weacon 回复过长/);

	const bounded = boundedGroupHistoryText(Array.from({ length: 10 }, (_, index) => `${index}:${'x'.repeat(8_000)}`));
	assert.ok(Buffer.byteLength(bounded, 'utf8') <= GROUP_HISTORY_TOTAL_MAX_BYTES);
	assert.match(bounded, /较早群聊消息因上下文上限已省略/);
	assert.match(bounded, /9:/);
	assert.doesNotMatch(bounded, /0:/);
});

test('user Bot history mapping is scoped, indexed, batched, and best-effort', async () => {
	const [migration, store, runtime] = await Promise.all([
		read('module/rds/migrations/025_user_agent_configs_and_bot_workflows.sql'),
		read('module/user-bot-gateway/store.ts'),
		read('module/user-bot-gateway/runtime.ts'),
	]);
	assert.match(migration, /`bot_id`,`feishu_chat_id`,`sent_message_id`/);
	assert.match(migration, /ADD COLUMN `feishu_create_time`/);
	assert.match(store, /loadBotSentMessageContents/);
	assert.match(store, /bot_id = \? AND feishu_chat_id = \?[\s\S]*sent_message_id IN[\s\S]*terminal_message_id IN/);
	assert.match(runtime, /interactiveMessageIds[\s\S]*loadBotSentMessageContents/);
	assert.match(runtime, /platform history mapping unavailable/);
});

test('quoted user Bot cards resume the referenced session for every accepted group sender and strengthen quoted context', async () => {
	const [migration, store, runtime, dispatcher, cards] = await Promise.all([
		read('module/rds/migrations/036_user_bot_quoted_messages.sql'),
		read('module/user-bot-gateway/store.ts'),
		read('module/user-bot-gateway/runtime.ts'),
		read('module/user-bot-gateway/dispatcher.ts'),
		read('module/user-bot-gateway/cards.ts'),
	]);
	assert.match(migration, /feishu_parent_message_id/);
	assert.match(migration, /resumed_from_chat_id/);
	assert.match(runtime, /feishuParentMessageId: message\.replyToMessageId \|\| null/);
	assert.match(runtime, /im\.v1\.message\.get/);
	assert.match(store, /resolveReferencedBotTurn/);
	assert.match(store, /outbox\.bot_id = \? AND outbox\.feishu_chat_id = \?[\s\S]*outbox\.sent_message_id = \? OR outbox\.terminal_message_id = \?/);
	const resolver = store.slice(store.indexOf('export async function resolveReferencedBotTurn'), store.indexOf('export async function getBotConversation'));
	assert.doesNotMatch(resolver, /card_state = 'conclusion'|message\.status = 'succeeded'/);
	const referencedTurn = { taskId: 'task-1', provider: 'claude-code' };
	const referencedChat = { owner_sso_id: 'owner-sso', task_id: 'task-1', provider: 'claude-code', session_id: 'session-1' };
	assert.deepEqual(decideBotReplyRouting({
		collaborationActor: { kind: 'user', ssoId: 'user-b-sso' }, referencedTurn, referencedChat,
		ownerSsoId: 'owner-sso', taskId: 'task-1', provider: 'claude-code',
	}), { resumeReferencedChat: true, createCollaboration: false });
	assert.deepEqual(decideBotReplyRouting({
		collaborationActor: null, referencedTurn, referencedChat,
		ownerSsoId: 'owner-sso', taskId: 'task-1', provider: 'claude-code',
	}), { resumeReferencedChat: true, createCollaboration: false });
	assert.deepEqual(decideBotReplyRouting({
		collaborationActor: { kind: 'user', ssoId: 'user-b-sso' }, referencedTurn,
		referencedChat: { ...referencedChat, session_id: null },
		ownerSsoId: 'owner-sso', taskId: 'task-1', provider: 'claude-code',
	}), { resumeReferencedChat: false, createCollaboration: true });
	for (const invalidChat of [
		{ ...referencedChat, owner_sso_id: 'different-owner' },
		{ ...referencedChat, task_id: 'different-task' },
		{ ...referencedChat, provider: 'codex' },
	]) {
		assert.deepEqual(decideBotReplyRouting({
			collaborationActor: { kind: 'user', ssoId: 'user-b-sso' }, referencedTurn, referencedChat: invalidChat,
			ownerSsoId: 'owner-sso', taskId: 'task-1', provider: 'claude-code',
		}), { resumeReferencedChat: false, createCollaboration: true });
	}
	assert.match(dispatcher, /replyRouting\.resumeReferencedChat/);
	assert.match(dispatcher, /collaborationActor\?\.kind === 'user' && replyRouting\.createCollaboration/);
	assert.match(dispatcher, /enqueueChatMessage/);
	assert.match(dispatcher, /origin: 'user-bot'/);
	assert.match(dispatcher, /actionId,/);
	assert.match(dispatcher, /drainChatMessageQueue\(resolvedChatId\)/);
	assert.match(store, /status = 'queued_chat'/);
	assert.match(store, /markQueuedBotTurnRunning[\s\S]*UPDATE weacon_chat_message_queue[\s\S]*status = 'running'[\s\S]*FOR UPDATE/);
	assert.match(store, /listQueuedBotChatIds/);
	assert.match(store, /queued\.last_error NOT LIKE 'active-turn:%'[\s\S]*agent\.active_chats/);
	assert.match(store, /cancelledQueuedTurns[\s\S]*queued\.status = 'cancelled'[\s\S]*settleBotTurn/);
	assert.match(runtime, /listQueuedBotChatIds[\s\S]*drainChatMessageQueue/);
	assert.match(dispatcher, /<feishu-quoted-message relevance="required">/);
	assert.match(dispatcher, /需要在理解需求和实现过程中明确参考这段内容/);
	assert.match(dispatcher, /本轮未在缺少引用上下文的情况下执行/);
	assert.match(cards, /已加入队列/);
	assert.match(cards, /等待续聊原有对话/);
	assert.match(cards, /正在续聊原有对话/);
	assert.match(cards, /本轮已续聊原有对话/);
	assert.match(cards, /续聊原有对话失败/);
});

test('user Bot attachment mapping helpers support best-effort and strict failure policies', async () => {
	const failures = [];
	const results = await bestEffortMap(['first', 'broken', 'last'], async (item) => {
		if (item === 'broken') throw new Error('HTTP 400');
		return `${item}-ok`;
	}, (item, error) => failures.push([item, error.message]));
	assert.deepEqual(results, ['first-ok', 'last-ok']);
	assert.deepEqual(failures, [['broken', 'HTTP 400']]);
	await assert.rejects(
		strictMap(['current'], async () => { throw new Error('current attachment failed'); }),
		/current attachment failed/,
	);
});

test('user Bot help replies omit an invalid empty-url button', async () => {
  const cards = await read('module/user-bot-gateway/cards.ts');
  assert.match(cards, /input\.platformUrl \? \[buildPlatformLink/);
  assert.match(cards, /buildPlatformActionFooter\(actions\)/);
  assert.match(cards, /elements,/);
});

test('user Bot chats reuse AI title generation with a Bot prefix', async () => {
  const [dispatcher, store, generator] = await Promise.all([
    read('module/user-bot-gateway/dispatcher.ts'),
    read('module/user-bot-gateway/store.ts'),
    read('module/tasks/chat-title.ts'),
  ]);
  assert.match(store, /title: string \| null/);
  assert.match(store, /VALUES \(\?, \?, \?, \?, 'task-chat', \?, 'initial_query', 'in_progress'\)/);
  assert.match(dispatcher, /beginChatTitleGeneration\(resolvedChatId, initialTitle, titleActionId\)/);
  assert.match(dispatcher, /void generateChatTitle\(\{[\s\S]*prefix: 'Bot'/);
  assert.match(dispatcher, /const initialTitle = `Bot \$\{/);
  assert.match(dispatcher, /pendingTitleGeneration && !titleGenerationLaunched[\s\S]*failChatTitleGeneration/);
  assert.match(generator, /normalizeChatTitle\(`\$\{input\.prefix\.trim\(\)\} \$\{generatedTitle\}`\)/);
});

test('user Bot group collaboration is opt-in and keeps worktree settings nested', async () => {
  const [migration, crossTeamMigration, registry, route, view, groupCard, dispatcher] = await Promise.all([
    read('module/rds/migrations/021_user_bot_prompts_and_group_collaboration.sql'),
    read('module/rds/migrations/022_user_bot_cross_team_mentions.sql'),
    Promise.all([read('module/user-bots/registry.ts'), read('module/user-bots/configuration.ts')]).then((parts) => parts.join('\n')),
    read('app/api/user/bots/[botId]/worktree-config/route.ts'),
    read('app/bots-view.tsx'),
    read('app/components/UserBotGroupConfigCard.tsx'),
    read('module/user-bot-gateway/dispatcher.ts'),
  ]);
  assert.match(migration, /allow_group_mentions_from_others[^\n]*NOT NULL DEFAULT 0/);
  assert.match(migration, /ADD COLUMN `sender_sso_id`/);
  assert.match(crossTeamMigration, /allow_cross_team_group_mentions[^\n]*NOT NULL DEFAULT 0/);
  assert.match(registry, /allow_group_mentions_from_others = \?/);
  assert.match(route, /body\.allowGroupMentionsFromOthers === true/);
  assert.match(view, /UserBotGroupConfigCard/);
  assert.match(await read('app/lib/useBotConfigDrafts.ts'), /if \(!switchedBot && groupFormDirty\) return/);
  assert.match(view, /onDirty=\{\(\) => setGroupFormDirty\(true\)\}/);
  assert.match(groupCard, /title="群聊配置"/);
  assert.match(groupCard, /label="允许当前团队成员 @ Bot"/);
  assert.match(groupCard, /label="允许其他团队成员 @ Bot"/);
  assert.match(groupCard, /disabled=\{disabled \|\| !groupMentionsEnabled\}/);
  assert.match(groupCard, /setFieldValue\('allowCrossTeamGroupMentions', false\)/);
  assert.match(groupCard, /<Title level=\{5\}>worktree 初始化配置<\/Title>/);
  assert.match(dispatcher, /config\.allowCrossTeamGroupMentions \|\| collaborationActor\.kind === 'app'/);
  assert.match(dispatcher, /if \(!config\.allowGroupMentionsFromOthers[\s\S]*\|\| !groupBinding\)/);
  assert.match(route, /allowGroupMentionsFromOthers && body\.allowCrossTeamGroupMentions === true/);
});

test('external Bots use the cross-team observer gate, isolated principals, and loop protection', async () => {
  assert.equal(externalAppMentionAllowed({ chatType: 'p2p', mentionedBot: true,
    allowGroupMentionsFromOthers: true, allowCrossTeamGroupMentions: true }), false);
  assert.equal(externalAppMentionAllowed({ chatType: 'group', mentionedBot: false,
    allowGroupMentionsFromOthers: true, allowCrossTeamGroupMentions: true }), false);
  assert.equal(externalAppMentionAllowed({ chatType: 'group', mentionedBot: true,
    allowGroupMentionsFromOthers: true, allowCrossTeamGroupMentions: false }), false);
  assert.equal(externalAppMentionAllowed({ chatType: 'group', mentionedBot: true,
    allowGroupMentionsFromOthers: true, allowCrossTeamGroupMentions: true }), true);

  const [migration, runtime, store, dispatcher, prompt, logs] = await Promise.all([
    read('module/rds/migrations/053_user_bot_external_app_senders.sql'),
    read('module/user-bot-gateway/runtime.ts'),
    read('module/user-bot-gateway/store.ts'),
    read('module/user-bot-gateway/dispatcher.ts'),
    read('module/tasks/collaboration-prompt.ts'),
    read('module/user-bot-gateway/logs.ts'),
  ]);
  assert.match(runtime, /resolveMessagePrincipal/);
  assert.match(runtime, /im\.v1\.message\.get/);
  assert.match(runtime, /eventType: 'loop_blocked'/);
  assert.match(runtime, /EXTERNAL_BOT_INGRESS_COOLDOWN_MS/);
  assert.match(store, /sender_kind, sender_external_id, sender_app_id, sender_open_bot_id/);
  assert.match(migration, /idx_user_bot_principal.*sender_kind.*sender_external_id/);
  assert.doesNotMatch(migration, /UNIQUE KEY `[^`]*user_bot_principal/);
  assert.match(dispatcher, /collaborationActor\?\.kind === 'user' && replyRouting\.createCollaboration/);
  assert.match(dispatcher, /actorSsoId: collaborationActor\?\.kind === 'app'[\s\S]*\? null/);
  assert.match(dispatcher, /const promptTrigger: PromptTrigger = collaborationActor\?\.kind === 'app' \? 'bot' : 'user'/);
  assert.match(prompt, /第三方飞书 Bot/);
  assert.match(logs, /sender_bot_id_hash/);
  assert.deepEqual(decideBotReplyRouting({
    collaborationActor: { kind: 'app' }, referencedTurn: null, referencedChat: null,
    ownerSsoId: 'owner', taskId: 'task', provider: 'codex',
  }), { resumeReferencedChat: false, createCollaboration: false });
});

test('user Bot recovery and connection errors are isolated instead of wedging the gateway', async () => {
  const [registry, store, runtime, dispatcher, schema, launcher] = await Promise.all([
    Promise.all([read('module/user-bots/registry.ts'), read('module/user-bots/configuration.ts')]).then((parts) => parts.join('\n')),
    read('module/user-bot-gateway/store.ts'),
    read('module/user-bot-gateway/runtime.ts'),
    read('module/user-bot-gateway/dispatcher.ts'),
    read('module/rds/schema.ts'),
    read('bin/weacon-platform.js'),
  ]);
  assert.match(registry, /catch \(error\)[\s\S]*configuration_error/);
  assert.match(store, /status = 'dispatching'[\s\S]*action_status/);
  assert.match(store, /status = 'running'[\s\S]*INTERVAL 6 HOUR/);
  assert.match(store, /UPDATE weacon_action_dispatches SET status = \?, error = \?/);
  assert.match(store, /row\?\.retry_at[\s\S]*getTime\(\) > Date\.now\(\)/);
  assert.match(runtime, /runReconcile[\s\S]*runInbox[\s\S]*runOutbox/);
  assert.match(runtime, /userBotSchemaReady/);
  assert.match(runtime, /connectionState === 'failed'/);
  assert.match(runtime, /lostLeases[\s\S]*disconnectBot/);
  assert.match(runtime, /pendingConnections = configs\.filter/);
  assert.match(runtime, /Promise\.all\(pendingConnections\.map\(\(config\) => connectBot\(state, config\)\)\)/);
  assert.doesNotMatch(runtime, /BOT_CONNECT_CONCURRENCY|connectBotsWithLimit/);
  assert.match(store, /createAndBindBotChat[\s\S]*INSERT INTO weacon_task_chats[\s\S]*UPDATE weacon_user_bot_conversations/);
  assert.match(dispatcher, /row\.target_chat_id \? await getBotChatById/);
  assert.match(schema, /\['019', 'c9d1e1/);
  assert.match(launcher, /\['019', 'c9d1e1/);
});

test('Bot owners can permanently delete a Bot and its runtime data', async () => {
  const [registry, store, route, view] = await Promise.all([
    Promise.all([read('module/user-bots/registry.ts'), read('module/user-bots/configuration.ts')]).then((parts) => parts.join('\n')),
    read('module/user-bot-gateway/store.ts'),
    read('app/api/user/bots/[botId]/route.ts'),
    read('app/bots-view.tsx'),
  ]);
  assert.match(route, /export async function DELETE/);
  assert.match(route, /getUserBotRow\(actor\.ssoId, botId\)/);
  assert.match(route, /prepareUserBotDeletion[\s\S]*disconnectUserBotGateway[\s\S]*waitForUserBotWorkersIdle[\s\S]*deleteUserBot/);
  assert.match(registry, /deleteUserBot[\s\S]*FOR UPDATE[\s\S]*DELETE FROM weacon_user_bot_outbox[\s\S]*DELETE FROM weacon_user_bots/);
  assert.match(registry, /waitForUserBotWorkersIdle[\s\S]*status = 'sending'[\s\S]*status IN \('dispatching','checking_unknown'\)/);
  assert.match(store, /recordIncomingBotMessage[\s\S]*conversation_enabled = 1 FOR UPDATE/);
  assert.match(store, /claimBotConnection[\s\S]*conversation_enabled = 1 AND config_version = \? FOR UPDATE/);
  assert.match(store, /isUserBotAction[\s\S]*payload\.origin === 'user_bot'/);
  assert.match(view, /删除机器人“\$\{selectedBot\.name\}”/);
  assert.match(view, /method: 'DELETE'/);
});

test('user Bot target validation proves ownership before dispatching Agent I/O', async () => {
  const route = await read('app/api/user/bots/[botId]/route.ts');
  const ownershipCheck = route.indexOf('await requireDevboxUse(agentId, actor)');
  const capabilityDispatch = route.indexOf("dispatchAction(agentId, { type: 'aiagent-capabilities' }");
  assert.ok(ownershipCheck >= 0 && capabilityDispatch > ownershipCheck);
  assert.match(route, /getUserBotRow\(actor\.ssoId, botId\)/);
  assert.match(route, /await requireTeamBotDevbox\(bot\.team_id, agentId\)/);
});

test('one-click Bot provisioning keeps the Feishu web session server-side and binds only verified credentials', async () => {
  const [jobs, requirements, jar, startRoute, pollRoute, view] = await Promise.all([
    read('module/user-bots/provisioning/jobs.ts'),
    read('module/user-bots/open-platform-requirements.ts'),
    read('module/user-bots/provisioning/cookie-jar.ts'),
    read('app/api/user/bots/provision/route.ts'),
    read('app/api/user/bots/provision/[jobId]/route.ts'),
    Promise.all([read('app/bots-view.tsx'), read('app/components/BotProvisioningProgress.tsx')]).then((parts) => parts.join('\n')),
  ]);
  assert.match(jobs, /accounts\.feishu\.cn\/accounts\/qrlogin\/init/);
  assert.match(jobs, /manifest\/upsert_by_template/);
  assert.match(requirements, /eventMode: 4/);
	assert.match(requirements, /requiredCallbacks: \['card\.action\.trigger'\]/);
	assert.match(jobs, /error instanceof ConsoleApiError[\s\S]*error\.definiteRejection/);
	assert.match(jobs, /missingEvents\.length/);
	assert.match(jobs, /void provision\(job, crossLoginUri\)[\s\S]*finally\(\(\) => \{ job\.running = false/);
	assert.ok(jobs.indexOf("nextStep === 'enter_app' || crossLoginUri") < jobs.indexOf("status === 2) { job.status = 'scanned'"));
	assert.match(jobs, /function findNextStep/);
	assert.match(jobs, /function findLoginUri/);
	assert.match(jobs, /if \(nextFlowKey\) job\.flowKey = nextFlowKey/);
	assert.match(jobs, /hasCrossLoginUri: Boolean\(crossLoginUri\)/);
	assert.doesNotMatch(view, /PC 端打开飞书开放平台/);
	assert.doesNotMatch(view, /扫码内容是飞书 App 登录令牌/);
	assert.match(view, /一次扫码完成创建/);
	assert.match(jobs, /trimmed\.startsWith\('\/'\)[\s\S]*accounts\.feishu\.cn/);
	assert.match(jobs, /'cross_login_uris'/);
	assert.match(jobs, /looksLikeLoginPage/);
	assert.match(jobs, /扫码已完成，但没有拿到可复用的 Web Session/);
	assert.match(jobs, /正在访问跨端登录地址并收集 Cookie/);
	assert.match(jobs, /device_id=0;device_name=Chrome/);
	assert.match(jobs, /headers\.set\('user-agent'/);
	assert.match(jobs, /headers\.set\('referer'/);
	assert.match(jobs, /provisioning failed/);
	assert.match(view, /provisioning\.message/);
	assert.match(jobs, /pickDirectString\(user, \['id', 'userId', 'user_id'\]\)/);
	assert.match(jobs, /pickDirectString\(user\?\.tenant, \['id'/);
	assert.match(jobs, /'ClientID', 'clientID', 'clientId', 'appId', 'app_id'/);
	assert.match(jobs, /function extractVersionId/);
	assert.match(jobs, /data\?\.appVersion/);
	assert.match(jobs, /record\.scope_name/);
	assert.match(requirements, /contact:user\.id:readonly/);
	assert.doesNotMatch(requirements, /contact:user\.base:readonly/);
	assert.doesNotMatch(requirements, /contact:user\.email:readonly/);
	assert.doesNotMatch(requirements, /im:chat:readonly/);
	assert.match(requirements, /requiredTenantScopes:[\s\S]*'im:chat\.members:read'/);
	assert.match(requirements, /im:message\.group_msg/);
	assert.match(requirements, /im:message:send_as_bot/);
	assert.match(jobs, /开放平台权限目录缺少平台绑定必需权限/);
	assert.match(jobs, /USER_BOT_OPEN_PLATFORM_REQUIREMENTS\.requiredTenantScopes\.map/);
	assert.match(jobs, /missingOptionalScopes/);
	assert.match(jobs, /部分群聊增强权限未能自动开通/);
	assert.match(jobs, /消息事件批量写入失败，已改为逐项补充/);
	assert.match(view, /部分开放平台配置需要人工确认/);
	assert.match(jobs, /assertFeishuUrl\(currentUrl\)/);
  assert.match(jobs, /createUserBot\(job\.ownerSsoId, appId, appSecret\)/);
  assert.match(jobs, /job\.jar\.clear\(\)/);
	assert.match(jobs, /scheduleCleanup[\s\S]*if \(job\.running\)[\s\S]*jobs\.delete\(job\.id\)/);
	assert.match(jobs, /cancelProvisioning[\s\S]*job\.ownerSsoId !== ownerSsoId/);
  assert.match(jar, /getSetCookie/);
	assert.match(jar, /request\.hostname === domain \|\| request\.hostname\.endsWith/);
  assert.doesNotMatch(startRoute + pollRoute, /appSecret|set-cookie/i);
  assert.match(view, /<QRCode value=\{provisioning\.qrValue\}/);
  assert.match(view, /一键创建（推荐）/);
	assert.doesNotMatch(jobs, /'first-publish', '首次发布应用'/);
	assert.match(jobs, /'publish', '发布完整配置'/);
	assert.match(jobs, /setStage\(job, 'bind'/);
	assert.ok(jobs.indexOf('await configureApplication') < jobs.indexOf('await publishApplication'));
	assert.match(jobs, /bindWithPublishWait/);
	assert.match(view, /provisioning\.appId\) \? <Button/);
  assert.match(view, /网络波动，正在继续查询创建进度/);
	assert.match(view, /method: 'DELETE'/);
});

test('user Bots connect immediately while routing remains independently configurable', async () => {
  const [registry, runtime, dispatcher, store, reconnectRoute, view, groupCard, botLinks] = await Promise.all([
    Promise.all([read('module/user-bots/registry.ts'), read('module/user-bots/configuration.ts')]).then((parts) => parts.join('\n')),
    read('module/user-bot-gateway/runtime.ts'),
    read('module/user-bot-gateway/dispatcher.ts'),
    read('module/user-bot-gateway/store.ts'),
    read('app/api/user/bots/[botId]/reconnect/route.ts'),
    Promise.all([read('app/bots-view.tsx'), read('app/lib/useBotList.ts')]).then((parts) => parts.join('\n')),
    read('app/components/UserBotGroupConfigCard.tsx'),
    read('module/analytics/bot-links.ts'),
  ]);
  assert.match(registry, /owner_open_id, conversation_enabled\)[\s\S]*VALUES \(\?, \?, \?, \?, 1\)/);
  assert.match(registry, /weacon_user_bot_connections[\s\S]*'connecting'/);
  assert.match(registry, /WHERE conversation_enabled = 1 AND owner_open_id IS NOT NULL/);
  assert.doesNotMatch(registry, /agent_id IS NOT NULL AND task_id IS NOT NULL/);
  assert.match(dispatcher, /机器人长连接已建立，但尚未配置 DevBox、Task 和 AI Agent/);
  assert.match(reconnectRoute, /reconnectUserBot\(actor, botId,/);
  assert.match(view, /重新建联/);
  assert.match(view, /canReconnect\(selectedBot\.connectionStatus\)/);
  assert.match(view, /长连接失败/);
  assert.match(view, /<ConnectionState status=\{bot\.connectionStatus\} compact/);
  assert.match(view, /params\.get\('bot'\)/);
  assert.match(view, /next\.set\('bot', String\(botId\)\)/);
  assert.match(view, /router\.replace\(`\$\{scope === 'team' \? '\/team-bots' : '\/bots'\}\?\$\{next\}`/);
  assert.match(botLinks, /publicBotConfigUrl\(botId: number\)/);
  assert.match(botLinks, /destination\.searchParams\.set\('bot', String\(botId\)\)/);
  assert.match(runtime, /listEnabledBotRuntimeConfigs/);
  assert.match(store, /weacon_user_bot_outbox\.status = 'sending'/);
  assert.match(store, /weacon_user_bot_outbox\.content_encrypted/);
  assert.match(registry, /systemPrompt: row\.system_prompt \|\| ''/);
  assert.match(dispatcher, /!persistedSessionId && !boundAgentConfig && !nativeAgentFirstTurn \? config\.systemPrompt\.trim\(\) : ''/);
  assert.match(groupCard, /<BotSystemPromptField disabled=\{userAgentConfigId != null \|\| teamAgentConfigId != null\} \/>/);
});
