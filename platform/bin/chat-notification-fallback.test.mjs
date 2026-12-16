import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import ts from 'typescript';
import { createHash } from 'node:crypto';
import { displayChatName } from '../module/lark/chat-name.mjs';
import * as imageContent from '../module/lark/response-image-content.ts';
import * as cardInput from '../module/lark/card-interaction-input.ts';
import * as providers from '../module/tasks/providers.ts';

function load(file, modules = {}, globals = {}) {
	const source = fs.readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
	const compiled = ts.transpileModule(source, { compilerOptions: {
		module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022,
	} }).outputText;
	const exports = {};
	new Function('exports', 'require', ...Object.keys(globals), compiled)(exports, (name) => {
		if (name === 'server-only') return {};
		assert.ok(name in modules, `unexpected import: ${name}`);
		return modules[name];
	}, ...Object.values(globals));
	return exports;
}

const config = { apiBase: 'https://lark.test', appId: 'app', appSecret: 'secret' };
const { LarkApiError } = load('module/lark/client.ts', { './config': { getLarkConfig: () => config } });
const cards = load('module/lark/cards.ts', {
	'./notification-card.ts': {}, './card-interaction-input': cardInput, './chat-name.mjs': { displayChatName },
	'../tasks/providers': providers,
	'./response-image-content.ts': imageContent,
});
const rejection = (code, status = 400) => new LarkApiError('rejected content must not enter logs', code, status);
const hasForm = (card) => card.body.elements.some((element) => element.tag === 'form');

test('Antigravity question cards render optional fields and keep the field map out of public cards', async () => {
	const questions = [
		{ answerKey: 'choice', required: true, header: 'Choice', options: [{ label: 'A' }], allowCustom: false },
		{ answerKey: 'comment', required: false, header: 'Comment', question: 'Additional details' },
	];
	const sent = [], stored = [];
	const { notifyAskUserQuestion } = load('module/bot/chat-attention-notifier.ts', {
		'../analytics/bot-links': { createTrackedBotLink: () => ({ pushId: 'push', url: 'https://platform.test' }), recordBotPushSent: async () => {} },
		'../auth/users': { getUserBySsoId: async () => ({ email: 'owner@example.com' }) },
		'../lark/card-interaction-input': cardInput, '../lark/cards': cards,
		'../lark/messages': { sendCardMessage: async (_openId, card) => { sent.push(card); return 'message'; } },
		'../lark/users': { resolveOpenIdByEmail: async () => 'owner' },
		'../tasks/registry': { getChatById: async () => ({ owner_sso_id: 'owner', task_id: 'task', chat_id: 'chat', provider: 'antigravity' }) },
		'../lark/card-interactions': { createLarkCardInteraction: async (row) => stored.push(row) },
	});
	await notifyAskUserQuestion({ chatId: 'chat', actionId: 'turn', requestId: 'question', toolUseIds: [], questions });
	const form = sent[0].body.elements.find((element) => element.tag === 'form');
	assert.match(sent[0].config.summary.content, /Antigravity/);
	assert.equal(form.elements.find((element) => element.name === 'q0').required, true);
	const comment = form.elements.find((element) => element.name === 'q1');
	assert.equal(comment.required, false);
	assert.match(comment.label.content, /选填/);
	assert.equal(Object.hasOwn(sent[0], cardInput.ANSWER_FIELDS_MAP_FIELD), false);
	assert.deepEqual(stored[0].card[cardInput.ANSWER_FIELDS_MAP_FIELD], [
		{ answerKey: 'choice', required: true }, { answerKey: 'comment', required: false },
	]);
	const submitted = cards.buildSubmittedCard(stored[0].card, { choice: 'A' });
	assert.equal(Object.hasOwn(submitted, cardInput.ANSWER_FIELDS_MAP_FIELD), false);
	assert.equal(hasForm(submitted), false);
	assert.match(JSON.stringify(submitted), /已发送/);
});

