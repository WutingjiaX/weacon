import { inlineImagesWithoutResources } from '../app/lib/chatInlineImageResources.mjs';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import ts from 'typescript';
import * as protocol from '../app/lib/claudeProtocolMessage.mjs';
import { parseClaudeSkillInjection } from '../app/lib/claudeSkillInjection.mjs';
import { reconcileAcceptedUserMessages } from '../app/lib/acceptedUserMessages.mjs';
import { compareChatEvents } from '../app/lib/pendingUserMessages.mjs';

const source = readFileSync(new URL('../app/tasks-claude-chat-panel.tsx', import.meta.url), 'utf8');
const ast = ts.createSourceFile('panel.tsx', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const reducer = ast.statements.find((node) => ts.isFunctionDeclaration(node) && node.name?.text === 'reduceEvents');
const compiled = ts.transpileModule(reducer.getText(ast), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
const bindings = { ...protocol, parseClaudeSkillInjection, reconcileAcceptedUserMessages,
  compareEvents: compareChatEvents, eventIdentity: (row) => `${row.actionId}:${row.payload.seq}`,
  extractChatInlineImages: () => [], inlineImagesWithoutResources,
};
const reduce = new Function(...Object.keys(bindings), `${compiled}; return reduceEvents;`)(...Object.values(bindings));
const alice = { id: 'alice', name: 'Alice', avatar: 'alice.png' };
const bob = { id: 'bob', name: 'Bob', avatar: 'bob.png' };
const envelope = (name, args = '') => `<command-message>${name}</command-message>\n<command-name>/${name}</command-name>\n<command-args>${args}</command-args>`;
const user = (id, text, actor, seq = 0) => ({ actionId: 'native', createdAt: '2026-10-29T00:00:00Z', stage: 'progress',
  payload: { seq, native: true, actor, event: { type: 'user', uuid: `native-${id}`, weaconMessageId: id, message: { content: [{ type: 'text', text }] } } } });

test('native slash commands restore the sender and both native/client message IDs', () => {
  const [message] = reduce([user('first', envelope('review', '检查修改'), alice)]);
  assert.equal(message.kind, 'command');
  assert.equal(message.role, 'user');
  assert.deepEqual(message.actor, alice);
  assert.equal(message.native, true);
  assert.deepEqual(new Set(message.nativeMessageIds), new Set(['native-first', 'first']));
  assert.equal(message.args, '检查修改');
});

test('batched same-text commands keep their own authoritative actors', () => {
  const first = user('first', envelope('review'), alice).payload.event;
  const second = { ...user('second', envelope('review'), bob).payload.event, weaconActor: bob };
  const messages = reduce([{ actionId: 'native', stage: 'progress', payload: { seq: 0, native: true, actor: alice, events: [first, second] } }]);
  assert.equal(messages.length, 2);
  assert.deepEqual(messages.map((message) => message.actor.id), ['alice', 'bob']);
  assert.deepEqual(messages.map((message) => message.nativeMessageIds[1]), ['first', 'second']);
});

test('slash Skill conversion inherits command attribution and identity without leaking its body', () => {
  const events = [user('skill', envelope('xdev-fe:start-work', '修复登录'), bob),
    user('injection', 'Base directory for this skill: /workspace/.claude/skills/start-work\n\n# start-work\n\nPrivate Skill instructions.', undefined, 1)];
  const prompt = reduce(events).find((message) => message.kind === 'user');
  assert.ok(prompt);
  assert.deepEqual(prompt.actor, bob);
  assert.deepEqual(new Set(prompt.nativeMessageIds), new Set(['native-skill', 'skill']));
  assert.equal(prompt.skillName, '/xdev-fe:start-work');
  assert.match(prompt.text, /修复登录/);
  assert.doesNotMatch(prompt.text, /Private Skill instructions/);
});

test('assistant command-shaped output does not acquire the human actor', () => {
  const event = user('assistant', envelope('review'), alice);
  event.payload.event.type = 'assistant';
  const [message] = reduce([event]);
  assert.equal(message.role, 'assistant');
  assert.equal(message.actor, undefined);
  assert.notEqual(message.native, true);
  assert.deepEqual(message.nativeMessageIds ?? [], []);
});
