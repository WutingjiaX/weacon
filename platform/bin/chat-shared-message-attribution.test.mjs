import { inlineImagesWithoutResources } from '../app/lib/chatInlineImageResources.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import ts from 'typescript';
import * as pending from '../app/lib/pendingUserMessages.mjs';
import * as accepted from '../app/lib/acceptedUserMessages.mjs';
import * as groups from '../app/lib/appServerUserMessages.mjs';
import * as roles from '../app/lib/appServerMessageRole.mjs';
import { acceptUserMessage, reconcileAcceptedUserMessages } from '../app/lib/acceptedUserMessages.mjs';
import { appServerUserMessageGroups } from '../app/lib/appServerUserMessages.mjs';
import { nativeSteeringMessageIds } from '../app/lib/composerSubmitIntent.mjs';

const alice = { id: 'alice', name: 'Alice', avatar: 'alice.png' };
const bob = { id: 'bob', name: 'Bob', avatar: 'bob.png' };
const receipt = (id, actor) => ({ delivery: 'accepted', messageId: id, nativeMessageId: `native-${id}`,
  text: '相同内容', actor, resources: [], mentions: [], acceptedAt: '2026-10-29T00:00:00Z' });

// Run the actual panel reducer; UI-only dependencies are not needed for user rows.
const panelExports = {};
const panelCode = ts.transpileModule(readFileSync(new URL('../app/tasks-app-server-chat-panel.tsx', import.meta.url), 'utf8')
  + '\nexport { reduceAppServerEvents };', { compilerOptions: {
  module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX,
} }).outputText;
const panelImports = {
  antd: { Typography: {} }, './lib/pendingUserMessages.mjs': pending,
  './lib/appServerUserMessages.mjs': groups, './lib/acceptedUserMessages.mjs': accepted,
  './lib/appServerMessageRole.mjs': roles, './chat-compaction-state': { terminalChatActionStatuses: () => new Map() },
  './components/ChatInlineImages': { extractChatInlineImages: () => [], inlineImagesWithoutResources },
};
new Function('require', 'exports', panelCode)((id) => panelImports[id] ?? {}, panelExports);
const reduce = (events) => panelExports.reduceAppServerEvents(events, 'Codex');

test('identical prompts retain distinct actors through reversed native history', () => {
  const events = acceptUserMessage(acceptUserMessage([], receipt('a', alice), 0), receipt('b', bob), 1);
  const native = ['b', 'a'].map((id) => ({ key: `native-${id}`, kind: 'user', text: '相同内容', native: true, nativeMessageIds: [`native-${id}`] }));
  const messages = reconcileAcceptedUserMessages(native, events);
  assert.equal(messages.length, 2);
  assert.deepEqual(messages.map((message) => message.actor.id), ['bob', 'alice']);
});

test('an attributed receipt cannot consume an unrelated legacy prompt by text and time', () => {
  const value = receipt('a', alice);
  const legacy = { key: 'legacy', kind: 'user', text: value.text, native: true, occurredAt: value.acceptedAt };
  const result = reconcileAcceptedUserMessages([legacy], acceptUserMessage([], value, 0));
  assert.equal(result.length, 2);
  assert.equal(result.find((message) => message.key === 'legacy').actor, undefined);
  assert.equal(result.find((message) => message.key !== 'legacy').actor.id, 'alice');
});

test('late authoritative attribution updates the accepted event without losing native mapping', () => {
  const original = { ...receipt('a', undefined) };
  const events = acceptUserMessage([], original, 0);
  const next = acceptUserMessage(events, receipt('a', alice), 1);
  assert.equal(next.length, 1);
  assert.equal(next[0].payload.actor.id, 'alice');
  assert.equal(next[0].payload.nativeMessageId, 'native-a');
  assert.equal(acceptUserMessage(next, original, 2)[0].payload.actor.id, 'alice');
});

