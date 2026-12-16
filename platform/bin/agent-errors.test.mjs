import assert from 'node:assert/strict';
import test from 'node:test';
import { agentErrorText, normalizeAgentError } from '../module/agent-errors.mjs';

test('normalizes a TraeX structured content-policy error for user-facing cards', () => {
	const error = normalizeAgentError({
		error: {
			message: 'stream disconnected before completion: Trae chat abnormal finish_reason: "sensitive_content"',
			codexErrorInfo: 'other',
		},
	}, { provider: 'traex', providerLabel: 'TraeX', actionId: 'action-123' });

	assert.equal(error.category, 'content_policy');
	assert.equal(error.code, 'provider_content_policy');
	assert.equal(error.message, '本次对话被 TraeX 的内容安全策略终止。');
	assert.equal(error.retryable, false);
	assert.match(agentErrorText(error), /调整输入内容/);
	assert.match(agentErrorText(error), /错误编号：action-123/);
});

test('keeps legacy string errors and classifies common provider failures', () => {
	const error = normalizeAgentError({ error: '429 rate limit exceeded' }, { provider: 'codex' });
	assert.equal(error.message, '429 rate limit exceeded');
	assert.equal(error.category, 'rate_limit');
	assert.equal(error.retryable, true);
});

test('uses an actionable fallback instead of unknown error', () => {
	const error = normalizeAgentError({ error: {} }, { actionId: 'action-empty' });
	assert.match(error.message, /未返回可识别的错误信息/);
	assert.match(agentErrorText(error), /错误编号：action-empty/);
});

test('redacts credentials and local usernames from technical details', () => {
	const error = normalizeAgentError({
		error: { message: 'request failed', token: 'top-secret', path: '/workspace/home/alice/project' },
	});
	assert.doesNotMatch(error.technicalDetail ?? '', /top-secret|alice/);
	assert.match(error.technicalDetail ?? '', /\[REDACTED\]|\[USER\]/);
});

test('normalizes interrupted turns without treating them as unknown failures', () => {
	const error = normalizeAgentError({ interrupted: true }, { interrupted: true });
	assert.equal(error.category, 'interrupted');
	assert.equal(error.message, '当前对话已终止');
});
