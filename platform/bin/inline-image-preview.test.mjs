import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import ts from 'typescript';
import { allowedAbsoluteImageRoot } from '../app/lib/localImagePath.mjs';

const source = fs.readFileSync(new URL('../app/api/resources/preview/route.ts', import.meta.url), 'utf8');
const code = ts.transpileModule(source, {
	compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
}).outputText;

function fixture({ loggedIn = true, ownsChat = true, shared = false } = {}) {
	const reads = [];
	const readOptions = [];
	const viewerSsoId = shared ? 'guest' : 'owner';
	const bytes = Buffer.alloc(1024 * 1024 + 19, 123);
	bytes.set(Buffer.from('89504e470d0a1a0a', 'hex'));
	const modules = {
		'node:path': path,
		'next/headers': { cookies: () => ({ get: () => loggedIn ? { value: 'session' } : undefined }) },
		'next/server': { NextResponse: { json: (body, init) => Response.json(body, init) } },
		'@/module/auth': { SESSION_COOKIE_NAME: 'session', parseSession: () => ({ ssoId: viewerSsoId }) },
		'@/module/tasks/registry': {
			getChat: async (owner, chatId) => ownsChat && owner === 'owner' && chatId === 'chat-1'
				? { chat_id: 'chat-1', task_id: 'task-1', owner_sso_id: 'owner' } : null,
			getChatForOperator: async (owner, chatId, options) => {
				assert.equal(ownsChat, false, 'owner preview must not fall through to shared authorization');
				assert.equal(owner, viewerSsoId);
				assert.equal(chatId, 'chat-1');
				assert.deepEqual(options, { allowSharedContinue: true });
				return shared ? { chat_id: 'chat-1', task_id: 'task-1', owner_sso_id: 'owner', viewer_access: 'shared', allow_shared_continue: true } : null;
			},
			getTaskForChatOwner: async (owner, taskId) => {
				assert.equal(owner, 'owner');
				assert.equal(taskId, 'task-1');
				return { task_id: taskId, agent_id: 'agent-1' };
			},
		},
		'@/module/agents/registry': { getAgent: async (agentId) => {
			assert.equal(shared, true, 'owner preview must not borrow shared Agent access');
			assert.equal(agentId, 'agent-1');
			return { owner_sso_id: 'owner' };
		} },
		'@/app/lib/localImagePath.mjs': { allowedAbsoluteImageRoot },
		'@/module/agents/files': {
			readAgentBinaryChunk: async () => { assert.fail('shared relative previews must use the constrained file reader'); },
			readAgentFileBinaryChunk: async (identity, agentId, absolutePath, allowedRoot, offset = 0, length = 1024 * 1024, allowReverse = false) => {
				assert.equal(allowReverse, shared, 'only explicit shared access enables reverse transport');
				assert.equal(shared ? identity : identity.ssoId, 'owner');
				readOptions.push({ allowReverse });
				assert.equal(agentId, 'agent-1');
				reads.push({ absolutePath, allowedRoot, offset });
				const data = bytes.subarray(offset, offset + Math.min(length, 1024 * 1024));
				return { exists: true, size: bytes.length, dataBase64: data.toString('base64') };
			},
		},
	};
	const api = {};
	new Function('exports', 'require', code)(api, (name) => {
		assert.ok(Object.hasOwn(modules, name), `unexpected module ${name}`);
		return modules[name];
	});
	return {
		reads, readOptions, bytes,
		getRelative: (resourcePath, headers) => api.GET(new Request(`http://weacon.test/weacon/api/resources/preview?${new URLSearchParams({
			chatId: 'chat-1', path: resourcePath, format: 'image',
		})}`, { headers })),
		get: (absolutePath, headers) => api.GET(new Request(`http://weacon.test/weacon/api/resources/preview?${new URLSearchParams({
			chatId: 'chat-1', absolutePath, format: 'image',
		})}`, { headers })),
	};
}

test('inline preview serves generated and uploaded PNGs across chunk boundaries', async () => {
	for (const [absolutePath, root] of [
		['/workspace/home/user/.weacon/tasks/task-1/sessions/codex/generated_images/thread/output.png', '~/.weacon/tasks/task-1/sessions/codex/generated_images'],
		['/home/user/.weacon/tmp/resource/chat-1/upload.png', '~/.weacon/tmp/resource/chat-1'],
	]) {
		const f = fixture();
		const response = await f.get(absolutePath);
		assert.equal(response.status, 200);
		assert.equal(response.headers.get('Content-Type'), 'image/png');
		assert.equal(response.headers.get('Content-Length'), String(f.bytes.length));
		assert.deepEqual(Buffer.from(await response.arrayBuffer()), f.bytes);
		assert.deepEqual(f.reads, [0, 1024 * 1024].map((offset) => ({ absolutePath, allowedRoot: root, offset })));
	}
});

test('generated image range reads keep the same allowed root', async () => {
	const f = fixture();
	const absolutePath = '/home/user/.weacon/tasks/task-1/sessions/codex/generated_images/thread/output.png';
	const response = await f.get(absolutePath, { Range: 'bytes=1048576-' });
	assert.equal(response.status, 206);
	assert.equal(response.headers.get('Content-Range'), `bytes 1048576-${f.bytes.length - 1}/${f.bytes.length}`);
	assert.deepEqual(Buffer.from(await response.arrayBuffer()), f.bytes.subarray(1024 * 1024));
	assert.equal(f.reads.length, 2);
	assert.ok(f.reads.every((read) => read.allowedRoot === '~/.weacon/tasks/task-1/sessions/codex/generated_images'));
});

