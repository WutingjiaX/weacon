import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {
	appServerErrorText,
	mergeNativeHistoryFailures,
	shouldPersistChatCallback,
} from '../app/lib/appServerHistory.mjs';

test('merges durable terminal failures into native history', () => {
	const nativeEvents = [{
		action_id: 'native-traex:session',
		type: 'started',
		payload: { text: '继续' },
		created_at: '2026-08-19T08:50:18.858Z',
	}];
	const callbackEvents = [
		{ id: 11, action_id: 'turn-1', type: 'progress', payload: {}, created_at: '2026-08-19T08:52:14.445Z' },
		{
			id: 12,
			action_id: 'turn-1',
			type: 'chat-failed',
			payload: { error: { message: 'stream disconnected before completion: Trae chat abnormal finish_reason: "sensitive_content"' } },
			created_at: '2026-08-19T08:52:14.446Z',
		},
	];

	const merged = mergeNativeHistoryFailures(nativeEvents, callbackEvents);
	assert.deepEqual(merged, [nativeEvents[0], callbackEvents[1]]);
});

test('renders structured app-server errors using their message', () => {
	assert.equal(
		appServerErrorText({
			message: 'stream disconnected before completion: Trae chat abnormal finish_reason: "sensitive_content"',
			codexErrorInfo: 'other',
			additionalDetails: null,
		}, 'TraeX 对话失败'),
		'stream disconnected before completion: Trae chat abnormal finish_reason: "sensitive_content"',
	);
	assert.equal(appServerErrorText(null, 'TraeX 对话失败'), 'TraeX 对话失败');
});

test('persists terminal failures even when native history owns ordinary callbacks', () => {
	assert.equal(shouldPersistChatCallback(false, 'progress'), false);
	assert.equal(shouldPersistChatCallback(false, 'chat-done'), false);
	assert.equal(shouldPersistChatCallback(false, 'chat-failed'), true);
	assert.equal(shouldPersistChatCallback(true, 'progress'), true);
	const callbackRoute = fs.readFileSync(
		path.join(import.meta.dirname, '../app/api/callback/route.ts'),
		'utf8',
	);
	assert.match(callbackRoute, /shouldPersistChatCallback\(persistLegacyChat, body\.type\)/);
});
