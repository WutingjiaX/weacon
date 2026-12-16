import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import ts from 'typescript';
import { assertNoSelfChatMention, SELF_CHAT_REFERENCE_ERROR } from '../app/lib/chatMentions.mjs';

const source = fs.readFileSync(new URL('../app/tasks-app-server-chat-panel.tsx', import.meta.url), 'utf8');
const ast = ts.createSourceFile('panel.tsx', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
let callback;
function visit(node) {
  if (ts.isVariableDeclaration(node) && node.name.getText(ast) === 'send') {
    callback = node.initializer.arguments[0].getText(ast);
  }
  ts.forEachChild(node, visit);
}
visit(ast);
assert.ok(callback);
const compiled = ts.transpileModule(`const send = ${callback};`, {
  compilerOptions: { target: ts.ScriptTarget.ES2022 },
}).outputText;

async function submit(input, overrides = {}) {
  const sent = [];
  const commandsRun = [];
  const bindings = {
    submitOnce: async (submit) => { await submit(); },
    assertNoSelfChatMention, SELF_CHAT_REFERENCE_ERROR, chatId: 'chat',
    input, workingDirectoryReady: true, steering: { busy: false },
    hasUserReferences: false, userReferences: { blocked: false, retain() {} },
    modelSavingRef: { current: false }, composerReady: true,
    selectedResources: [{ resourceId: 'image' }],
    selectedMentions: [{ kind: 'file', path: 'a.ts', token: '@a.ts' }],
    commands: [{ name: 'compact' }], providerName: 'Codex', presentation: 'main',
    message: { info: assert.fail, warning: assert.fail, error: assert.fail },
    runCommand: async (name) => commandsRun.push(name),
    collaborationTarget: null, cwdRepo: undefined, cwdPath: '.', fullAccess: true,
    sessionInitialized: true, running: false, messageQueue: [],
    getTraexHistoryBaseline: () => undefined, clearMatchingDraft() {},
    chatDraftDisposition: () => 'send', queueDispatchBlocked: { current: false },
    setInput() {}, setSelectedMentions() {}, setSelectedResources() {}, setCollaborationTarget() {},
    dispatchMessage: async (draft) => { sent.push(draft); return 'sent'; },
    CHAT_QUEUE_DISPATCH_DEFERRED: 'deferred', CHAT_QUEUE_DISPATCH_FAILED: 'failed',
    ...overrides,
  };
  await new Function(...Object.keys(bindings), `${compiled}; return send();`)(...Object.values(bindings));
  return { sent, commandsRun };
}

const skillName = 'xdev-fullstack:fullstack-prepare';
test('slash prompts reach the Agent unchanged without browser-generated skill references', async () => {
  const text = `/${skillName} 请准备 @a.ts`;
  const { sent, commandsRun } = await submit(text);
  assert.equal(sent[0].text, text);
  assert.deepEqual(sent[0].mentions, [{ kind: 'file', path: 'a.ts', token: '@a.ts' }]);
  assert.deepEqual(sent[0].resources, [{ resourceId: 'image' }]);
  assert.deepEqual(commandsRun, []);
});

test('built-in commands keep their command path', async () => {
  for (const name of ['compact', 'model']) {
    const { sent, commandsRun } = await submit(`/${name}`);
    assert.deepEqual(commandsRun, [name]);
    assert.deepEqual(sent, []);
  }
});

test('unknown slash prompt can enter the running message queue', async () => {
  const queued = [];
  const { sent } = await submit(`/${skillName}`, {
    running: true, chatDraftDisposition: () => 'queue', CHAT_MESSAGE_QUEUE_LIMIT: 10,
    enqueueMessage: async (draft) => queued.push(draft),
  });
  assert.equal(queued[0].text, `/${skillName}`);
  assert.deepEqual(sent, []);
});

test('temporary sidebars route new conversations through the slot toolbar', async () => {
  for (const text of ['/new', '/new next task', '/fork']) {
    const notices = [];
    const { sent, commandsRun } = await submit(text, {
      presentation: 'sidebar', commands: [{ name: 'new' }, { name: 'fork' }],
      message: { info: (value) => notices.push(value), warning: assert.fail, error: assert.fail },
    });
    assert.deepEqual(sent, []);
    assert.deepEqual(commandsRun, []);
    assert.match(notices[0], /上方.*新建对话/);
  }
  const main = await submit('/new', { commands: [{ name: 'new' }] });
  assert.deepEqual(main.commandsRun, ['new'], 'ordinary chat creation remains available in the main panel');
});
