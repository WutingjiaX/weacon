import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  askUserControlResponse,
	askUserControlResponses,
	askUserQuestionFingerprint,
	claudeAskUserFailure,
	claudeAskUserToolUseIds,
  clearPendingInteraction,
	coalesceClaudePendingInteraction,
  parseAskUserQuestions,
  persistPendingInteraction,
  readPendingInteraction,
  isRecoverableAskUserInputFailure,
  listClaudeBackgroundTasks,
  shouldCloseClaudeInput,
  shouldMarkClaudeResponseReady,
  unattendedToolControlResponse,
  updateClaudeBackgroundTaskIds,
  validateAskUserAnswers,
} from '../dist/actions/claude-interactions.js';

const questionsInput = {
  questions: [{
    question: 'Which database?',
    header: 'Database',
    multiSelect: false,
    options: [
      { label: 'PostgreSQL', description: 'Relational database' },
      { label: 'SQLite', description: 'Local embedded database' },
    ],
  }],
};

test('normalizes AskUserQuestion and validates answers', () => {
  const questions = parseAskUserQuestions(questionsInput);
  assert.equal(questions[0].options[0].label, 'PostgreSQL');
  assert.deepEqual(validateAskUserAnswers(questions, { 'Which database?': 'SQLite' }), {
    'Which database?': 'SQLite',
  });
  assert.throws(() => validateAskUserAnswers(questions, {}), /missing answer/);
  const interaction = {
    type: 'ask-user-question',
    requestId: 'request-1',
    toolUseId: 'tool-1',
    taskId: 'task-1',
    chatId: 'chat-1',
    sessionId: 'session-1',
    questions,
    createdAt: new Date().toISOString(),
  };
  assert.deepEqual(askUserControlResponse(interaction, { 'Which database?': 'SQLite' }), {
    type: 'control_response',
    response: {
      subtype: 'success',
      request_id: 'request-1',
      response: {
        behavior: 'allow',
        updatedInput: { questions, answers: { 'Which database?': 'SQLite' } },
        toolUseID: 'tool-1',
      },
    },
  });
});

test('coalesces semantically identical AskUserQuestion requests and answers every native request', () => {
	const questions = parseAskUserQuestions(questionsInput);
	const canonical = {
		type: 'ask-user-question', requestId: 'request-1', toolUseId: 'tool-1',
		taskId: 'task-1', chatId: 'chat-1', sessionId: 'session-1', questions,
		createdAt: new Date().toISOString(), fingerprint: askUserQuestionFingerprint(questions),
	};
	const duplicate = { ...canonical, requestId: 'request-2', toolUseId: 'tool-2' };
	assert.equal(coalesceClaudePendingInteraction(canonical, duplicate), 'duplicate');
	assert.equal(coalesceClaudePendingInteraction(canonical, duplicate), 'duplicate');
	assert.deepEqual(canonical.aliases, [{ requestId: 'request-2', toolUseId: 'tool-2' }]);
	const responses = askUserControlResponses(canonical, { 'Which database?': 'SQLite' });
	assert.deepEqual(responses.map((item) => item.response.request_id), ['request-1', 'request-2']);
});

test('rejects a different AskUserQuestion while one is pending', () => {
	const questions = parseAskUserQuestions(questionsInput);
	const current = {
		type: 'ask-user-question', requestId: 'request-1', toolUseId: 'tool-1', taskId: 'task-1',
		chatId: 'chat-1', sessionId: 'session-1', questions, createdAt: new Date().toISOString(),
	};
	const differentQuestions = parseAskUserQuestions({
		questions: [{ ...questionsInput.questions[0], question: 'Which cache?' }],
	});
	assert.equal(coalesceClaudePendingInteraction(current, {
		...current, requestId: 'request-2', toolUseId: 'tool-2', questions: differentQuestions,
	}), 'conflict');
	assert.equal(current.aliases, undefined);
});

test('rejects AskUserQuestion input with a missing question before creating an interaction', () => {
	assert.throws(() => parseAskUserQuestions({
		questions: [{
			header: 'Memory',
			options: [
				{ label: 'Keep pointers', description: 'Only update references' },
				{ label: 'Move all', description: 'Move and reconcile everything' },
			],
			multiSelect: false,
		}],
	}), /missing questions\[0\]\.question/);
});

