import { inlineImagesWithoutResources } from '../app/lib/chatInlineImageResources.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import ts from 'typescript';
import { isAgentInjectedUserMessage, isHiddenAppServerUserMessage } from '../app/lib/appServerMessageRole.mjs';
import { canonicalUserEventCount, canonicalUserCount, compareChatEvents, isConfirmedLocalSubmission } from '../app/lib/pendingUserMessages.mjs';
import { appServerUserMessageGroups, redundantAppServerStarts } from '../app/lib/appServerUserMessages.mjs';
import { reconcileAcceptedUserMessages } from '../app/lib/acceptedUserMessages.mjs';
import * as claudeProtocol from '../app/lib/claudeProtocolMessage.mjs';
import { parseClaudeSkillInjection } from '../app/lib/claudeSkillInjection.mjs';

const bootstrapMessages = [
	'<system-reminder>\nAs you answer the user\'s questions, you can use the following context:\n# gitStatus\nThis is the git status at the start of the conversation.\nCurrent branch: weacon/test\nStatus:\n(clean)\n</system-reminder>',
	'<system-reminder source="runtime">internal context</system-reminder>',
	'<system-reminder>git status</system-reminder>\n<environment_context>private</environment_context>',
	'<environment_context>\n<cwd>/workspace</cwd>\n<shell>zsh</shell>\n<current_date>2026-10-14</current_date>\n<timezone>PRC</timezone>\n<filesystem><permission_profile type="disabled" /></filesystem>\n</environment_context>',
	'<recommended_plugins>internal plugins</recommended_plugins>',
	'<recommended_plugins>internal</recommended_plugins>\n<environment_context>private</environment_context>',
	'# AGENTS.md instructions for /workspace\n\n<INSTRUCTIONS>\nprivate instructions\n</INSTRUCTIONS>',
	'# AGENTS.md instructions for /workspace\n\n<INSTRUCTIONS>private</INSTRUCTIONS>\n<environment_context>private</environment_context>',
];

test('bootstrap envelopes are hidden, including standalone environment context', () => {
	for (const text of bootstrapMessages) {
		assert.equal(isHiddenAppServerUserMessage(` \n${text}\n `), true, text);
	}
});

test('ordinary prompts quoting context tags or containing a real request stay visible', () => {
	for (const text of [
		'你好', '为什么出现 <environment_context>？',
		'请解释 <environment_context>private</environment_context>',
		'```xml\n<environment_context>example</environment_context>\n```',
		'<environment_context>example</environment_context>\n请解释这段内容',
		'为什么出现 <system-reminder>？',
		'请解释 <system-reminder>git status</system-reminder>',
		'```xml\n<system-reminder>example</system-reminder>\n```',
		'<system-reminder>example</system-reminder>\n请解释这段内容',
		'<system-reminder>未闭合',
		'# AGENTS.md instructions for /workspace\n<INSTRUCTIONS>example</INSTRUCTIONS>\n请修改文件',
		'<environment_context>未闭合', '<skill>instructions</skill>', undefined,
	]) assert.equal(isHiddenAppServerUserMessage(text), false, text);
});

test('Codex Skill envelopes are agent-injected messages', () => {
	assert.equal(isAgentInjectedUserMessage('<skill>\n<name>deploy</name>\ninstructions\n</skill>'), true);
	assert.equal(isAgentInjectedUserMessage('  <SKILL source="runtime">content</SKILL>\n'), true);
});

test('ordinary user mentions of skills remain user messages', () => {
	assert.equal(isAgentInjectedUserMessage('$weacon-production-deploy'), false);
	assert.equal(isAgentInjectedUserMessage('为什么会看到 <skill> 标签？'), false);
	assert.equal(isAgentInjectedUserMessage('<skill>未闭合'), false);
	assert.equal(isAgentInjectedUserMessage('前缀<skill>content</skill>'), false);
});

