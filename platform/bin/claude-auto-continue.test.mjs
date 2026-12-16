import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import {
  CLAUDE_AUTO_CONTINUE_MAX_ATTEMPTS,
  isClaudeAutoContinueFailure,
  isInteractiveClaudeAutoContinueSource,
  nextClaudeAutoContinueAttempt,
} from '../app/lib/claudeAutoContinue.mjs';

const recoverableFailure = {
  code: 1,
  error: 'claude exited with code 1',
  sessionExists: true,
};

test('matches only resumable unexpected Claude Code exits', () => {
  assert.equal(isClaudeAutoContinueFailure('claude-code', 'chat-failed', recoverableFailure), true);
  assert.equal(isClaudeAutoContinueFailure('codex', 'chat-failed', recoverableFailure), false);
  assert.equal(isClaudeAutoContinueFailure('claude-code', 'chat-done', recoverableFailure), false);
  assert.equal(isClaudeAutoContinueFailure('claude-code', 'chat-failed', { ...recoverableFailure, interrupted: true }), false);
  assert.equal(isClaudeAutoContinueFailure('claude-code', 'chat-failed', { ...recoverableFailure, sessionExists: false }), false);
  assert.equal(isClaudeAutoContinueFailure('claude-code', 'chat-failed', { ...recoverableFailure, code: 143 }), false);
  assert.equal(isClaudeAutoContinueFailure('claude-code', 'chat-failed', { ...recoverableFailure, error: 'authentication failed' }), false);
});

test('limits one failure chain to three automatic continuation prompts', () => {
  assert.equal(CLAUDE_AUTO_CONTINUE_MAX_ATTEMPTS, 3);
  assert.equal(nextClaudeAutoContinueAttempt(null), 1);
  assert.equal(nextClaudeAutoContinueAttempt({ origin: 'user' }), 1);
  assert.equal(nextClaudeAutoContinueAttempt({ origin: 'claude-auto-continue', autoContinue: { attempt: 1 } }), 2);
  assert.equal(nextClaudeAutoContinueAttempt({ origin: 'claude-auto-continue', autoContinue: { attempt: 2 } }), 3);
  assert.equal(nextClaudeAutoContinueAttempt({ origin: 'claude-auto-continue', autoContinue: { attempt: 3 } }), null);
});

test('continues only browser-submitted and browser-queued turns', () => {
  assert.equal(isInteractiveClaudeAutoContinueSource('interactive', null, null), true);
  assert.equal(isInteractiveClaudeAutoContinueSource(null, { trigger: 'user', origin: null }, null), true);
  assert.equal(isInteractiveClaudeAutoContinueSource(null, null, { origin: 'user' }), true);
  assert.equal(isInteractiveClaudeAutoContinueSource(null, null, { origin: 'claude-auto-continue' }), true);
  assert.equal(isInteractiveClaudeAutoContinueSource('scheduled', { trigger: 'user', origin: null }, null), false);
  assert.equal(isInteractiveClaudeAutoContinueSource(null, { trigger: 'scheduled', origin: null }, null), false);
  assert.equal(isInteractiveClaudeAutoContinueSource(null, { trigger: 'user', origin: 'user_bot' }, null), false);
  assert.equal(isInteractiveClaudeAutoContinueSource(null, null, null), false);
});

test('platform wires the opt-in setting to a durable idempotent queue continuation', () => {
  const settings = fs.readFileSync(new URL('../app/settings-view.tsx', import.meta.url), 'utf8');
  const route = fs.readFileSync(new URL('../app/api/user/settings/route.ts', import.meta.url), 'utf8');
  const queue = fs.readFileSync(new URL('../module/tasks/chat-message-queue.ts', import.meta.url), 'utf8');
  const callback = fs.readFileSync(new URL('../app/api/callback/route.ts', import.meta.url), 'utf8');
  const send = fs.readFileSync(new URL('../app/api/tasks/chat/send/route.ts', import.meta.url), 'utf8');
  const agent = fs.readFileSync(new URL('../../weacon-agent/src/actions/tasks.ts', import.meta.url), 'utf8');
  assert.match(settings, /claudeAutoContinueEnabled/);
  assert.match(route, /setClaudeAutoContinueEnabled/);
  assert.match(queue, /auto-continue:\$\{input\.failedActionId\}/);
  assert.match(queue, /origin: 'claude-auto-continue'/);
  assert.match(queue, /text: '继续'/);
  assert.match(callback, /isClaudeAutoContinueFailure/);
  assert.match(callback, /isInteractiveClaudeAutoContinueSource/);
  assert.match(callback, /body\.type === 'chat-done' \|\| body\.type === 'chat-failed'[\s\S]*findPromptContext/);
  assert.match(callback, /enqueueClaudeAutoContinue/);
  assert.match(callback, /!autoContinue\?\.scheduled/);
  assert.match(send, /turnOrigin: 'interactive'/);
  assert.match(agent, /turnOrigin/);
});
