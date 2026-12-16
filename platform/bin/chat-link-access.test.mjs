import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

const platformRoot = path.resolve(import.meta.dirname, '..');
const linkRoute = fs.readFileSync(path.join(platformRoot, 'app/api/tasks/chat/[chatId]/route.ts'), 'utf8');
const historyRoute = fs.readFileSync(path.join(platformRoot, 'app/api/tasks/chat/[chatId]/history/route.ts'), 'utf8');
const registry = fs.readFileSync(path.join(platformRoot, 'module/tasks/registry.ts'), 'utf8');

test('authenticated chat links return a minimal read-only projection', () => {
	const getHandler = linkRoute.slice(linkRoute.indexOf('export async function GET'), linkRoute.indexOf('export async function PATCH'));
	assert.match(getHandler, /if \(!identity\).*status: 401/);
	assert.match(getHandler, /getChatForViewer\(identity\.ssoId, params\.chatId\)/);
	assert.match(getHandler, /chat: \{[\s\S]*chat_id:[\s\S]*owner_sso_id:[\s\S]*provider:[\s\S]*title:/);
	assert.match(getHandler, /task: \{[\s\S]*task_id:[\s\S]*name:[\s\S]*repos:/);
	assert.match(getHandler, /agent_id: task\.agent_id/);
	assert.match(getHandler, /workspace_kind: task\.workspace_kind/);
	assert.match(getHandler, /chat_kind: chat\.chat_kind/);
	assert.match(getHandler, /session_id: chat\.session_id/);
	assert.doesNotMatch(getHandler, /sessionPath|settings_json|setup_error|description|branch_name/);
});

test('shared history does not expose session or database-row metadata', () => {
	assert.doesNotMatch(historyRoute, /sessionPath:|nativeHistoryError:|\bchat,\s*events:|readOnly:/);
	assert.match(historyRoute, /events: await attributeChatEvents\(params\.chatId, events, identity\.ssoId\)/);
	assert.match(historyRoute, /events: await attributeChatEvents\(params\.chatId, callbackEvents, identity\.ssoId\)/);
	assert.match(historyRoute, /listChatFailureEvents[\s\S]*mergeNativeHistoryFailures/);
});

test('link visibility does not widen chat mutation authority', () => {
	const operator = registry.slice(registry.indexOf('export async function getChatForOperator'), registry.indexOf('export interface CollaborationCandidate'));
	assert.match(operator, /viewer_access === 'observer'/);
	for (const method of ['PATCH', 'POST', 'DELETE']) {
		const start = linkRoute.indexOf(`export async function ${method}`);
		assert.ok(start >= 0, `${method} handler missing`);
		const next = linkRoute.indexOf('export async function ', start + 1);
		const handler = linkRoute.slice(start, next < 0 ? undefined : next);
		assert.doesNotMatch(handler, /getChatForViewer|getTaskForViewer/);
	}
});
