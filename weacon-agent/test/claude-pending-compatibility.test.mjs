import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import ts from 'typescript';
import { readClaudeSessionHistory } from '../dist/actions/session-history.js';
import * as protocol from '../../platform/app/lib/claudeProtocolMessage.mjs';
import { parseClaudeSkillInjection } from '../../platform/app/lib/claudeSkillInjection.mjs';
import { reconcileAcceptedUserMessages } from '../../platform/app/lib/acceptedUserMessages.mjs';
import { confirmedPendingUser, reconcilePendingUsers, compareChatEvents } from '../../platform/app/lib/pendingUserMessages.mjs';
import { inlineImagesWithoutResources } from '../../platform/app/lib/chatInlineImageResources.mjs';

const source = fs.readFileSync(new URL('../../platform/app/tasks-claude-chat-panel.tsx', import.meta.url), 'utf8');
const ast = ts.createSourceFile('panel.tsx', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const reducer = ast.statements.find((node) => ts.isFunctionDeclaration(node) && node.name?.text === 'reduceEvents');
const code = ts.transpileModule(reducer.getText(ast), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
const bindings = { ...protocol, parseClaudeSkillInjection, reconcileAcceptedUserMessages,
  compareEvents: compareChatEvents, eventIdentity: (row) => `${row.actionId}:${row.payload.seq}`,
  extractChatInlineImages: () => [], inlineImagesWithoutResources };
const reduce = new Function(...Object.keys(bindings), code + ';return reduceEvents;')(...Object.values(bindings));

function history(t, rows, actors = new Map()) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'weacon-claude-pending-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const sessionId = '11111111-1111-4111-8111-111111111111';
  const dir = path.join(root, 'projects', 'project');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, sessionId + '.jsonl'), rows.map((row) => JSON.stringify(row)).join('\n'));
  const native = readClaudeSessionHistory(sessionId, root);
  return reduce(native.events.map((row) => ({ stage: row.type, actionId: row.action_id, createdAt: row.created_at,
    payload: { ...row.payload, ...(actors.has(row.payload.messageId) ? { actor: actors.get(row.payload.messageId) } : {}) } })));
}
const user = (uuid, text, second = 0) => ({ type: 'user', uuid, timestamp: `2026-10-30T00:00:0${second}Z`,
  message: { role: 'user', content: [{ type: 'text', text }] } });
const actor = (id) => ({ id, name: id, avatar: `${id}.png` });

test('actual old Claude UUID history retains native IDs without fabricating client proof', (t) => {
  const view = history(t, [user('old-native-a', 'A'), user('old-native-b', 'B', 2)]);
  assert.deepEqual(view.map((message) => message.clientMessageIds), [[], []]);
  assert.ok(view[1].nativeMessageIds.includes('old-native-b'));
  const waiting = [{ requestId: 'different-platform-b-request', baselineUserCount: 1 }];
  assert.deepEqual(reconcilePendingUsers(waiting, view), []);
  assert.equal(confirmedPendingUser({ requestId: 'old-native-b', baselineUserCount: 10 }, view), true);
});

test('new attributed history does not let C confirm B, while a following unidentified old input keeps count compatibility', (t) => {
  const actors = new Map([['alice', actor('alice')], ['carol', actor('carol')]]);
  const view = history(t, [user('alice', 'same'), user('carol', 'same', 2)], actors);
  assert.deepEqual(view.map((message) => message.clientMessageIds), [['alice', 'alice'], ['carol', 'carol']]);
  const pendingB = { requestId: 'bob', baselineUserCount: 1 };
  assert.equal(confirmedPendingUser(pendingB, view), false);
  const mixed = history(t, [user('alice', 'same'), user('old-b-native', 'transformed B', 2)], actors);
  assert.equal(confirmedPendingUser(pendingB, mixed), true);
});

test('actual command-to-Skill producer preserves authoritative C client identity for pending confirmation', (t) => {
  const envelope = '<command-message>xdev-fe:start-work</command-message>\n<command-name>/xdev-fe:start-work</command-name>\n<command-args>C request</command-args>';
  const view = history(t, [user('alice', 'A'), user('carol', envelope, 1),
    user('injection', 'Base directory for this skill: /workspace/.claude/skills/start-work\n\n# start-work\n\nSkill instructions.', 2)],
  new Map([['alice', actor('alice')], ['carol', actor('carol')]]));
  const prompt = view.find((message) => message.kind === 'user' && message.actor?.id === 'carol');
  assert.ok(prompt); assert.equal(prompt.text, 'C request'); assert.ok(prompt.clientMessageIds.includes('carol'));
  assert.equal(confirmedPendingUser({ requestId: 'bob', baselineUserCount: 1 }, view), false);
  assert.equal(confirmedPendingUser({ requestId: 'carol', baselineUserCount: 1 }, view), true);
});