test('allows ExitPlanMode and rejects unsupported unattended tool permissions', () => {
  assert.deepEqual(unattendedToolControlResponse('request-plan', 'ExitPlanMode', 'tool-plan', { plan: 'Ship it' }), {
    type: 'control_response',
    response: {
      subtype: 'success',
      request_id: 'request-plan',
      response: {
        behavior: 'allow',
        updatedInput: { plan: 'Ship it' },
        toolUseID: 'tool-plan',
      },
    },
  });
  assert.deepEqual(unattendedToolControlResponse('request-bash', 'Bash', 'tool-bash', { command: 'true' }), {
    type: 'control_response',
    response: {
      subtype: 'error',
      request_id: 'request-bash',
      error: 'Unsupported interactive Claude tool permission request: Bash',
    },
  });
});

test('detects a failed AskUserQuestion result without treating it as a user answer', () => {
	const toolUseEvent = {
		type: 'assistant',
		message: { content: [{ type: 'tool_use', id: 'tool-ask', name: 'AskUserQuestion', input: questionsInput }] },
	};
	const ids = new Set(claudeAskUserToolUseIds(toolUseEvent));
	assert.deepEqual([...ids], ['tool-ask']);
	assert.deepEqual(claudeAskUserFailure({
		type: 'user',
		message: { content: [{
			type: 'tool_result',
			tool_use_id: 'tool-ask',
			is_error: true,
			content: 'Tool permission request failed: AbortError: Stream closed',
		}] },
	}, ids), {
		toolUseId: 'tool-ask',
		error: 'Tool permission request failed: AbortError: Stream closed',
	});
	assert.equal(claudeAskUserFailure({
		type: 'user',
		message: { content: [{ type: 'tool_result', tool_use_id: 'tool-ask', content: '{"answers":{}}' }] },
	}, ids), null);
});

test('distinguishes retryable AskUserQuestion schema errors from interrupted interactions', () => {
	assert.equal(isRecoverableAskUserInputFailure({
		toolUseId: 'tool-invalid',
		error: '<tool_use_error>InputValidationError: AskUserQuestion failed due to the following issue: The required parameter questions[0].question is missing</tool_use_error>',
	}), true);
	assert.equal(isRecoverableAskUserInputFailure({
		toolUseId: 'tool-closed',
		error: 'Tool permission request failed: AbortError: Stream closed',
	}), false);
});

test('detects retryable AskUserQuestion schema errors stored as content blocks', () => {
	const ids = new Set(['tool-invalid-blocks']);
	const failure = claudeAskUserFailure({
		type: 'user',
		message: { content: [{
			type: 'tool_result',
			tool_use_id: 'tool-invalid-blocks',
			is_error: true,
			content: [{ type: 'text', text: '<tool_use_error>InputValidationError: questions[0].question is missing</tool_use_error>' }],
		}] },
	}, ids);
	assert.ok(failure);
	assert.equal(isRecoverableAskUserInputFailure(failure), true);
});

test('keeps Claude input open across an intermediate result while a background agent is running', () => {
  const backgroundTasks = { activeTaskIds: new Set(), tasks: new Map(), snapshotSeen: false };
  updateClaudeBackgroundTaskIds({
    type: 'system',
    subtype: 'background_tasks_changed',
    tasks: [{ task_id: 'task-a', task_type: 'local_agent' }],
  }, backgroundTasks);
  assert.deepEqual([...backgroundTasks.activeTaskIds], ['task-a']);
  assert.equal(shouldCloseClaudeInput({ type: 'result', subtype: 'success' }, backgroundTasks.activeTaskIds, false), false);

  updateClaudeBackgroundTaskIds({
    type: 'system',
    subtype: 'background_tasks_changed',
    tasks: [],
  }, backgroundTasks);
  assert.equal(backgroundTasks.activeTaskIds.size, 0);
  assert.equal(shouldCloseClaudeInput({ type: 'control_request' }, backgroundTasks.activeTaskIds, true), false);
  assert.equal(shouldCloseClaudeInput({ type: 'result', subtype: 'success' }, backgroundTasks.activeTaskIds, true), false);
  assert.equal(shouldCloseClaudeInput({ type: 'result', subtype: 'success' }, backgroundTasks.activeTaskIds, false), true);
});

