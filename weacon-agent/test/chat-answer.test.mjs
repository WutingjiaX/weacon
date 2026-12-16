import assert from 'node:assert/strict';
import test from 'node:test';
import { claudeFinalAnswer, codexFinalAnswer } from '../dist/actions/chat-answer.js';

test('extracts final answers from Claude stream-json events', () => {
  assert.equal(claudeFinalAnswer({ type: 'result', result: ' final result ' }), 'final result');
  assert.equal(claudeFinalAnswer({
    type: 'assistant',
    message: { content: [{ type: 'text', text: 'assistant text' }] },
  }), 'assistant text');
  assert.equal(claudeFinalAnswer({ type: 'result', is_error: true, result: 'failure' }), null);
});

test('extracts final answers from both Codex protocols', () => {
  assert.equal(codexFinalAnswer({
    method: 'item/completed',
    params: { item: { type: 'agentMessage', text: 'app-server answer' } },
  }), 'app-server answer');
  assert.equal(codexFinalAnswer({
    type: 'item.completed',
    item: { type: 'agent_message', text: 'exec answer' },
  }), 'exec answer');
});

test('bounds callback answer size', () => {
  assert.equal(claudeFinalAnswer({ type: 'result', result: 'x'.repeat(20_000) })?.length, 16_000);
});
