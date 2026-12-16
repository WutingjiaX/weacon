import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const platformRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (relativePath) => fs.readFileSync(path.join(platformRoot, relativePath), 'utf8');
const { normalizeClaudeBackgroundTasks } = await import('../app/components/claude-background-task-state.ts');

test('Claude background runtime state is forwarded through the interaction endpoint', () => {
	const route = read('app/api/tasks/chat/[chatId]/interaction/route.ts');
	assert.match(route, /turnActive:\s*body\.result\?\.turnActive/);
	assert.match(route, /phase:\s*body\.result\?\.phase/);
	assert.match(route, /backgroundTasks:\s*body\.result\?\.backgroundTasks/);
});

test('Claude chat separates a ready response from a hard terminal turn', () => {
	const panel = read('app/tasks-claude-chat-panel.tsx');
	assert.match(panel, /ev\.stage === 'response-ready'/);
	assert.match(panel, /ev\.stage === 'response-resumed'/);
	assert.match(panel, /!awaitingUser && !responseReady/);
	assert.match(panel, /<ClaudeBackgroundTaskBanner tasks=\{backgroundTasks\}/);
	assert.match(panel, /<ChatRunningActionButton/);
	assert.match(panel, /stopLabel=\{responseReady \? \(backgroundTasks\.length > 0 \? '终止后台任务' : '终止当前进程'\) : '终止当前对话'\}/);
	assert.match(panel, /backgroundTasks\.length > 0 \? '后台结束后发送' : '收尾完成后发送'/);
	assert.match(panel, /uploading=\{resourceUpload\.uploading\}/);
	assert.match(panel, /if \(!responseReady\) \{/);
	assert.match(panel, /backgroundTasks\.length > 0 \? '后台任务' : '当前进程'/);
	assert.match(panel, /onQueue=\{\(\) => void send\(\)\}/);
});

test('Claude background tasks are bounded, deduplicated, and sanitized', () => {
	const tasks = normalizeClaudeBackgroundTasks([
		{ taskId: ' bash-1 ', taskType: `local_bash${'x'.repeat(100)}`, description: ` preview ${'x'.repeat(400)}` },
		{ taskId: 'bash-1', description: 'duplicate' },
		...Array.from({ length: 40 }, (_, index) => ({ taskId: `task-${index}` })),
		{ taskId: '' },
		null,
	]);

	assert.equal(tasks.length, 32);
	assert.equal(tasks[0].taskId, 'bash-1');
	assert.equal(tasks[0].taskType.length, 64);
	assert.equal(tasks[0].description.length, 300);
	assert.equal(tasks.filter((task) => task.taskId === 'bash-1').length, 1);
});
