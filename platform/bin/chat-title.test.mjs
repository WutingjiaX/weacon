import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { normalizeChatTitle } from '../module/tasks/chat-title-normalize.mjs';

const registry = fs.readFileSync(new URL('../module/tasks/registry.ts', import.meta.url), 'utf8');
const generator = fs.readFileSync(new URL('../module/tasks/chat-title.ts', import.meta.url), 'utf8');
const notifications = fs.readFileSync(new URL('../module/notifications/registry.ts', import.meta.url), 'utf8');
const claudePanel = fs.readFileSync(new URL('../app/tasks-claude-chat-panel.tsx', import.meta.url), 'utf8');
const appServerPanel = fs.readFileSync(new URL('../app/tasks-app-server-chat-panel.tsx', import.meta.url), 'utf8');

test('AI title completion cannot overwrite a manual rename or a newer request', () => {
  assert.match(registry, /title_source = 'initial_query'[\s\S]*title_generation_status = 'pending'[\s\S]*title_generation_action_id = \?/);
  assert.match(registry, /SET title = \?, title_source = 'manual'/);
});

test('provider title output is normalized and bounded by Unicode characters', () => {
  assert.equal(normalizeChatTitle('  ## 标题： “自动生成 Chat 名称。”\n额外解释'), '自动生成 Chat 名称');
  assert.equal(normalizeChatTitle(''), null);
  assert.equal(Array.from(normalizeChatTitle('😀'.repeat(50))).length, 40);
});

test('title generation remains outside durable action and chat callback history', () => {
  assert.match(generator, /persist: false/);
  assert.match(generator, /affectsCircuitBreaker: false/);
  assert.match(generator, /stage: 'chat-title-updated'/);
  assert.match(generator, /input\.prefix[\s\S]*normalizeChatTitle/);
});

test('bell notifications identify the current Chat name', () => {
  assert.equal((notifications.match(/LEFT\(COALESCE\(NULLIF\(TRIM\(tc\.title\), ''\), '未命名会话'\), 200\)/g) ?? []).length, 3);
  assert.match(notifications, /当前 Chat「'[\s\S]*」等待你的回答/);
  assert.match(notifications, /当前 Chat「'[\s\S]*」有新回复/);
  assert.match(notifications, /当前 Chat「'[\s\S]*」执行失败/);
});

test('a late first-send response cannot replace an AI title already received over SSE', () => {
  for (const panel of [claudePanel, appServerPanel]) {
    assert.match(panel, /generatedTitleReceived\.current = true/);
    assert.match(panel, /generatedTitleReceived\.current = false/);
    assert.match(panel, /typeof json\.title === 'string' && !generatedTitleReceived\.current/);
  }
});