test('Antigravity completion and failure cards link to Weacon without opening a continuation form', async () => {
	for (const scenario of ['complete', 'fail']) {
		const h = fixture({ provider: 'antigravity' });
		await h[scenario]();
		assert.equal(h.sent.length, 1);
		assert.equal(hasForm(h.sent[0].card), false);
		assert.equal(h.interactions.length, 0);
		assert.equal(h.pushes[0].replyEnabled, false);
	}
});

for (const provider of ['codex', 'claude-code', 'traex', 'pi']) {
	test(`${provider}: completion cards include uploaded images, preserve text and owner-only continuation`, async () => {
		const images = [{ imageKey: 'img_platform', alt: '示意图' }];
		const h = fixture({ provider, followers: ['follower'], images });
		await h.complete();
		assert.equal(h.sent.length, 2);
		for (const { card } of h.sent) {
			assert.doesNotMatch(JSON.stringify(card), /\/tmp\/test\.png/);
			assert.match(JSON.stringify(card), /private@example.com/);
			assert.deepEqual(card.body.elements.find((element) => element.tag === 'img'), {
				tag: 'img', img_key: 'img_platform', alt: { tag: 'plain_text', content: '示意图' },
				mode: 'fit_horizontal', preview: true,
			});
		}
		assert.ok(hasForm(h.sent[0].card));
		assert.equal(hasForm(h.sent[1].card), false);
		assert.equal(h.interactions[0].card.body.elements.find((element) => element.tag === 'img').img_key, 'img_platform');
		assert.match(h.bells[0].answer, /!\[local\]\(\/tmp\/test.png\)/);
		assert.ok(h.preparations.every((input) => input.ownerSsoId === 'owner' && input.chatId === 'chat'));
		await h.complete();
		assert.equal(h.sent.length, 2);
	});
}

test('partial image failure keeps successful images and text with an actionable notice', async () => {
	const h = fixture({ images: [{ imageKey: 'img_ok', alt: '图' }], imageError: '1 张 Agent 输出图片处理失败，请进入平台查看。' });
	await h.complete();
	const card = h.sent[0].card;
	assert.ok(card.body.elements.some((element) => element.tag === 'img'));
	assert.match(JSON.stringify(card), /图片处理失败/);
	assert.match(JSON.stringify(card), /private@example.com/);
	assert.doesNotMatch(JSON.stringify(card), /当前对话已有执行结果/);
});

test('station-only completions do not read or upload images', async () => {
	const h = fixture();
	await h.complete(false);
	assert.equal(h.preparations.length, 0);
	assert.equal(h.sent.length, 0);
});

