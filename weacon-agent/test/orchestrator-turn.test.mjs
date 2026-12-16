import assert from 'node:assert/strict';
import test from 'node:test';
import {
  admitChatCreationTurn, chatCreationEnv, CHAT_CREATION_TOKEN_ENV, resolveChatCreationContext,
  revokeChatCreationTurn, withChatCreationTurn,
} from '../dist/chat-creation-context.js';

test('the Task Orchestrator credential cannot authorize ordinary owner or creation operations', async () => {
  const turn = { actionId: 'turn', type: 'task-chat-send-codex',
    payload: { taskId: 'task', chatId: 'chat', messageId: 'message', orchestratorTurnContext: 1 } };
  let token;
  try {
    await withChatCreationTurn(turn, async () => {
      admitChatCreationTurn('chat', 'turn');
      token = chatCreationEnv('task', 'codex', 'chat')[CHAT_CREATION_TOKEN_ENV];
      assert.ok(token);
      assert.equal(resolveChatCreationContext(token, 'orchestrator').messageId, 'message');
      assert.equal(resolveChatCreationContext(token, 'owner'), undefined);
      assert.equal(resolveChatCreationContext(token, 'creation'), undefined);
      return { ok: true };
    });
  } finally {
    revokeChatCreationTurn('chat');
  }
  assert.equal(resolveChatCreationContext(token, 'orchestrator'), undefined);
});