test('tracks Claude background task lifecycle events when no snapshot is available', () => {
  const backgroundTasks = { activeTaskIds: new Set(), tasks: new Map(), snapshotSeen: false };
  updateClaudeBackgroundTaskIds({
    type: 'system',
    subtype: 'task_started',
    task_id: 'task-a',
    task_type: 'local_bash',
    description: 'Start preview server',
  }, backgroundTasks);
  updateClaudeBackgroundTaskIds({ type: 'system', subtype: 'task_started', task_id: 'task-b' }, backgroundTasks);
  assert.deepEqual([...backgroundTasks.activeTaskIds], ['task-a', 'task-b']);
  assert.deepEqual(listClaudeBackgroundTasks(backgroundTasks), [
    { taskId: 'task-a', taskType: 'local_bash', description: 'Start preview server' },
    { taskId: 'task-b' },
  ]);

  updateClaudeBackgroundTaskIds({
    type: 'system',
    subtype: 'task_updated',
    task_id: 'task-a',
    patch: { status: 'completed' },
  }, backgroundTasks);
  updateClaudeBackgroundTaskIds({
    type: 'system',
    subtype: 'task_notification',
    task_id: 'task-b',
    status: 'failed',
  }, backgroundTasks);
  assert.equal(backgroundTasks.activeTaskIds.size, 0);
  assert.deepEqual(listClaudeBackgroundTasks(backgroundTasks), []);
});

test('preserves task metadata when an authoritative snapshot only contains ids', () => {
  const backgroundTasks = { activeTaskIds: new Set(), tasks: new Map(), snapshotSeen: false };
  updateClaudeBackgroundTaskIds({
    type: 'system',
    subtype: 'task_started',
    task_id: 'task-a',
    task_type: 'local_bash',
    description: 'Start preview server',
  }, backgroundTasks);
  updateClaudeBackgroundTaskIds({
    type: 'system',
    subtype: 'background_tasks_changed',
    tasks: [{ task_id: 'task-a' }],
  }, backgroundTasks);

  assert.deepEqual(listClaudeBackgroundTasks(backgroundTasks), [{
    taskId: 'task-a',
    taskType: 'local_bash',
    description: 'Start preview server',
  }]);
});

test('ignores out-of-order lifecycle events after an authoritative background task snapshot', () => {
  const backgroundTasks = { activeTaskIds: new Set(), tasks: new Map(), snapshotSeen: false };
  updateClaudeBackgroundTaskIds({
    type: 'system',
    subtype: 'background_tasks_changed',
    tasks: [{ task_id: 'task-a' }],
  }, backgroundTasks);

  updateClaudeBackgroundTaskIds({
    type: 'system',
    subtype: 'task_updated',
    task_id: 'task-a',
    patch: { status: 'completed' },
  }, backgroundTasks);

  assert.equal(backgroundTasks.snapshotSeen, true);
  assert.deepEqual([...backgroundTasks.activeTaskIds], ['task-a']);
  assert.equal(
    shouldCloseClaudeInput({ type: 'result', subtype: 'success' }, backgroundTasks.activeTaskIds, false),
    false,
  );
});

test('closes Claude input for an ordinary final result', () => {
  assert.equal(shouldCloseClaudeInput({ type: 'result', subtype: 'success' }, new Set(), false), true);
  assert.equal(shouldCloseClaudeInput({ type: 'assistant' }, new Set(), false), false);
});

test('marks a successful final response ready independently of native background task events', () => {
  assert.equal(shouldMarkClaudeResponseReady({ type: 'result', subtype: 'success' }, false, false), true);
  assert.equal(shouldMarkClaudeResponseReady({ type: 'result', subtype: 'error' }, false, false), false);
  assert.equal(shouldMarkClaudeResponseReady({ type: 'result', subtype: 'success' }, true, false), false);
  assert.equal(shouldMarkClaudeResponseReady({ type: 'result', subtype: 'success' }, false, true), false);
});

test('persists and conditionally clears a pending interaction', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'weacon-claude-interaction-'));
  const interaction = {
    type: 'ask-user-question',
    requestId: 'request-1',
    toolUseId: 'tool-1',
    taskId: 'task-1',
    chatId: 'chat-1',
    sessionId: 'session-1',
    questions: parseAskUserQuestions(questionsInput),
    createdAt: new Date().toISOString(),
  };
  persistPendingInteraction(root, interaction);
  assert.deepEqual(readPendingInteraction(root, 'chat-1'), interaction);
  clearPendingInteraction(root, 'chat-1', 'other-request');
  assert.ok(readPendingInteraction(root, 'chat-1'));
  clearPendingInteraction(root, 'chat-1', 'request-1');
  assert.equal(readPendingInteraction(root, 'chat-1'), null);
});