const started = (id, actor) => ({ stage: 'started', actionId: 'run', payload: { sessionId: 'thread', messageId: id, text: '相同内容', actor } });
const native = (id, actor) => ({ stage: 'progress', actionId: 'run', payload: { sessionId: 'thread', actor,
  event: { weaconMessageId: id, weaconActor: actor, type: 'item.completed', item: { id: `native-${id}`, type: 'user_message', text: '相同内容' } } } });

test('native item IDs and weacon client IDs hand off each actor to the correct canonical prompt', () => {
  const a = started('a', alice), b = started('b', bob);
  const groups = appServerUserMessageGroups([a, b, native('b', bob), native('a', alice)]);
  assert.equal(groups.length, 2);
  assert.equal(groups[0].canonical, b);
  assert.equal(groups[1].canonical, a);
  assert.equal(groups[0].attributionMatched, true);
  assert.equal(groups[1].attributionMatched, true);
  assert.deepEqual(new Set(groups[0].ids), new Set(['native-b', 'b']));
  a.actionId = 'run-a'; b.actionId = 'run-b';
  const nativeA = native('a', alice), nativeB = native('b', bob);
  nativeA.actionId = 'run-a'; nativeB.actionId = 'run-b';
  const messages = reduce([a, b, nativeB, nativeA]);
  assert.equal(messages.length, 2);
  assert.deepEqual(messages.map((message) => message.actor.id), ['alice', 'bob']);
  assert.equal(new Set(messages.map((message) => message.key)).size, 2);
});

test('legacy display handoff remains compatible but cannot carry actor identity', () => {
  const source = started(undefined, alice);
  const event = native(undefined, undefined);
  const [group] = appServerUserMessageGroups([source, event]);
  assert.equal(group.canonical, source);
  assert.equal(group.attributionMatched, false);
  const messages = reduce([source, event]);
  assert.equal(messages.length, 1);
  assert.equal(messages[0].actor, undefined);
});

test('same-text source Chats remain distinct through live/history handoff and steering receipt reconciliation', () => {
  const originA = { chatId: 'source-a', taskId: 'task-a', title: 'A' };
  const originC = { chatId: 'source-c', taskId: 'task-c', title: 'C' };
  const a = started('a', alice), b = started('b', alice);
  a.payload.origin = originA; b.payload.origin = originC;
  a.actionId = 'run-a'; b.actionId = 'run-b';
  const nativeA = native('a', alice), nativeB = native('b', alice);
  nativeA.payload.event.weaconOrigin = originA; nativeB.payload.event.weaconOrigin = originC;
  nativeA.actionId = 'run-a'; nativeB.actionId = 'run-b';
  const messages = reduce([a, b, nativeB, nativeA]);
  assert.equal(messages.length, 2);
  assert.deepEqual(messages.map((message) => message.origin), [originA, originC]);
  const nativeOnly = reduce([nativeB, nativeA]);
  assert.deepEqual(nativeOnly.map((message) => message.origin), [originC, originA]);
  const receipts = acceptUserMessage([], { ...receipt('a', alice), origin: originA }, 0);
  const merged = reconcileAcceptedUserMessages(nativeOnly, receipts);
  assert.equal(merged.length, 2);
  assert.equal(merged.find((message) => message.clientMessageIds.includes('a')).origin.chatId, 'source-a');
  // A fresh read can revoke the source link even when an older receipt knew it.
  const hidden = reconcileAcceptedUserMessages([{ key: 'hidden', kind: 'user', nativeMessageIds: ['native-a'], origin: { title: null } }], receipts);
  assert.deepEqual(hidden[0].origin, { title: null });
});

test('Claude and app-server native events acknowledge the stable weacon message ID', () => {
  const events = [native('a', alice), { stage: 'progress', payload: { events: [{ type: 'user', uuid: 'claude-native', weaconMessageId: 'b' }] } }];
  const ids = nativeSteeringMessageIds(events);
  for (const id of ['native-a', 'a', 'claude-native', 'b']) assert.equal(ids.has(id), true, id);
});
