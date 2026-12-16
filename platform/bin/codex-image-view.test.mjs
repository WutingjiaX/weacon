import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { allowedAbsoluteImageRoot } from '../app/lib/localImagePath.mjs';

const platformRoot = path.resolve(import.meta.dirname, '..');
const previewRoute = fs.readFileSync(path.join(platformRoot, 'app/api/resources/preview/route.ts'), 'utf8');

test('Codex absolute image preview is limited to tmp and the current task worktree', () => {
	assert.equal(allowedAbsoluteImageRoot('/tmp/codex/output.png', 'task-1'), '/tmp');
	assert.equal(
		allowedAbsoluteImageRoot('/workspace/home/user/.weacon/tasks/task-1/worktree/repo/output.png', 'task-1'),
		'~/.weacon/tasks/task-1/worktree',
	);
	assert.equal(allowedAbsoluteImageRoot('/workspace/home/user/.weacon/tasks/task-2/worktree/output.png', 'task-1'), null);
	assert.equal(allowedAbsoluteImageRoot('/workspace/home/user/.weacon/tasks/task-1/worktree-copy/output.png', 'task-1'), null);
	assert.equal(allowedAbsoluteImageRoot('/etc/secret.png', 'task-1'), null);
});

test('generated images and uploaded images use task and chat scoped roots', () => {
	for (const home of ['/home/user', '/workspace/home/user']) {
		assert.equal(
			allowedAbsoluteImageRoot(`${home}/.weacon/tasks/task-1/sessions/codex/generated_images/thread/output.png`, 'task-1', 'chat-1'),
			'~/.weacon/tasks/task-1/sessions/codex/generated_images',
		);
		assert.equal(
			allowedAbsoluteImageRoot(`${home}/.weacon/tmp/resource/chat-1/upload.png`, 'task-1', 'chat-1'),
			'~/.weacon/tmp/resource/chat-1',
		);
	}
});

test('image roots reject other tasks, chats, adjacent directories and traversal', () => {
	for (const suffix of [
		'tasks/task-2/sessions/codex/generated_images/thread/output.png',
		'tasks/task-1/sessions/codex/generated_images-copy/output.png',
		'tasks/task-1/sessions/codex/generated_images/../sessions/secret.png',
		'tasks/task-1/sessions/codex/sessions/secret.png',
		'tasks/task-1/worktree/../sessions/secret.png',
		'tmp/resource/chat-2/upload.png',
		'tmp/resource/chat-1-copy/upload.png',
		'tmp/resource/chat-1/../chat-2/upload.png',
	]) {
		assert.equal(allowedAbsoluteImageRoot(`/home/user/.weacon/${suffix}`, 'task-1', 'chat-1'), null, suffix);
	}
	assert.equal(allowedAbsoluteImageRoot('/home/user/.weacon/tmp/resource/chat-1/upload.png', 'task-1'), null);
});

test('Codex image preview applies the allowed root to every Agent read', () => {
	assert.match(previewRoute, /allowedAbsoluteImageRoot\(absolutePath, task\.task_id, chat\.chat_id, !shared\)/);
	assert.match(previewRoute, /readAgentFileBinaryChunk\(access, task\.agent_id, absolutePath, allowedRoot, 0, 1024 \* 1024, shared\)/);
	assert.match(previewRoute, /readAgentFileBinaryChunk\(access, task\.agent_id, absolutePath, allowedRoot, offset, remaining, shared\)/);
	assert.match(previewRoute, /图片仅支持当前工作区、任务生成图、当前会话附件或 \/tmp 路径/);
});
