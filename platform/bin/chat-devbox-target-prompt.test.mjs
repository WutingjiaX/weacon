import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildDevboxTargetPrompt,
  buildDevboxTargetsPrompt,
  devboxMentionToken,
  isDevboxCreateDraft,
  parseDevboxTargetMessage,
  parseLeadingDevboxTargetPrompt,
} from '../app/lib/chatDevboxTarget.mjs';
import { chatMentionDisplayText, pruneChatMentions, richChatMentionRanges } from '../app/lib/chatMentions.mjs';
import { confirmedPendingUser } from '../app/lib/pendingUserMessages.mjs';

const ids = { messageId: 'msg-fixture', createRequestId: '724c2431-7a04-4d1f-b84e-bd9115a27be8' };
const box = { kind: 'devbox', devboxId: 'box-1', devboxName: '预发机', label: '预发机' };
box.token = devboxMentionToken(box);
const target = { ...box, taskId: 'task-1', taskName: '支付重构', label: '预发机 / 支付重构' };
target.token = devboxMentionToken(target);

test('a target-only DevBox or Task draft projects to an explicit empty Chat request', () => {
  for (const mention of [box, target]) {
    const text = ` ${mention.token} `;
    const { prompt, displayText } = buildDevboxTargetPrompt(text, mention, ids);
    assert.equal(isDevboxCreateDraft(text, [mention]), true);
    assert.equal(displayText, `新建 Chat · @${mention.label}`);
    assert.match(prompt, /新建一个空 Chat，并返回对话链接/);
    assert.match(prompt, /唯一就绪 Task 可直接使用，多项请用户选择/);
    const saved = parseLeadingDevboxTargetPrompt(prompt);
    assert.equal(saved.mode, 'create');
    assert.equal(saved.messageId, ids.messageId);
    assert.equal(saved.draftText, mention.token);
    assert.equal(saved.mention.token, mention.token);
    assert.equal(chatMentionDisplayText(saved.text, [saved.mention]), displayText);
  }
});

test('inline targets keep the user intent and survive existing provider wrappers and mention stripping', () => {
  const mention = { ...target, devboxName: '"预发机 <测试>" @chat:g', taskName: '支付 & @user:1\n重构' };
  const text = `看看 @chat:g 的记录与 @user:1 的资料，列一下 ${mention.token} 的 Chat`;
  const { prompt } = buildDevboxTargetPrompt(text, mention, ids);
  assert.doesNotMatch(prompt, /新建一个空 Chat/);
  const wrappers = '<system-context>\n当前会话\n</system-context>\n\n'
    + '<weacon-chat-session chat-id="g">/tmp/g</weacon-chat-session>\n'
    + '<weacon-user-sessions user-id="1">/tmp/user</weacon-user-sessions>\n\n';
  const suffix = '\n\n用户附带了以下附件。\n- /tmp/attachment.txt';
  const native = wrappers + prompt.replaceAll('@chat:g', '').replaceAll('@user:1', '').trim() + suffix;
  const saved = parseDevboxTargetMessage(native);
  assert.equal(saved.mode, 'reference');
  assert.equal(saved.draftText, text.replaceAll('@chat:g', '').replaceAll('@user:1', ''));
  assert.equal(saved.text, `${saved.draftText}${suffix}`);
  assert.equal(saved.mention.label, `${mention.devboxName} / ${mention.taskName}`);
  assert.equal(saved.mention.token, target.token);
});

test('invalid header versions, altered target text and orphaned markers remain plain user input', () => {
  const { prompt } = buildDevboxTargetPrompt(target.token, target, ids);
  assert.equal(parseLeadingDevboxTargetPrompt(prompt.replace('version="1"', 'version="99"')), null);
  assert.equal(parseLeadingDevboxTargetPrompt(prompt.replace('新建一个空 Chat', '复制一个 Chat')), null);
  assert.equal(parseLeadingDevboxTargetPrompt(prompt.replace('<weacon-devbox-target-end', '<unmatched')), null);
  assert.equal(parseDevboxTargetMessage(`示例文字\n${prompt}`), null);
  assert.equal(parseLeadingDevboxTargetPrompt(` <weacon-devbox-target version="1">\n${'x'.repeat(8193)}\n</weacon-devbox-target>\n\n`), null);
});