// Exercise the actual chat reducer so history and live protocol events share the guard.
const source = fs.readFileSync(new URL('../app/tasks-app-server-chat-panel.tsx', import.meta.url), 'utf8');
const ast = ts.createSourceFile('panel.tsx', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const names = new Set(['normalizeAppServerItem', 'normalizeAppServerEvent', 'reduceAppServerEvents']);
const functions = ast.statements.filter((node) => ts.isFunctionDeclaration(node) && names.has(node.name?.text));
assert.equal(functions.length, names.size);
const compiled = ts.transpileModule(functions.map((node) => node.getText(ast)).join('\n'), {
	compilerOptions: { target: ts.ScriptTarget.ES2022 },
}).outputText;
const imageSource = fs.readFileSync(new URL('../app/components/ChatInlineImages.tsx', import.meta.url), 'utf8');
const imageAst = ts.createSourceFile('images.tsx', imageSource, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const imageFunctions = imageAst.statements.filter((node) => ts.isFunctionDeclaration(node)
	&& ['inlineImage', 'extractChatInlineImages'].includes(node.name?.text));
const imageCode = ts.transpileModule(imageFunctions.map((node) => node.getText(imageAst)).join('\n').replaceAll('export ', ''), {
	compilerOptions: { target: ts.ScriptTarget.ES2022 },
}).outputText;
const extractImages = new Function('SAFE_IMAGE_TYPES', 'BASE64_PATTERN', `${imageCode}; return extractChatInlineImages;`)(
	new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']), /^[A-Za-z0-9+/]*={0,2}$/,
);
const bindings = {
	isAgentInjectedUserMessage, isHiddenAppServerUserMessage, isConfirmedLocalSubmission,
	appServerUserMessageGroups, redundantAppServerStarts,
	reconcileAcceptedUserMessages,
	compareEvents: compareChatEvents,
	eventIdentity: (row) => `${row.actionId}:${row.payload.seq}`,
	terminalChatActionStatuses: () => new Map(),
	extractChatInlineImages: extractImages, inlineImagesWithoutResources,
};
const reduce = new Function(...Object.keys(bindings), `${compiled}; return reduceAppServerEvents;`)(...Object.values(bindings));

test('Antigravity cumulative stream renders one answer while retaining Unicode deltas', () => {
  const events = [
    { type: 'item.updated', item: { id: 'reply', type: 'agent_message', text: '你', textDelta: true } },
    { type: 'item.updated', item: { id: 'reply', type: 'agent_message', text: '好', textDelta: true } },
    { method: 'item/completed', params: { item: { id: 'reply', type: 'agentMessage', text: '你好' } } },
  ].map((event, seq) => ({ actionId: 'agy-turn', stage: 'progress', payload: { seq, protocol: 'acp-v1', event } }));
  const live = reduce(events.slice(0, 2), 'Antigravity').filter(message => message.kind === 'assistant');
  assert.equal(live.length, 1); assert.equal(live[0].text, '你好');
  const completed = reduce(events, 'Antigravity').filter(message => message.kind === 'assistant');
  assert.equal(completed.length, 1); assert.equal(completed[0].text, '你好');
});

test('Antigravity separate turn messages do not overwrite each other', () => {
  const events = ['first', 'second'].map((text, seq) => ({ actionId: `turn-${seq}`, stage: 'progress',
    payload: { seq, protocol: 'acp-v1', event: { method: 'item/completed', params: { item: { id: 'same-native-id', type: 'agentMessage', text } } } } }));
  assert.deepEqual(reduce(events, 'Antigravity').filter(message => message.kind === 'assistant').map(message => message.text), ['first', 'second']);
});

test('Antigravity projected attachment history renders repeated text and image-only submissions separately', () => {
  const resources = [
    [{ resourceId: 'image', kind: 'image' }, { resourceId: 'file', kind: 'file' }],
    [{ resourceId: 'file', kind: 'file' }],
    [{ resourceId: 'image', kind: 'image' }],
  ];
  const events = resources.map((attachments, seq) => ({ actionId: `turn-${seq}`, stage: 'started',
    payload: { sessionId: 'agy-session', seq: 0, protocol: 'acp-v1', text: seq < 2 ? 'same text' : '', resources: attachments } }));
  const messages = reduce(events, 'Antigravity').filter(message => message.kind === 'user');
  assert.deepEqual(messages.map(message => message.text), ['same text', 'same text', '']);
  assert.deepEqual(messages.map(message => message.resources.map(resource => resource.resourceId)), [['image', 'file'], ['file'], ['image']]);
});
const claudeSource = fs.readFileSync(new URL('../app/tasks-claude-chat-panel.tsx', import.meta.url), 'utf8');
const claudeAst = ts.createSourceFile('claude.tsx', claudeSource, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const claudeReducer = claudeAst.statements.find((node) => ts.isFunctionDeclaration(node) && node.name?.text === 'reduceEvents');
const claudeCode = ts.transpileModule(claudeReducer.getText(claudeAst), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
const claudeBindings = { ...bindings, ...claudeProtocol, parseClaudeSkillInjection };
const reduceClaude = new Function(...Object.keys(claudeBindings), `${claudeCode}; return reduceEvents;`)(...Object.values(claudeBindings));

test('chat reducer hides bootstrap context from live and historical user items', () => {
	const user = '为什么出现 <environment_context> 这段信息？';
	const events = bootstrapMessages.flatMap((text, i) => [
		{ actionId: 'native', stage: 'started', payload: { seq: i * 3, text } },
		{ actionId: 'native', stage: 'progress', payload: { seq: i * 3 + 1, event: {
			method: 'item/started', params: { item: { type: 'userMessage', content: [{ type: 'text', text }] } },
		} } },
		{ actionId: 'native', stage: 'progress', payload: { seq: i * 3 + 2, event: {
			method: 'item/completed', params: { item: { type: 'userMessage', text } },
		} } },
	]);
	for (const provider of ['Codex', 'TraeX']) {
		assert.deepEqual(reduce(events, provider), []);
		const result = reduce([...events,
			{ actionId: 'native', stage: 'progress', payload: { seq: 100, event: {
				method: 'item/completed', params: { item: { type: 'userMessage', content: [{ type: 'input_text', text: user }] } },
			} } },
			{ actionId: 'native', stage: 'progress', payload: { seq: 101, event: {
				method: 'item/completed', params: { item: { type: 'agentMessage', text: '正常回复' } },
			} } },
		], provider);
		assert.deepEqual(result.map(({ kind, text }) => ({ kind, text })), [
			{ kind: 'user', text: user }, { kind: 'assistant', text: '正常回复' },
		]);
	}
});

test('TraeX first query hides system reminders during live delivery and replay without counting an extra turn', () => {
	const reminder = bootstrapMessages[0];
	for (const shape of ['started', 'item/started', 'item/completed', 'item.completed']) {
		const events = [reminder, 'hi'].map((text, seq) => {
			if (shape === 'started') return { actionId: 'first', stage: 'started', payload: { seq, text } };
			const item = { id: `message-${seq}`, type: 'userMessage', text };
			const event = shape === 'item.completed'
				? { type: shape, thread_id: 'traex-thread', item: { ...item, type: 'user_message' } }
				: { method: shape, params: { threadId: 'traex-thread', item } };
			return { actionId: 'first', stage: 'progress', payload: { seq, event } };
		});
		assert.deepEqual(reduce(events, 'TraeX').map(({ kind, text }) => ({ kind, text })), [{ kind: 'user', text: 'hi' }]);
		assert.equal(canonicalUserEventCount(events), 1);
	}
});

const nativeUser = (id, method, text, seq, threadId = 'thread-a') => ({
	actionId: 'run-a', stage: 'progress', receivedOrder: seq, createdAt: '2026-10-15T06:00:01.000Z',
	payload: { seq, sessionId: threadId, event: { method, params: { threadId, item: { id, type: 'userMessage', text } } } },
});
const userMessages = (events, provider = 'Codex') => reduce(events, provider).filter((message) => message.kind === 'user');

test('native user lifecycle, replay and completion-first delivery produce one stable bubble and count', () => {
	for (const provider of ['Codex', 'TraeX', 'Pi']) {
		const started = nativeUser('item-a', 'item/started', '补充', 1);
		const completed = nativeUser('item-a', 'item/completed', '补充要求', 2);
		const initial = userMessages([started], provider)[0];
		for (const events of [[started, completed], [completed, started], [started, completed, completed],
			[{ ...completed, payload: { ...completed.payload, seq: 0 } }, started]]) {
			const messages = userMessages(events, provider);
			assert.equal(messages.length, 1);
			assert.equal(messages[0].key, initial.key);
			assert.equal(messages[0].text, '补充要求');
			assert.equal(messages[0].occurredAt, started.createdAt);
			assert.equal(canonicalUserEventCount(events), 1);
		}
	}
});

test('different native IDs with equal text and identical item IDs in different threads remain distinct', () => {
	const events = [nativeUser('a', 'item/completed', '一样', 1), nativeUser('b', 'item/completed', '一样', 2),
		nativeUser('a', 'item/completed', '一样', 3, 'thread-b')];
	assert.equal(userMessages(events).length, 3);
	assert.equal(canonicalUserEventCount(events), 3);
});

test('session ID scopes legacy items across action attempts and completed-only events stay visible', () => {
	const first = nativeUser('a', 'item/started', '补充', 1);
	const second = nativeUser('a', 'item/completed', '补充完成', 2);
	delete first.payload.event.params.threadId;
	delete second.payload.event.params.threadId;
	second.actionId = 'another-attempt';
	assert.equal(userMessages([first, second]).length, 1);
	const legacy = [nativeUser(undefined, 'item/started', '相同', 0),
		nativeUser(undefined, 'item/completed', '相同', 1), nativeUser(undefined, 'item/completed', '相同', 2)];
	assert.equal(userMessages(legacy).length, 2);
	assert.equal(canonicalUserEventCount(legacy), 2);
	const otherTurn = nativeUser(undefined, 'item/completed', '相同', 1);
	otherTurn.actionId = 'another-turn';
	assert.equal(userMessages([legacy[1], otherTurn]).length, 2, 'legacy seq resets must not collapse separate turns');
});

test('legacy canonical starts pair one-to-one without swallowing an identical inserted message', () => {
	const canonical = { actionId: 'run-a', stage: 'started', payload: {
		seq: 0, sessionId: 'thread-a', text: '一样', resources: [{ resourceId: 'file-a', kind: 'file' }], mentions: [{ name: 'reference' }],
	}, createdAt: '2026-10-15T06:00:00.000Z' };
	const events = [canonical, nativeUser('a', 'item/started', '一样', 1), nativeUser('a', 'item/completed', '一样', 2),
		nativeUser('b', 'item/started', '一样', 3), nativeUser('b', 'item/completed', '一样', 4)];
	assert.equal(userMessages(events).length, 2);
	assert.equal(canonicalUserEventCount(events), 2);
	assert.deepEqual(userMessages(events)[0].resources, canonical.payload.resources);
	assert.deepEqual(userMessages(events)[0].mentions, canonical.payload.mentions);
	delete canonical.payload.sessionId;
	assert.equal(userMessages(events).length, 2, 'older started callbacks without session IDs still pair within their action');
	// The original prompt's native event may be missing. An explicit steer receipt
	// prevents its identical text from being mistaken for that prompt's echo.
	const missingOriginal = [canonical, events[3], events[4], {
		stage: 'message-accepted', payload: { messageId: 'delivery-b', nativeMessageId: 'b' },
	}];
	assert.equal(userMessages(missingOriginal).length, 2);
	assert.equal(canonicalUserEventCount(missingOriginal), 2);
	delete missingOriginal[3].payload.nativeMessageId;
	missingOriginal[1].payload.event.params.item.clientUserMessageId = 'delivery-b';
	assert.equal(userMessages(missingOriginal).length, 2, 'client message ID also identifies a known insertion');
});

test('explicit identities beat text and timestamps when pairing canonical/native sources', () => {
	const canonical = { stage: 'started', actionId: 'run-a', payload: {
		seq: 0, sessionId: 'thread-a', nativeMessageId: 'a', text: '原始正文',
	} };
	const events = [canonical, nativeUser('a', 'item/completed', '展开后的正文', 1), nativeUser('b', 'item/completed', '原始正文', 2)];
	assert.deepEqual(userMessages(events).map((message) => message.text), ['原始正文', '原始正文']);
	assert.equal(canonicalUserEventCount(events), 2);
});

test('image-only and mixed native user items keep one gallery across lifecycle replay', () => {
	const image = { type: 'input_image', image_url: 'data:image/png;base64,YQ==' };
	for (const text of ['', '看图']) {
		const started = nativeUser('image-a', 'item/started', text, 1);
		const completed = nativeUser('image-a', 'item/completed', text, 2);
		started.payload.event.params.item.content = [image];
		completed.payload.event.params.item.content = [image];
		const events = [started, completed, completed];
		const messages = userMessages(events);
		assert.equal(messages.length, 1);
		assert.equal(messages[0].images.length, 1);
		assert.equal(canonicalUserCount(messages), canonicalUserEventCount(events));
		assert.equal(reduce(events, 'Codex').length, 1);
	}
});

test('legacy canonical attachments keep native visuals when byte identity is unavailable', () => {
	const completed = nativeUser('image-a', 'item/completed', '看图', 1);
	completed.payload.event.params.item.content = [{ type: 'input_image', image_url: 'data:image/png;base64,YQ==' }];
	const canonical = { stage: 'started', actionId: 'run-a', payload: {
		seq: 0, sessionId: 'thread-a', text: '看图', resources: [{ resourceId: 'image-a', kind: 'image' }],
	} };
	const messages = reduce([canonical, completed], 'Codex');
	assert.equal(messages.length, 1);
	assert.deepEqual(messages[0].resources, canonical.payload.resources);
	assert.deepEqual(messages[0].images, [{ dataUrl: 'data:image/png;base64,YQ==', mimeType: 'image/png' }]);
});

test('normalized historical user items and live lifecycle events share the same identity', () => {
	const live = nativeUser('a', 'item/started', '补充', 1);
	const history = { stage: 'progress', actionId: 'history-a', payload: { seq: 2, event: {
		type: 'item.completed', thread_id: 'thread-a', item: { id: 'a', type: 'user_message', text: '补充完成' },
	} } };
	assert.deepEqual(userMessages([live, history]).map((message) => message.text), ['补充完成']);
	assert.equal(canonicalUserEventCount([live, history]), 1);
});

test('lifecycle text updates cannot prematurely acknowledge an optimistic user message', () => {
	const optimistic = { stage: 'started', actionId: 'new-run', payload: {
		text: '待提交', localSubmission: true, baselineUserCount: 1,
	} };
	const events = [nativeUser('a', 'item/started', '旧', 1), nativeUser('a', 'item/completed', '旧消息', 2)];
	assert.equal(isConfirmedLocalSubmission(optimistic, [...events, optimistic]), false);
	assert.equal(userMessages([...events, optimistic]).length, 2);
	events.push(nativeUser('b', 'item/completed', '待提交', 3));
	assert.equal(isConfirmedLocalSubmission(optimistic, [...events, optimistic]), true);
	assert.equal(userMessages([...events, optimistic]).length, 2);
});

test('native handoff keeps optimistic attachments when the live started callback is missing', () => {
	const optimistic = { stage: 'started', actionId: 'run-a', payload: {
		seq: 0, text: '看图', localSubmission: true, baselineUserCount: 0,
		resources: [{ resourceId: 'image-a', kind: 'image' }], mentions: [{ name: 'reference' }],
	} };
	const native = nativeUser('image-a', 'item/completed', '看图', 1);
	native.payload.event.params.item.content = [{ type: 'input_image', image_url: 'data:image/png;base64,YQ==' }];
	const events = [optimistic, native];
	const messages = userMessages(events);
	assert.equal(messages.length, 1);
	assert.deepEqual(messages[0].resources, optimistic.payload.resources);
	assert.deepEqual(messages[0].mentions, optimistic.payload.mentions);
	assert.deepEqual(messages[0].images, [{ dataUrl: 'data:image/png;base64,YQ==', mimeType: 'image/png' }]);
	assert.equal(canonicalUserEventCount(events), 1);
});

const acceptance = (messageId, text = '补充要求', extra = {}) => ({
	stage: 'message-accepted', receivedOrder: 3, createdAt: '2026-10-15T06:00:01.000Z',
	payload: { messageId, nativeMessageId: messageId, text, ...extra },
});

test('accepted insertion is a normal user bubble before native events arrive, with one canonical count', () => {
	const accepted = acceptance('insert-a');
	const initial = userMessages([accepted]);
	assert.equal(initial.length, 1);
	assert.equal(initial[0].text, '补充要求');
	assert.equal(canonicalUserEventCount([accepted]), 1);
	const native = nativeUser('insert-a', 'item/completed', '补充要求', 4);
	const messages = userMessages([accepted, native, native]);
	assert.equal(messages.length, 1);
	assert.equal(messages[0].key, initial[0].key);
	assert.equal(canonicalUserEventCount([accepted, native]), 1);
});

test('Codex clientId joins a distinct native item to its receipt across lifecycle and arrival order', () => {
	for (const field of ['clientId', 'clientUserMessageId', 'client_user_message_id']) {
		for (const completedOnly of [false, true]) {
			const accepted = acceptance('delivery-a', '看图', {
				resources: [{ resourceId: 'image-a', kind: 'image' }], mentions: [{ name: 'reference' }],
			});
			const started = nativeUser('native-a', 'item/started', '看图', 4);
			const completed = nativeUser('native-a', 'item/completed', '看图', 5);
			started.payload.event.params.item[field] = completedOnly ? null : 'delivery-a';
			completed.payload.event.params.item[field] = 'delivery-a';
			const initial = userMessages([accepted])[0];
			for (const events of [[accepted, completed], [completed, accepted],
				[accepted, started, completed, completed], [completed, accepted, started]]) {
				const messages = userMessages(events);
				assert.equal(messages.length, 1, `${field}, completedOnly=${completedOnly}`);
				assert.equal(messages[0].key, initial.key);
				assert.deepEqual(messages[0].resources, accepted.payload.resources);
				assert.deepEqual(messages[0].mentions, accepted.payload.mentions);
				assert.ok(messages[0].nativeMessageIds.includes('native-a'));
				assert.ok(messages[0].nativeMessageIds.includes('delivery-a'));
				assert.equal(canonicalUserEventCount(events), 1);
			}
		}
	}
});

test('clientId keeps equal original prompts and separate insertions distinct', () => {
	const original = { stage: 'started', actionId: 'run-a', payload: { seq: 0, text: '补充要求' } };
	const events = [original];
	for (const id of ['a', 'b']) {
		const native = nativeUser(`native-${id}`, 'item/completed', '补充要求', events.length);
		native.payload.event.params.item.clientId = `delivery-${id}`;
		events.push(acceptance(`delivery-${id}`), native);
	}
	assert.equal(userMessages(events).length, 3);
	assert.equal(canonicalUserEventCount(events), 3);
});

test('receipt metadata survives native text and local-image events in either arrival order', () => {
	const accepted = acceptance('insert-a', '看图', {
		resources: [{ resourceId: 'image-a', kind: 'image' }, { resourceId: 'file-a', kind: 'file' }],
		mentions: [{ name: 'reference' }],
	});
	const native = nativeUser('insert-a', 'item/completed', '看图', 4);
	native.payload.event.params.item.content = [{ type: 'localImage', path: '/private/image.png' }];
	for (const events of [[accepted, native], [native, accepted]]) {
		const messages = userMessages(events);
		assert.equal(messages.length, 1);
		assert.deepEqual(messages[0].resources, accepted.payload.resources);
		assert.deepEqual(messages[0].mentions, accepted.payload.mentions);
	}
	accepted.payload.text = '';
	native.payload.event.params.item.text = '';
	assert.deepEqual(userMessages([accepted, native])[0].resources, accepted.payload.resources);
});

test('accepted insertions do not absorb an identical original prompt or a different accepted message ID', () => {
	const original = { stage: 'started', actionId: 'run-a', createdAt: '2026-10-15T06:00:01.000Z', payload: { seq: 0, text: '补充要求' } };
	const first = acceptance('insert-a');
	const second = acceptance('insert-b');
	assert.equal(userMessages([original, first, second]).length, 3);
	assert.equal(canonicalUserEventCount([original, first, second]), 3);
});

test('slow callbacks within the same action cannot duplicate the original user message or drop its resources', () => {
	const resources = [{ resourceId: 'image-a', kind: 'image' }];
	const canonical = { actionId: 'run-a', stage: 'started', createdAt: '2026-10-15T06:00:00.000Z',
		payload: { seq: 0, sessionId: 'thread-a', text: '看图', resources } };
	const native = nativeUser('a', 'item/completed', '看图', 1);
	native.createdAt = '2026-10-15T06:00:10.000Z';
	for (const local of [false, true]) {
		canonical.payload.localSubmission = local;
		canonical.payload.baselineUserCount = 0;
		const events = [canonical, native];
		assert.equal(userMessages(events).length, 1);
		assert.deepEqual(userMessages(events)[0].resources, resources);
		assert.equal(canonicalUserEventCount(events), 1);
	}
});

test('TraeX joins its first native input to the Weacon start even when the two message IDs differ', () => {
	const user = { name: 'Sender' };
	const resources = [{ resourceId: 'file-a', kind: 'file' }];
	const protocol = 'traex-app-server-v2';
	const start = { actionId: 'run-a', stage: 'started',
		payload: { seq: 0, protocol, sessionId: 'thread-a', messageId: 'request-a', text: 'hi', actor: user, resources } };
	const turn = { actionId: 'run-a', stage: 'progress',
		payload: { seq: 1, protocol, sessionId: 'thread-a', event: { method: 'turn/started',
			params: { threadId: 'thread-a', turn: { id: 'turn-a', items: [] } } } } };
	const native = (id, method, seq) => {
		const row = nativeUser(id, method, 'hi', seq);
		row.payload.protocol = protocol;
		row.payload.sessionId = 'thread-a';
		row.payload.event.params.turnId = 'turn-a';
		return row;
	};
	const first = native('native-a', 'item/started', 2);
	const completed = native('native-a', 'item/completed', 3);
	const appended = native('native-b', 'item/completed', 8);
	const warning = { ...turn, payload: { ...turn.payload, seq: 2,
		event: { method: 'configWarning', params: { threadId: 'thread-a' } } } };
	const firstAfterWarning = native('native-a', 'item/started', 3);
	firstAfterWarning.payload.event.params.item.content = [{ type: 'text', text: 'hi with provider context' }];
	for (const events of [[start, turn, first], [completed, first, turn, start], [start, turn, warning, firstAfterWarning]]) {
		const messages = userMessages(events, 'TraeX');
		assert.equal(messages.length, 1);
		assert.equal(messages[0].text, 'hi');
		assert.deepEqual(messages[0].actor, user);
		assert.deepEqual(messages[0].resources, resources);
		assert.deepEqual(messages[0].clientMessageIds, ['request-a']);
		assert.ok(messages[0].nativeMessageIds.includes('native-a'));
		assert.equal(canonicalUserEventCount(events), 1);
	}
	const otherTurn = native('native-b', 'item/started', 2);
	otherTurn.payload.event.params.turnId = 'turn-b';
	for (const events of [[start, turn, first, completed, appended], [start, turn, appended], [start, turn, otherTurn]]) {
		const messages = userMessages(events, 'TraeX');
		assert.equal(messages.length, 2);
		assert.ok(messages[1].nativeMessageIds.includes('native-b'));
		assert.equal(canonicalUserEventCount(events), 2);
	}
});

test('native snapshot and retained acceptance reconcile one-to-one while preserving metadata', () => {
	const accepted = acceptance('insert-a', '补充要求', { resources: [{ resourceId: 'file-a', kind: 'file' }] });
	const history = { stage: 'started', actionId: 'native-session', createdAt: accepted.createdAt,
		payload: { native: true, seq: 0, sessionId: 'thread-a', text: '补充要求' } };
	const native = nativeUser('insert-a', 'item/completed', '补充要求', 4);
	for (const events of [[history, accepted], [history, accepted, native]]) {
		const messages = userMessages(events);
		assert.equal(messages.length, 1);
		assert.deepEqual(messages[0].resources, accepted.payload.resources);
		assert.equal(canonicalUserEventCount(events), 1);
	}
});

test('Claude accepted insertion becomes one user bubble across raw text, resource and image parts', () => {
	const accepted = acceptance('claude-user-a', '看图', { resources: [{ resourceId: 'image-a', kind: 'image' }] });
	const initial = reduceClaude([accepted]);
	assert.equal(initial.length, 1);
	const native = { stage: 'progress', actionId: 'run-a', receivedOrder: 4, createdAt: accepted.createdAt,
		payload: { seq: 4, event: { type: 'user', uuid: 'claude-user-a', weaconResources: accepted.payload.resources,
			message: { content: [{ type: 'text', text: '看图' }, { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'YQ==' } }] } } } };
	for (const events of [[accepted, native], [native, accepted]]) {
		const messages = reduceClaude(events);
		assert.equal(messages.length, 1);
		assert.equal(messages[0].key, initial[0].key);
		assert.deepEqual(messages[0].resources, accepted.payload.resources);
		assert.deepEqual(messages[0].images, [{ dataUrl: 'data:image/png;base64,YQ==', mimeType: 'image/png' }]);
	}
});

test('Claude native history IDs replace accepted bubbles without losing attachment metadata', () => {
	const accepted = acceptance('claude-user-a', '补充要求', { resources: [{ resourceId: 'file-a', kind: 'file' }] });
	const history = { stage: 'started', actionId: 'history', createdAt: accepted.createdAt,
		payload: { native: true, nativeMessageId: 'claude-user-a', seq: 0, text: '补充要求' } };
	const messages = reduceClaude([accepted, history]);
	assert.equal(messages.length, 1);
	assert.deepEqual(messages[0].resources, accepted.payload.resources);
});

test('an accepted insertion cannot acknowledge an unrelated optimistic ordinary send', () => {
	const optimistic = { stage: 'started', actionId: 'run-a', payload: {
		seq: 0, localSubmission: true, baselineUserCount: 0, text: '原始问题',
	} };
	const accepted = acceptance('insert-a');
	assert.equal(isConfirmedLocalSubmission(optimistic, [optimistic, accepted]), false);
	assert.equal(userMessages([optimistic, accepted]).length, 2);
	const native = nativeUser('original-a', 'item/completed', '原始问题', 4);
	assert.equal(isConfirmedLocalSubmission(optimistic, [optimistic, accepted, native]), true);
	assert.equal(userMessages([optimistic, accepted, native]).length, 2);
});