function fixture({ provider = 'codex', followers = [], send, images = [], imageError = null, local = false } = {}) {
	const sent = [], interactions = [], pushes = [], warnings = [], bells = [];
	const preparations = [];
	const errors = {};
	const notifier = load('module/bot/chat-notifier.ts', {
		'node:crypto': { createHash },
		'../local-chats/completion-delivery': {
			withLocalCompletionDelivery: async (_link, _owner, deliver) => {
				assert.ok(local, 'managed turns must not claim a local completion');
				await deliver();
			},
		},
		'../analytics/bot-links': {
			createTrackedBotLink: ({ idempotencyKey }) => ({
				pushId: idempotencyKey, url: 'https://platform.test/weacon/tasks?chat=chat',
			}),
			recordBotPushSent: async (input) => { if (errors.push) throw errors.push; pushes.push(input); },
		},
		'../auth/users': { getUserBySsoId: async (id) => ({ email: `${id}@example.com` }) },
		'../lark/cards': cards,
		'./chat-response-images': { prepareChatResponseImages: async (input) => {
			preparations.push(input);
			return { images, imageError };
		} },
		'../lark/card-interactions': { createLarkPromptInteraction: async (input) => {
			if (errors.interaction) throw errors.interaction;
			interactions.push(structuredClone(input));
		} },
		'../lark/client': { LarkApiError },
		'../lark/messages': { sendCardMessage: async (openId, card, key) => {
			sent.push({ openId, card: structuredClone(card), key });
			return send ? send(sent.at(-1), sent.length) : `message-${sent.length}`;
		} },
		'../lark/users': { resolveOpenIdByEmail: async (email) => email.split('@')[0] },
		'../notifications/registry': {
			createChatCompletionNotification: async (input) => {
				if (errors.bell) throw errors.bell;
				bells.push(input);
			},
			createChatFailureNotification: async (input) => {
				if (errors.bell) throw errors.bell;
				bells.push(input);
			},
		},
		'../tasks/chat-callback-runtime': { waitForFinalChatAnswer: async () => null },
		'../tasks/registry': { getChatById: async () => ({
			chat_id: 'chat', task_id: 'task', owner_sso_id: 'owner', provider,
			chat_kind: local ? 'local-chat' : 'task-chat',
			title: 'sensitive-title@example.com',
		}) },
		'../scheduled-tasks/registry': { getScheduledRunFollowers: async () => followers },
	}, { console: { warn: (...args) => warnings.push(args) } });
	const complete = notifier[{
		codex: 'notifyCodexTurnComplete', 'claude-code': 'notifyClaudeTurnComplete',
		traex: 'notifyTraexTurnComplete', pi: 'notifyPiTurnComplete', antigravity: 'notifyAntigravityTurnComplete', dsh: 'notifyDshTurnComplete',
	}[provider]];
	return {
		sent, interactions, pushes, warnings, bells, errors, preparations,
		complete: (deliverLark = true, relayReady = false) => complete('chat', 'action', '![local](/tmp/test.png)\nprivate@example.com', deliverLark, relayReady),
		fail: () => notifier.notifyChatTurnFailed('chat', 'action', provider, 'sensitive-error@example.com'),
	};
}

test('local Claude and Pi completions retain owner delivery and read-only fallback without followers', async () => {
	for (const provider of ['claude-code', 'pi']) for (const fallback of [false, true]) {
		const h = fixture({ provider, local: true, followers: ['unrelated'], send: (_input, count) => {
			if (fallback && count === 1) throw rejection(230028);
			return 'local-message';
		} });
		assert.equal(await h.complete(), true);
		assert.equal(h.sent.length, fallback ? 2 : 1);
		assert.ok(h.sent.every(({ openId, card }) => openId === 'owner' && !hasForm(card)));
		assert.equal(h.interactions.length, 0);
		assert.equal(h.pushes.length, 1);
		assert.equal(h.pushes[0].replyEnabled, false);
		assert.equal(h.bells.length, 1);
		await h.complete();
		assert.equal(h.sent.length, fallback ? 2 : 1);
	}
});

test('local Codex and TraeX use the same completion/reply form, owner binding and fallback', async () => {
	for (const provider of ['codex', 'traex']) for (const fallback of [false, true]) {
		const h = fixture({ provider, local: true, followers: ['unrelated'], send: (_input, count) => {
			if (fallback && count === 1) throw rejection(230028);
			return 'local-message';
		} });
		await h.complete();
		const last = h.sent.at(-1);
		assert.equal(last.openId, 'owner');
		assert.ok(hasForm(last.card));
		assert.match(JSON.stringify(last.card), /submit_prompt/);
		assert.equal(h.interactions.length, 1);
		assert.equal(h.interactions[0].actorSsoId, 'owner');
		assert.equal(h.interactions[0].chatId, 'chat');
		assert.equal(h.pushes[0].replyEnabled, true);
	}
});

test('local reply form remains registered after persistence retry', async () => {
	const h = fixture({ local: true });
	h.errors.interaction = new Error('temporary persistence failure');
	await assert.rejects(h.complete());
	h.errors.interaction = null;
	await h.complete();
	assert.equal(h.sent.length, 1);
	assert.equal(h.interactions.length, 1);
	assert.equal(h.pushes[0].replyEnabled, true);
});

