import assert from 'node:assert/strict';
import test from 'node:test';
import { resolveClaudeAskUserToolResult } from '../app/lib/claudeAskUserResult.mjs';

test('does not render failed Claude AskUserQuestion tool results as answered', () => {
	assert.deepEqual(resolveClaudeAskUserToolResult({
		is_error: true,
		content: 'Tool permission request failed: AbortError: Stream closed',
	}), { status: 'stale', answers: undefined });
	assert.deepEqual(resolveClaudeAskUserToolResult({
		content: 'Tool permission request failed: AbortError: Stream closed',
	}), { status: 'stale', answers: undefined });
	assert.deepEqual(resolveClaudeAskUserToolResult({
		content: JSON.stringify({ answers: {} }),
	}), { status: 'stale', answers: undefined });
});

test('renders only successful Claude AskUserQuestion tool results as answered', () => {
	assert.deepEqual(resolveClaudeAskUserToolResult({
		content: JSON.stringify({ answers: { Database: 'SQLite' } }),
	}), { status: 'answered', answers: { Database: 'SQLite' } });
	assert.deepEqual(resolveClaudeAskUserToolResult({ content: 'Selected SQLite' }), {
		status: 'answered',
	});
});
