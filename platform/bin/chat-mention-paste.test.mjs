import assert from 'node:assert/strict';
import test from 'node:test';
import { parseTaskChatUrl, replacePastedTaskChatUrl } from '../app/lib/chatMentionPaste.mjs';
import { pruneChatMentions } from '../app/lib/chatMentions.mjs';

const taskId = 'b674d079-418d-499b-8b46-c587bce591bb';
const chatId = '96461245-a2ba-4a37-a375-bab56d90e026';
const url = `https://weacon.example.test/weacon/tasks?task=${taskId}&chat=${chatId}`;

test('parses a Weacon task chat URL', () => {
  assert.deepEqual(parseTaskChatUrl(url), { taskId, chatId });
  assert.deepEqual(parseTaskChatUrl(`https://example.com/tasks?chat=${chatId}&task=${taskId}`), { taskId, chatId });
});

test('turns a URL pasted immediately after @ into an existing chat mention token', () => {
  assert.deepEqual(
    replacePastedTaskChatUrl({ input: '参考 @ 后续', selectionStart: 4, selectionEnd: 4, pastedText: url }),
    {
      taskId,
      chatId,
      token: `@chat:${chatId}`,
      nextInput: `参考 @chat:${chatId}  后续`,
      nextCaret: 4 + `chat:${chatId}`.length + 1,
    },
  );
});

test('does not intercept ordinary URL pastes or malformed chat links', () => {
  assert.equal(replacePastedTaskChatUrl({ input: '参考 ', selectionStart: 3, selectionEnd: 3, pastedText: url }), null);
  assert.equal(parseTaskChatUrl(`https://example.com/other?task=${taskId}&chat=${chatId}`), null);
  assert.equal(parseTaskChatUrl(`https://example.com/tasks?task=${taskId}&chat=not-a-chat`), null);
});

test('pasted references after ASCII text or a path remain recognizable with a correct caret', () => {
  for (const input of ['A@', 'path/@', '参考@', '(@']) {
    const pasted = replacePastedTaskChatUrl({ input, selectionStart: input.length, selectionEnd: input.length, pastedText: url });
    const reference = { kind: 'chat', chatId, token: pasted.token };
    assert.deepEqual(pruneChatMentions(pasted.nextInput, [reference]), [reference], input);
    assert.equal(pasted.nextCaret, pasted.nextInput.length);
    assert.equal(pasted.nextInput.slice(pasted.nextCaret - pasted.token.length - 1), `${pasted.token} `);
  }
});
