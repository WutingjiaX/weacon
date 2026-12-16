import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildChatMessageLink,
  getChatMessageId,
  removeChatMessageId,
} from '../app/lib/chatMessageLink.mjs';

test('chat message links preserve the current route, query, and fragment', () => {
  const href = 'https://weacon.example/tasks?team=42#chat';
  const link = buildChatMessageLink(href, 'response:id/with spaces');

  assert.equal(getChatMessageId(link), 'response:id/with spaces');
  assert.equal(new URL(link).searchParams.get('team'), '42');
  assert.equal(new URL(link).hash, '#chat');
});

test('consuming message focus removes only the message id', () => {
  const href = 'https://weacon.example/tasks?team=42&messageId=response-7#chat';
  const consumed = new URL(removeChatMessageId(href));

  assert.equal(consumed.searchParams.has('messageId'), false);
  assert.equal(consumed.searchParams.get('team'), '42');
  assert.equal(consumed.hash, '#chat');
});