test('local DSH and Antigravity offer owner replies only for a completion observed with an active launcher', async () => {
	for (const provider of ['dsh', 'antigravity']) for (const relayReady of [false, true]) {
		const h = fixture({ provider, local: true, followers: ['unrelated'] });
		await h.complete(true, relayReady);
		assert.deepEqual(h.sent.map(card => card.openId), ['owner']);
		assert.equal(hasForm(h.sent[0].card), relayReady);
		assert.equal(h.interactions.length, relayReady ? 1 : 0);
		assert.equal(h.pushes[0].replyEnabled, relayReady);
	}
});

test('REST errors preserve business code, HTTP status and the existing Error message', async () => {
	const replies = [
		new Response(JSON.stringify({ code: 0, tenant_access_token: 'token', expire: 7200 })),
		new Response(JSON.stringify({ code: 230028, msg: 'audit rejection' }), { status: 400 }),
	];
	const client = load('module/lark/client.ts', { './config': { getLarkConfig: () => config } }, {
		fetch: async () => replies.shift(),
	});
	await assert.rejects(client.larkRequest('/im/v1/messages', { method: 'POST' }), (error) => {
		assert.ok(error instanceof Error && error instanceof client.LarkApiError);
		assert.equal(error.code, 230028);
		assert.equal(error.httpStatus, 400);
		assert.equal(error.message, 'Lark API failed (230028): audit rejection');
		return true;
	});
});

for (const provider of ['codex', 'claude-code', 'traex', 'pi']) {
	for (const [reason, code] of [['invalid image', 230099], ['too many tables', 230099], ['audit', 230028]]) {
		test(`${provider}: ${reason} degrades once and registers the actual fallback with its reply form`, async () => {
			const h = fixture({ provider, send: (_input, count) => {
				if (count === 1) throw rejection(code);
				return 'fallback-message';
			} });
			assert.equal(await h.complete(), true);
			assert.equal(h.sent.length, 2);
			const fallback = h.sent[1].card;
			assert.doesNotMatch(JSON.stringify(fallback), /sensitive-title|private@example|\/tmp\/test/);
			assert.match(JSON.stringify(fallback), /当前对话已有执行结果/);
			assert.ok(hasForm(fallback));
			assert.deepEqual(h.interactions[0].card, fallback);
			assert.equal(h.interactions[0].messageId, 'fallback-message');
			assert.notEqual(h.sent[0].key, h.sent[1].key);
			assert.ok(h.sent[1].key.length <= 50);
			assert.equal(h.pushes.length, 1);
			await h.complete();
			assert.equal(h.sent.length, 2);
			assert.doesNotMatch(JSON.stringify(h.warnings), /rejected content/);
		});
	}
}

test('failure notification has a fixed failure fallback and preserves the station bell', async () => {
	const h = fixture({ send: (_input, count) => {
		if (count === 1) throw rejection(230028, 200);
		return 'failure-message';
	} });
	await h.fail();
	assert.match(JSON.stringify(h.sent[1].card), /当前对话执行失败/);
	assert.doesNotMatch(JSON.stringify(h.sent[1].card), /sensitive-error|sensitive-title/);
	assert.deepEqual(h.interactions[0].card, h.sent[1].card);
	assert.equal(h.bells.length, 1);
});

test('twice-rejected content and bot blocking settle only that recipient, including on callback replay', async () => {
	for (const code of [230028, 230099, 230053]) {
		const h = fixture({ followers: ['follower'], send: ({ openId }) => {
			if (openId === 'owner') throw rejection(code);
			return 'follower-message';
		} });
		assert.equal(await h.complete(), true);
		assert.equal(h.sent.filter(({ openId }) => openId === 'owner').length, code === 230053 ? 1 : 2);
		assert.equal(h.pushes.length, 1);
		assert.equal(h.pushes[0].actorSsoId, 'follower');
		assert.equal(h.interactions.length, 0);
		assert.equal(hasForm(h.sent.at(-1).card), false);
		const count = h.sent.length;
		await h.complete();
		assert.equal(h.sent.length, count);
	}
});

