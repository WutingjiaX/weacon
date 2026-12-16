import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import ts from 'typescript';
import { assertNoSelfChatMention, SELF_CHAT_REFERENCE_ERROR } from '../app/lib/chatMentions.mjs';

// Exercise the complete panel send callback, including its running/queue guards.
const source = fs.readFileSync(new URL('../app/tasks-claude-chat-panel.tsx', import.meta.url), 'utf8');
const ast = ts.createSourceFile('panel.tsx', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
let callback;
function visit(node) {
  if (ts.isVariableDeclaration(node) && node.name.getText(ast) === 'send') callback = node.initializer.arguments[0].getText(ast);
  ts.forEachChild(node, visit);
}
visit(ast);
assert.ok(callback);
const compiled = ts.transpileModule(`const send = ${callback};`, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;

async function submit(input, overrides = {}) {
  const result = { saved: [], queued: [], sent: [], notices: [], input, opened: 0 };
  const bindings = {
    input, chatId: 'chat', presentation: 'main', workingDirectoryReady: true,
    steering: { busy: false }, effortContext: { saving: false }, collaborationTarget: null,
    hasUserReferences: false, userReferences: { blocked: false }, selectedMentions: [], selectedResources: [],
    composerReady: true, composerCapabilitiesReady: true, currentEffort: 'default', efforts: ['low', 'medium', 'high'],
    running: false, assertNoSelfChatMention, SELF_CHAT_REFERENCE_ERROR,
    message: { info: (value) => result.notices.push(value), warning: assert.fail, error: assert.fail },
    setInput: (next) => { result.input = typeof next === 'function' ? next(result.input) : next; },
    setCaret() {}, setMenuDismissed() {}, setEffortSelectorRequest: () => result.opened++,
    saveEffort: async (effort) => { result.saved.push(effort); return true; },
    enqueueMessage: async (draft) => result.queued.push(draft),
    dispatchMessage: async (draft) => result.sent.push(draft),
    ...overrides,
  };
  await new Function(...Object.keys(bindings), `${compiled}; return send();`)(...Object.values(bindings));
  return result;
}

test('/effort uses the configuration command in idle and running chats without entering the prompt queue', async () => {
  for (const running of [false, true]) {
    const result = await submit('/effort HIGH', { running });
    assert.deepEqual(result.saved, ['high']);
    assert.equal(result.input, '');
    assert.deepEqual(result.sent, []);
    assert.deepEqual(result.queued, []);
  }
});

test('/effort without an argument opens the same dropdown', async () => {
  const result = await submit('/effort', { running: true });
  assert.equal(result.opened, 1);
  assert.deepEqual(result.saved, []);
  assert.equal(result.input, '');
});

test('failed saves retain the command, and successful saves retain newly typed input', async () => {
  const failed = await submit('/effort high', { saveEffort: async () => false });
  assert.equal(failed.input, '/effort high');
  let draft = '/effort high';
  await submit(draft, {
    saveEffort: async () => { draft = 'a new question'; return true; },
    setInput: (update) => { draft = typeof update === 'function' ? update(draft) : update; },
  });
  assert.equal(draft, 'a new question');
});

test('capability loading and in-flight saves block command submission', async () => {
  for (const overrides of [{ composerCapabilitiesReady: false }, { effortContext: { saving: true } }]) {
    const result = await submit('/effort high', overrides);
    assert.deepEqual(result.saved, []);
    assert.equal(result.input, '/effort high');
    assert.equal(result.notices.length, 1);
  }
});

test('an unsupported Agent has an explicit notice and cannot open an empty dropdown', async () => {
  const result = await submit('/effort', { efforts: [] });
  assert.equal(result.opened, 0);
  assert.match(result.notices[0], /Agent.*Claude Code/);
});