test('only the selected stable target renders a tag and duplicate or prefix tokens are rejected', () => {
  assert.equal(pruneChatMentions(target.token, [box]).length, 0);
  assert.equal(pruneChatMentions(`${target.token} ${target.token}`, [target]).length, 0);
  assert.deepEqual(richChatMentionRanges(`手写 ${target.token}`, []), []);
  assert.deepEqual(richChatMentionRanges(`https://test/${target.token}`, [target]), []);
  const text = `请在（${target.token}）查看`;
  assert.equal(chatMentionDisplayText(text, [target]), '请在（@预发机 / 支付重构）查看');
  assert.throws(() => buildDevboxTargetPrompt(`${target.token} ${target.token}`, target, ids), /无效/);
});

test('legacy native rows only confirm a tagged draft with the same message and target IDs', () => {
  const optimistic = { requestId: ids.messageId, baselineUserCount: 0, mentions: [target] };
  const row = (text) => ({ kind: 'user', native: true, text });
  const correct = buildDevboxTargetPrompt(target.token, target, ids).prompt;
  const wrongTarget = buildDevboxTargetPrompt(box.token, box, ids).prompt;
  const wrongMessage = buildDevboxTargetPrompt(target.token, target, { ...ids, messageId: 'different' }).prompt;
  assert.equal(confirmedPendingUser(optimistic, [row(target.token), row(wrongTarget), row(wrongMessage)]), false);
  assert.equal(confirmedPendingUser(optimistic, [row(correct)]), true);
});

test('multiple same-name Tasks are references, including when there is no other text', () => {
  const first = { ...target, createRequestId: ids.createRequestId };
  const second = { ...target, taskId: 'task-2', createRequestId: 'ec714bef-8ece-4864-9140-afc96c8aa1b9' };
  second.token = devboxMentionToken(second);
  const text = `${second.token}\n${first.token}`;
  const { prompt, displayText } = buildDevboxTargetsPrompt(text, [first, second], ids.messageId);
  assert.doesNotMatch(prompt, /新建一个空 Chat/);
  assert.equal(displayText, '@预发机 / 支付重构\n@预发机 / 支付重构');
  const native = '<system-context>当前会话</system-context>\n' + prompt + '\n附件';
  const saved = parseDevboxTargetMessage(native);
  assert.equal(saved.mode, 'reference');
  assert.equal(saved.draftText, text);
  assert.equal(saved.text, text + '\n附件');
  assert.deepEqual(saved.mentions.map(item => item.taskId), ['task-2', 'task-1']);
  assert.equal(chatMentionDisplayText(saved.draftText, saved.mentions), displayText);
  assert.equal(parseDevboxTargetMessage(prompt.replace('target-index="2"', 'target-index="1"')), null);
  assert.equal(parseDevboxTargetMessage(prompt.replace('"mode":"reference"', '"mode":"create"')), null);

  const optimistic = { requestId: ids.messageId, baselineUserCount: 0, mentions: [first, second] };
  const row = { kind: 'user', native: true, text: native };
  assert.equal(confirmedPendingUser(optimistic, [row]), true);
  assert.equal(confirmedPendingUser({ ...optimistic, mentions: [first] }, [row]), false);
  assert.equal(confirmedPendingUser({ ...optimistic, mentions: [first, box] }, [row]), false);
  assert.equal(confirmedPendingUser(optimistic, [{ ...row, text: buildDevboxTargetPrompt(first.token, first, ids).prompt }]), false);
});
