import assert from 'node:assert/strict';
import test from 'node:test';
import { nativeUserInputAnswers, parseAppServerUserInput } from '../dist/app-server-user-input.js';

test('normalizes app-server requestUserInput and preserves stable native ids', () => {
  const pending = parseAppServerUserInput(41, {
    threadId: 'thread-1',
    itemId: 'call-1',
    questions: [{
      id: 'environment',
      header: 'Environment',
      question: 'Where should this run?',
      isOther: true,
      isSecret: false,
      options: [{ label: 'Staging', description: 'Pre-production' }],
    }],
  });
  assert.equal(pending.requestId, 'thread-1:call-1');
  assert.equal(pending.toolUseId, 'call-1');
  assert.equal(pending.questions[0].allowCustom, true);
  assert.equal(pending.questions[0].answerKey, 'environment');
  assert.deepEqual(nativeUserInputAnswers(pending, { environment: 'Staging' }), {
    answers: { environment: { answers: ['Staging'] } },
  });
});

test('rejects incomplete app-server answers', () => {
  const pending = parseAppServerUserInput('request-2', {
    threadId: 'thread-2',
    itemId: 'call-2',
    questions: [{ id: 'token', header: 'Token', question: 'Token?', isSecret: true, options: null }],
  });
  assert.equal(pending.questions[0].isSecret, true);
  assert.throws(() => nativeUserInputAnswers(pending, {}), /missing answer/);
});

test('preserves TraeX multi-select arrays without splitting commas in labels', () => {
  const pending = parseAppServerUserInput(43, {
    threadId: 'thread-3',
    itemId: 'call-3',
    questions: [{
      id: 'targets',
      header: 'Targets',
      question: 'Which targets?',
      multiSelect: true,
      options: [{ label: 'Web, mobile', description: '' }, { label: 'API', description: '' }],
    }],
  });
  assert.deepEqual(nativeUserInputAnswers(pending, { targets: ['Web, mobile', 'API'] }), {
    answers: { targets: { answers: ['Web, mobile', 'API'] } },
  });
});

test('uses native ids when displayed question text is duplicated', () => {
  const pending = parseAppServerUserInput(44, {
    threadId: 'thread-4',
    itemId: 'call-4',
    questions: [
      { id: 'frontend', question: 'Enable?', options: [] },
      { id: 'backend', question: 'Enable?', options: [] },
    ],
  });
  assert.deepEqual(nativeUserInputAnswers(pending, { frontend: 'yes', backend: 'no' }), {
    answers: { frontend: { answers: ['yes'] }, backend: { answers: ['no'] } },
  });
});
