import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import ts from 'typescript';
import * as policy from '../module/local-chats/policy.mjs';

function load(file, modules) {
	const exports = {};
	const source = readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
	const code = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText;
	new Function('exports', 'require', code)(exports, (name) => {
		if (!(name in modules)) throw new Error(`missing mock: ${name}`);
		return modules[name];
	});
	return exports;
}
const json = { NextResponse: { json: (body, init) => Response.json(body, init) } };
function fixture(provider = 'codex') {
	const f = { identity: { ssoId: 'owner' }, calls: [], published: [], owner: true,
		chat: { chat_id: 'chat-local', task_id: 'task-local', owner_sso_id: 'owner', session_id: 'native-session', provider, chat_kind: 'local-chat' },
		task: { task_id: 'task-local', agent_id: 'agent', workspace_kind: 'local' },
		binding: { folder_id: 'local-folder', owner_sso_id: 'owner', task_id: 'task-local', agent_id: 'agent', provider, native_session_id: 'native-session', locator_id: 'locator', provider_home_key: 'home' },
		response: { ok: true, status: 200, body: { ok: true, result: { supported: true, canSend: true, active: false, runId: 'a'.repeat(64) } } } };
	const service = load('module/local-chats/control.ts', { 'server-only': {},
		'../auth/users': { getUserBySsoId: async () => ({ username: 'owner', email: 'owner@example.test' }) },

		'node:crypto': { randomUUID },

		'../agents/access': { requireDevboxOwner: async () => { if (!f.owner) throw Object.assign(new Error('denied'), { status: 404 }); } },
		'../agents/registry': { dispatchAction: async (...args) => { f.calls.push(args); return f.response; } },
		'../tasks/registry': { getChatById: async () => f.chat, getTaskForChatOwner: async () => f.task },
		'../tasks/providers': { providerAction: value => `task-chat-send-${value}` }, './policy.mjs': policy,
		'./index': { getLocalChatBinding: async () => f.binding },
		'./folder-archive': { isLocalFolderArchived: async () => Boolean(f.archived) },
		'../tasks/bus': { publishChatEvent: (event) => f.published.push(event) },
	});
	f.route = load('app/api/tasks/chat/[chatId]/local-control/route.ts', {
		'next/server': json, 'next/headers': { cookies: () => ({ get: () => ({ value: 'cookie' }) }) },
		'@/module/auth': { SESSION_COOKIE_NAME: 'session', parseSession: () => f.identity },
		'@/module/local-chats/control': service,
	});
	return f;
}
const params = { params: { chatId: 'chat-local' } };
const request = (body) => new Request('http://fixture/api/chat', body ? { method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json' } } : {});
const input = () => ({ text: '继续本地对话', messageId: randomUUID(), intent: 'send', expectedRunId: 'a'.repeat(64) });

test('the local endpoint authorizes chat, device, provider and exact binding before dispatch', async () => {
	for (const mutate of [f => { f.identity = null; }, f => { f.identity = { ssoId: 'viewer' }; },
		f => { f.owner = false; }, f => { f.binding.hidden_at = 'now'; }, f => { f.chat.chat_kind = 'task-chat'; },
		f => { f.binding.native_session_id = 'other'; }, f => { f.binding.agent_id = 'other'; }]) {
		const f = fixture(); mutate(f);
		assert.ok((await f.route.GET(request(), params)).status >= 400);
		assert.ok((await f.route.POST(request(input()), params)).status >= 400);
		assert.equal(f.calls.length, 0);
	}
	for (const provider of ['claude-code', 'pi']) {
		const readonly = fixture(provider);
		assert.equal((await readonly.route.GET(request(), params)).status, 403);
		assert.equal((await readonly.route.POST(request(input()), params)).status, 403);
		assert.equal(readonly.calls.length, 0);
	}
});

test('local Providers use their own actions; browser routing/configuration fields are ignored', async () => {
	for (const provider of ['codex', 'traex', 'dsh', 'antigravity']) {
		const f = fixture(provider);
		assert.equal((await f.route.GET(request(), params)).status, 200);
		const submission = input();
		f.response.body = { ok: true, result: { delivery: { messageId: submission.messageId, status: 'accepted' } } };
		assert.equal((await f.route.POST(request({ ...submission, taskId: 'evil', sessionId: 'evil', provider: 'evil', model: 'evil', fullAccess: true }), params)).status, 200);
		const [agentId, action, options] = f.calls.at(-1);
		assert.equal(agentId, 'agent');
		assert.equal(action.type, `task-chat-send-${provider}`);
		assert.equal(options.localChatControl, true);
		assert.equal(action.payload.operation, 'local-send');
		assert.equal(action.payload.taskId, 'task-local');
		assert.equal(action.payload.sessionId, 'native-session');
		assert.equal(action.payload.fullAccess, undefined);
		assert.equal(action.payload.model, undefined);
		assert.deepEqual(f.published.map(event => event.stage), ['local-chat-updated']);
	}
});

test('old Agents remain read-only and ambiguous sends only expose a queryable unknown receipt', async () => {
	const f = fixture();
	f.response = { ok: false, status: 200, body: { ok: false, error: 'LOCAL_CHAT_READ_ONLY' } };
	assert.equal((await (await f.route.GET(request(), params)).json()).supported, false);
	f.response = { ok: false, status: 504, body: null };
	const message = input();
	const response = await f.route.POST(request(message), params);
	assert.equal(response.status, 202);
	assert.equal((await response.json()).delivery.status, 'unknown');
	f.response.notDispatched = true;
	assert.equal((await (await f.route.POST(request(message), params)).json()).delivery.status, 'unknown');
	const offlineQuery = new Request(`http://fixture/api/chat?messageId=${message.messageId}`);
	assert.equal((await (await f.route.GET(offlineQuery, params)).json()).delivery.status, 'unknown');
	f.response = { ok: false, status: 200, body: { ok: false, result: { delivery: { messageId: message.messageId, status: 'unknown' } } } };
	const query = new Request(`http://fixture/api/chat?messageId=${message.messageId}`);
	assert.equal((await f.route.GET(query, params)).status, 202);
	assert.equal(f.calls.at(-1)[1].payload.operation, 'local-receipt');
	assert.equal(f.published.length, 0);
});

test('malformed inputs and slash commands never reach the device', async () => {
	for (const extra of [{ text: '/compact' }, { text: '' }, { text: 'x'.repeat(32001) }, { messageId: 'wrong' }, { intent: 'command' }, { expectedRunId: '' }]) {
		const f = fixture();
		assert.equal((await f.route.POST(request({ ...input(), ...extra }), params)).status, 400);
		assert.equal(f.calls.length, 0);
	}
});

test('a receipt for a different message cannot confirm or clear the submitted input', async () => {
	const f = fixture();
	f.response.body = { ok: true, result: { delivery: { messageId: randomUUID(), status: 'accepted' } } };
	const response = await f.route.POST(request(input()), params);
	assert.equal(response.status, 202);
	assert.equal((await response.json()).delivery.status, 'unknown');
	assert.equal(f.published.length, 0);
});

test('ordinary action dispatch cannot bypass read-only policy through payload fields', async () => {
	const access = load('module/local-chats/access.ts', { 'server-only': {}, 'next/server': json, './policy.mjs': policy,
		'../tasks/chat-creation-links': load('module/tasks/chat-creation-links.ts', { 'server-only': {}, '../rds/schema': {} }),
		'../rds': { queryOneWeaconRow: async () => ({ chat_kind: 'local-chat', workspace_kind: 'local' }) } });
	for (const provider of ['codex', 'traex', 'dsh', 'antigravity']) for (const operation of ['local-control', 'local-send', 'local-receipt']) {
		const action = { type: `task-chat-send-${provider}`, payload: { operation, chatId: 'chat-local', localChatControl: true } };
		await assert.rejects(access.assertManagedActionTarget(action), { code: 'LOCAL_CHAT_READ_ONLY' });
		await access.assertManagedActionTarget(action, true);
	}
	await assert.rejects(access.assertManagedActionTarget({ type: 'task-chat-send-codex', payload: { operation: 'turn', chatId: 'chat-local' } }, true), { code: 'LOCAL_CHAT_READ_ONLY' });
});


test('archived folders block capabilities and sends but retain pending receipt queries', async () => {
  const f = fixture(); f.archived = true;
  assert.equal((await f.route.GET(request(), params)).status, 409);
  const submission = input();
  assert.equal((await f.route.POST(request(submission), params)).status, 409);
  assert.equal(f.calls.length, 0);
  f.response.body = { ok: true, result: { delivery: { messageId: submission.messageId, status: 'accepted' } } };
  assert.equal((await f.route.GET(new Request(`http://fixture/api/chat?messageId=${submission.messageId}`), params)).status, 200);
  assert.equal(f.calls[0][1].payload.operation, 'local-receipt');
});
