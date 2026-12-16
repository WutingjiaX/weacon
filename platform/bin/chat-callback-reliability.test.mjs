import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const platformRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const route = fs.readFileSync(path.join(platformRoot, 'app/api/callback/route.ts'), 'utf8');
const notifier = fs.readFileSync(path.join(platformRoot, 'module/bot/chat-notifier.ts'), 'utf8');
const attentionNotifier = fs.readFileSync(path.join(platformRoot, 'module/bot/chat-attention-notifier.ts'), 'utf8');
const notificationRegistry = fs.readFileSync(path.join(platformRoot, 'module/notifications/registry.ts'), 'utf8');
const taskRegistry = fs.readFileSync(path.join(platformRoot, 'module/tasks/registry.ts'), 'utf8');
const sessionStore = fs.readFileSync(path.join(platformRoot, 'module/tasks/session-state-store.mjs'), 'utf8');
const callbackRuntime = fs.readFileSync(path.join(platformRoot, 'module/tasks/chat-callback-runtime.ts'), 'utf8');

test('chat completion forwards durable answer hints to the notifier', () => {
  assert.match(route, /typeof p\.answer === 'string'/);
  assert.match(route, /settleBotTurn\(body\.actionId, \{\s*answer,\s*completedTurn:/);
  assert.match(route, /isUserBotAction\(body\.actionId\)/);
  assert.match(route, /notify\(chatId, body\.actionId, answer, !botTurn && !deletedBotTurn\)/);
});

test('Pi completion uses a notifier bound to the Pi provider', () => {
  assert.match(notifier, /notifyPiTurnComplete[\s\S]*notifyChatTurnComplete\(chatId, actionId, 'pi', answer, deliverLark\)/);
  assert.match(route, /provider === 'pi'[\s\S]*notifyPiTurnComplete/);
});

test('Pi callbacks use the provider-neutral final answer parser', () => {
  assert.match(callbackRuntime, /provider === 'claude-code' \? finalClaudeMessage\(payload\) : finalCodexMessage\(payload\)/);
  assert.match(route, /body\.actionType === 'task-chat-send-pi'/);
});

test('stale legacy completions are acknowledged instead of becoming poison callbacks', () => {
  assert.match(notifier, /skip stale .* completion without final answer/);
  assert.match(notifier, /return false/);
  assert.doesNotMatch(notifier, /completed without a final assistant message/);
});

test('callback failures are visible in platform logs', () => {
  assert.match(route, /console\.error\('\[weacon\] callback failed:'/);
});

test('interaction requests create an idempotent platform notification before bot delivery', () => {
  const platformNotification = route.indexOf('await createChatAttentionNotification');
  const botNotification = route.indexOf('await notifyAskUserQuestion');
  assert.ok(platformNotification >= 0);
  assert.ok(botNotification > platformNotification);
  assert.match(notificationRegistry, /interaction-request:\$\{requestKey\}/);
	assert.match(route, /type: 'ask-user-question', questions/);
	assert.match(route, /interactionKey/);
	assert.match(notificationRegistry, /input\.interactionKey \|\| input\.toolUseId/);
	assert.match(attentionNotifier, /input\.interactionKey \|\| input\.toolUseIds\[0\]/);
  assert.match(notificationRegistry, /n\.action_id = \? AND n\.chat_id = tc\.chat_id AND n\.stage = \?/);
});

test('a terminal callback clears only the matching missing native Claude session', () => {
  assert.match(route, /terminalNativeSessionMutation\(body\.type, p\.sessionExists\)/);
  assert.match(route, /clearMissingChatSession\(chatId, p\.sessionId\)/);
  assert.match(sessionStore, /SET session_id = NULL WHERE chat_id = \? AND session_id = \?/);
  assert.match(route, /confirmChatSession\(chatId, p\.sessionId\)/);
  assert.match(sessionStore, /session_id IS NULL OR session_id = \?/);
  assert.match(taskRegistry, /sessionStateStore\.clearMissing/);
});