test('inline preview rejects other task/chat paths before dispatch', async () => {
	const f = fixture();
	for (const absolutePath of [
		'/home/user/.weacon/tasks/task-2/sessions/codex/generated_images/thread/output.png',
		'/home/user/.weacon/tasks/task-1/sessions/codex/generated_images/../sessions/private.png',
		'/home/user/.weacon/tmp/resource/chat-2/upload.png',
		'/home/user/.weacon/tmp/resource/chat-1/../chat-2/upload.png',
	]) {
		assert.equal((await f.get(absolutePath)).status, 403, absolutePath);
	}
	assert.equal(f.reads.length, 0);
});

test('inline image paths reject unauthenticated or unauthorized callers', async () => {
	const absolutePath = '/home/user/.weacon/tasks/task-1/sessions/codex/generated_images/thread/output.png';
	for (const [options, status] of [[{ loggedIn: false }, 401], [{ ownsChat: false }, 404]]) {
		const f = fixture(options);
		assert.equal((await f.get(absolutePath)).status, status);
		assert.equal(f.reads.length, 0);
	}
});


test('shared preview constrains every relative resource chunk to this Task or Chat root', async () => {
  for (const [resourcePath, root] of [
    ['tasks/task-1/worktree/repo/output.png', '~/.weacon/tasks/task-1/worktree'],
    ['tasks/task-1/sessions/codex/generated_images/thread/output.png', '~/.weacon/tasks/task-1/sessions/codex/generated_images'],
    ['tmp/resource/chat-1/upload.png', '~/.weacon/tmp/resource/chat-1'],
  ]) {
    const f = fixture({ ownsChat: false, shared: true });
    const response = await f.getRelative(resourcePath);
    assert.equal(response.status, 200, resourcePath);
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), f.bytes);
    assert.deepEqual(f.reads, [0, 1024 * 1024].map((offset) => ({ absolutePath: `~/.weacon/${resourcePath}`, allowedRoot: root, offset })));
    assert.deepEqual(f.readOptions, [{ allowReverse: true }, { allowReverse: true }]);
  }
});

test('shared range reads preserve the allowed root and reverse capability across every read', async () => {
  const f = fixture({ ownsChat: false, shared: true });
  const resourcePath = 'tasks/task-1/worktree/repo/output.png';
  const response = await f.getRelative(resourcePath, { Range: 'bytes=1048576-' });
  assert.equal(response.status, 206);
  assert.equal(response.headers.get('Content-Range'), `bytes 1048576-${f.bytes.length - 1}/${f.bytes.length}`);
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), f.bytes.subarray(1024 * 1024));
  assert.deepEqual(f.reads.map((read) => read.offset), [0, 1024 * 1024]);
  assert.ok(f.reads.every((read) => read.allowedRoot === '~/.weacon/tasks/task-1/worktree'));
  assert.ok(f.readOptions.every((options) => options.allowReverse === true));
});

test('shared absolute images reject arbitrary tmp while owner default tmp preview remains supported', async () => {
  const shared = fixture({ ownsChat: false, shared: true });
  assert.equal((await shared.get('/tmp/codex/output.png')).status, 403);
  assert.equal(shared.reads.length, 0);
  const owner = fixture();
  const response = await owner.get('/tmp/codex/output.png');
  assert.equal(response.status, 200);
  await response.arrayBuffer();
  assert.ok(owner.reads.every((read) => read.allowedRoot === '/tmp'));
  assert.ok(owner.readOptions.every((options) => options.allowReverse === false));
});

test('shared absolute current-Task image preview pins the root and enables only shared reverse reads', async () => {
  const f = fixture({ ownsChat: false, shared: true });
  const absolutePath = '/home/user/.weacon/tasks/task-1/worktree/repo/output.png';
  const response = await f.get(absolutePath);
  assert.equal(response.status, 200);
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), f.bytes);
  assert.deepEqual(f.reads, [0, 1024 * 1024].map((offset) => ({ absolutePath, allowedRoot: '~/.weacon/tasks/task-1/worktree', offset })));
  assert.ok(f.readOptions.every((options) => options.allowReverse === true));
});

test('shared relative previews reject other Tasks, Chats and adjacent directory names before reading', async () => {
  const f = fixture({ ownsChat: false, shared: true });
  for (const resourcePath of [
    'tasks/task-2/worktree/private.png',
    'tasks/task-2/sessions/codex/generated_images/private.png',
    'tasks/task-1/worktree-copy/private.png',
    'tasks/task-1/sessions/codex/generated_images-copy/private.png',
    'tmp/resource/chat-2/private.png',
    'tmp/resource/chat-1-copy/private.png',
  ]) assert.equal((await f.getRelative(resourcePath)).status, 403, resourcePath);
  assert.equal((await f.getRelative('tasks/task-1/worktree/../sessions/private.png')).status, 400);
  assert.equal(f.reads.length, 0);
});
