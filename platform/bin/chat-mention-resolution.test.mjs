import assert from 'node:assert/strict';
import test from 'node:test';
import { resolveLinkedChatMention } from '../module/tasks/chat-mention-resolution.mjs';

const sourceTask = { task_id: 'source-task', agent_id: 'source-agent', requirement_id: 11 };
const targetChat = { chat_id: 'target-chat', task_id: 'target-task', owner_sso_id: 'owner', session_id: 'session' };
const targetTask = { task_id: 'target-task', agent_id: 'target-agent', requirement_id: 99 };

function resolve(overrides = {}) {
  return resolveLinkedChatMention({
    viewerSsoId: 'viewer',
    sourceChatId: 'source-chat',
    sourceTask,
    targetChatId: 'target-chat',
    getChatForViewer: async () => targetChat,
    getTask: async () => targetTask,
    ...overrides,
  });
}

test('allows a linked chat across requirement and team boundaries', async () => {
  const result = await resolve();
  assert.equal(result.targetChat, targetChat);
  assert.equal(result.targetTask, targetTask);
  assert.equal(result.source, 'downloaded');
});

test('classifies a linked chat on the same agent as local', async () => {
  const result = await resolve({ getTask: async () => ({ ...targetTask, agent_id: sourceTask.agent_id }) });
  assert.equal(result.source, 'local');
});

test('rejects a self mention before resolving the target', async () => {
  let lookupCalls = 0;
  await assert.rejects(resolve({
    targetChatId: 'source-chat',
    getChatForViewer: async () => {
      lookupCalls += 1;
      return targetChat;
    },
  }), { message: '不能在会话中引用自身' });
  assert.equal(lookupCalls, 0);
});

test('rejects a missing linked chat', async () => {
  await assert.rejects(resolve({ getChatForViewer: async () => null }), { message: '无权引用目标会话' });
});

test('rejects a linked chat without a provider session', async () => {
  await assert.rejects(resolve({
    getChatForViewer: async () => ({ ...targetChat, session_id: null }),
  }), { message: '目标会话尚未生成 session' });
});

test('rejects a linked chat whose task no longer exists', async () => {
  await assert.rejects(resolve({ getTask: async () => null }), { message: '目标会话所属任务不存在' });
});