test('fallback for a follower has no reply form and does not disturb owner delivery', async () => {
	const h = fixture({ followers: ['follower'], send: ({ openId }, count) => {
		if (openId === 'follower' && count === 2) throw rejection(230099);
		return `message-${count}`;
	} });
	await h.complete();
	assert.equal(h.sent.length, 3);
	assert.equal(hasForm(h.sent[2].card), false);
	assert.equal(h.interactions.length, 1);
	assert.equal(h.pushes.length, 2);
});

test('permanent failure notification rejection returns normally without a false send event', async () => {
	for (const code of [230028, 230099, 230053]) {
		const h = fixture({ send: () => { throw rejection(code); } });
		await h.fail();
		assert.equal(h.sent.length, code === 230053 ? 1 : 2);
		assert.equal(h.bells.length, 1);
		assert.equal(h.pushes.length, 0);
		assert.equal(h.interactions.length, 0);
		const count = h.sent.length;
		await h.fail();
		assert.equal(h.sent.length, count);
	}
});

test('transient and unknown send failures still propagate without fallback', async () => {
	for (const error of [new Error('timeout'), rejection(99991400, 429), rejection(230099, 503), rejection(999, 400)]) {
		const h = fixture({ send: () => { throw error; } });
		await assert.rejects(h.complete(), (actual) => actual === error);
		assert.equal(h.sent.length, 1);
		assert.equal(h.pushes.length, 0);
		assert.equal(h.bells.length, 1);
	}
});

test('fallback timeout retries the same fallback and skips recipients already settled', async () => {
	const timeout = new Error('timeout');
	const h = fixture({ followers: ['follower'], send: ({ openId }, count) => {
		if (openId === 'follower' && count === 2) throw rejection(230099);
		if (count === 3) throw timeout;
		return `message-${count}`;
	} });
	await assert.rejects(h.complete(), (error) => error === timeout);
	await h.complete();
	assert.deepEqual(h.sent.map(({ openId }) => openId), ['owner', 'follower', 'follower', 'follower']);
	assert.deepEqual(h.sent[2], h.sent[3]);
	assert.equal(h.pushes.length, 2);
});

test('bell and interaction persistence failures propagate; replay repairs registration without resending', async () => {
	const databaseError = rejection(230028); // Even a matching code outside sending must not be swallowed.
	const h = fixture({ send: (_input, count) => {
		if (count === 1) throw rejection(230028);
		return 'fallback-message';
	} });
	h.errors.bell = databaseError;
	await assert.rejects(h.complete(), (error) => error === databaseError);
	assert.equal(h.sent.length, 0);
	delete h.errors.bell;
	h.errors.interaction = databaseError;
	await assert.rejects(h.complete(), (error) => error === databaseError);
	assert.equal(h.sent.length, 2);
	delete h.errors.interaction;
	await h.complete();
	assert.equal(h.sent.length, 2);
	assert.deepEqual(h.interactions[0].card, h.sent[1].card);
	assert.equal(h.interactions[0].messageId, 'fallback-message');
	assert.equal(h.preparations.length, 1, 'registration retries reuse the previously uploaded card');
});

for (const terminal of ['complete', 'fail']) {
	for (const lost of ['registration', 'response']) {
		test(`${terminal}: restart after lost fallback ${lost} recovers the actual card using a stable variant UUID`, async () => {
			const messages = new Map();
			const send = ({ key, card }) => {
				if (messages.has(key)) return 'existing-fallback-message';
				const text = JSON.stringify(card);
				if (text.includes('sensitive-title') || text.includes('/tmp/test.png')) throw rejection(230099);
				messages.set(key, structuredClone(card));
				if (lost === 'response') throw new Error('lost response after acceptance');
				return 'existing-fallback-message';
			};
			const before = fixture({ send });
			if (lost === 'registration') before.errors.interaction = new Error('lost registration');
			await assert.rejects(before[terminal](), /lost/);
			// Fresh module instances simulate losing every process-local delivery cache.
			const after = fixture({ send });
			await after[terminal]();
			assert.equal(messages.size, 1);
			assert.notEqual(before.sent[0].key, before.sent[1].key);
			assert.equal(before.sent[1].key, after.sent[1].key);
			const actualCard = [...messages.values()][0];
			assert.deepEqual(after.interactions[0].card, actualCard);
			assert.equal(after.interactions[0].messageId, 'existing-fallback-message');
			assert.doesNotMatch(JSON.stringify(cards.buildSubmittedCard(after.interactions[0].card, { prompt: 'continue' })),
				/sensitive-title|sensitive-error|\/tmp\/test.png/);
		});
	}
}

function timeoutClient(stallPath, stallPhase) {
	const requests = [], deadlines = [];
	let recover = false;
	const client = load('module/lark/client.ts', { './config': { getLarkConfig: () => config } }, {
		AbortSignal: { timeout: (ms) => {
			assert.equal(ms, 5_000);
			const controller = new AbortController();
			deadlines.push(controller);
			return controller.signal;
		} },
		fetch: async (url, init) => {
			requests.push({ url, signal: init.signal });
			const stalled = !recover && url.includes(stallPath);
			const waitForAbort = () => new Promise((_resolve, reject) => {
				if (init.signal.aborted) reject(init.signal.reason);
				else init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true });
			});
			if (stalled && stallPhase === 'headers') return waitForAbort();
			if (stalled && stallPhase === 'body') return { json: waitForAbort };
			return new Response(JSON.stringify(url.includes('/auth/')
				? { code: 0, tenant_access_token: 'token', expire: 7200 }
				: { code: 0, data: { message_id: 'recovered-message' } }));
		},
	});
	return { client, requests, deadlines, recover: () => { recover = true; } };
}

for (const phase of ['headers', 'body']) {
	test(`stalled message ${phase} aborts and releases coalesced callbacks for a new send attempt`, async () => {
		const transport = timeoutClient('/im/', phase);
		const h = fixture({ send: async () => (await transport.client.larkRequest('/im/v1/messages', { method: 'POST' })).data.message_id });
		const first = h.complete();
		while (transport.requests.length < 2) await new Promise((resolve) => setImmediate(resolve));
		const concurrent = h.complete();
		await new Promise((resolve) => setImmediate(resolve));
		assert.equal(h.sent.length, 1);
		const firstRejected = assert.rejects(first, { name: 'TimeoutError' });
		const concurrentRejected = assert.rejects(concurrent, { name: 'TimeoutError' });
		transport.deadlines.at(-1).abort(new DOMException('Lark request timed out', 'TimeoutError'));
		await Promise.all([firstRejected, concurrentRejected]);
		transport.recover();
		await h.complete();
		assert.equal(h.sent.length, 2);
		assert.notEqual(transport.requests[1].signal, transport.requests[2].signal);
		assert.equal(h.interactions[0].messageId, 'recovered-message');
	});

	test(`stalled token ${phase} aborts and clears the shared token request before retry`, async () => {
		const transport = timeoutClient('/auth/', phase);
		const first = transport.client.larkRequest('/im/v1/messages', { method: 'POST' });
		const rejected = assert.rejects(first, { name: 'TimeoutError' });
		transport.deadlines[0].abort(new DOMException('Token request timed out', 'TimeoutError'));
		await rejected;
		transport.recover();
		const result = await transport.client.larkRequest('/im/v1/messages', { method: 'POST' });
		assert.equal(result.data.message_id, 'recovered-message');
		assert.equal(transport.requests.filter(({ url }) => url.includes('/auth/')).length, 2);
	});
}

test('parallel callbacks share card sending and preserve the actual card during registration', async () => {
	const h = fixture({ send: async (_input, count) => {
		await new Promise((resolve) => setImmediate(resolve));
		if (count === 1) throw rejection(230099);
		return 'fallback-message';
	} });
	await Promise.all([h.complete(), h.complete()]);
	assert.equal(h.sent.length, 2);
	for (const interaction of h.interactions) assert.deepEqual(interaction.card, h.sent[1].card);
});

test('User Bot turns still produce only the station bell', async () => {
	const h = fixture();
	await h.complete(false);
	assert.equal(h.sent.length, 0);
	assert.equal(h.bells.length, 1);
});
