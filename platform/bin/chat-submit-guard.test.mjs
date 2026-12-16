import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import ts from 'typescript';
import { assertNoSelfChatMention } from '../app/lib/chatMentions.mjs';
import * as queueDispatch from '../app/lib/chatQueueDispatch.mjs';

function loadGuard() {
  const source = fs.readFileSync(new URL('../app/components/useChatSubmitGuard.ts', import.meta.url), 'utf8');
  const compiled = ts.transpileModule(source, { compilerOptions: {
    module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022,
  } }).outputText;
  const exports = {};
  new Function('exports', 'require', compiled)(exports, () => ({
    // A fresh memo result simulates separate keyed panel mounts, not one surviving ref.
    useMemo: (factory) => factory(),
  }));
  return exports;
}

const { createChatSubmitGuard } = loadGuard();
const deferred = () => {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
};

test('the first submission runs immediately; mixed repeated triggers stay locked beyond the debounce window', async () => {
  let now = 0, calls = 0;
  const guard = createChatSubmitGuard(() => now);
  const pending = deferred();
  const submit = async () => { calls++; await pending.promise; };
  const first = guard(submit);
  assert.equal(calls, 1, 'no timer delays the first send');
  await guard(submit);
  now = 2000;
  await guard(submit);
  assert.equal(calls, 1, 'a slow request remains locked');
  pending.resolve();
  await first;
  await guard(async () => { calls++; });
  assert.equal(calls, 2, 'the next intentional send is allowed once settled');
});

test('fast responses still debounce a double click, and discarded triggers never schedule a trailing send', async () => {
  let now = 0, calls = 0;
  const guard = createChatSubmitGuard(() => now);
  const submit = async () => { calls++; };
  await guard(submit);
  now = 499;
  await guard(submit);
  assert.equal(calls, 1);
  now = 500;
  await guard(submit);
  assert.equal(calls, 2);
});

test('both thrown errors and rejected promises release the lock for a deliberate retry', async () => {
  for (const fail of [() => { throw new Error('failed'); }, async () => { throw new Error('failed'); }]) {
    let now = 0, calls = 0;
    const guard = createChatSubmitGuard(() => now);
    await assert.rejects(guard(fail), /failed/);
    now = 500;
    await guard(async () => { calls++; });
    assert.equal(calls, 1);
  }
});

test('separate panel mounts share an in-flight lock without blocking another Chat', async () => {
  const { useChatSubmitGuard } = loadGuard();
  const pending = deferred();
  const a = useChatSubmitGuard('a');
  const first = a(() => pending.promise);
  let calls = 0;
  await useChatSubmitGuard('b')(async () => { calls++; });
  const remounted = useChatSubmitGuard('a');
  assert.notEqual(remounted, a, 'the returning panel has a fresh Hook instance');
  await remounted(async () => { calls++; });
  assert.equal(calls, 1);
  pending.resolve();
  await first;
});

test('an old panel callback cannot bypass the registry after idle cleanup', async () => {
  let now = 0, calls = 0;
  const getGuard = loadGuard().createChatSubmitGuardRegistry(() => now);
  const old = getGuard('a');
  await old(async () => { calls++; });
  now = 600;
  const pending = deferred();
  const first = getGuard('a')(async () => { calls++; await pending.promise; });
  now = 2000;
  await old(async () => { calls++; });
  await getGuard('b')(async () => { calls++; });
  assert.equal(calls, 3, 'cleanup must retain pending Chats while allowing other Chats');
  pending.resolve();
  await first;
  await getGuard('a')(async () => { calls++; });
  assert.equal(calls, 4);
});

function panelCallback(file) {
  const source = fs.readFileSync(new URL(`../app/${file}`, import.meta.url), 'utf8');
  const ast = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  let callback;
  function visit(node) {
    if (ts.isVariableDeclaration(node) && node.name.getText(ast) === 'send') callback = node.initializer.arguments[0].getText(ast);
    ts.forEachChild(node, visit);
  }
  visit(ast);
  assert.ok(callback);
  const compiled = ts.transpileModule(`const send = ${callback};`, {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText;
  return (bindings) => new Function(...Object.keys(bindings), `${compiled}; return send;`)(...Object.values(bindings));
}

function panelBindings(overrides = {}) {
  return {
    ...queueDispatch, assertNoSelfChatMention,
    workingDirectoryReady: true, steering: { busy: false }, collaborationTarget: null,
    hasUserReferences: false, userReferences: { blocked: false, retain() {} },
    modelSavingRef: { current: false }, effortContext: { saving: false }, composerReady: true, presentation: 'main',
    input: 'hello', selectedResources: [], selectedMentions: [], chatId: 'chat',
    commands: [], providerName: 'Codex', cwdRepo: undefined, cwdPath: '.', fullAccess: true,
    sessionInitialized: true, running: false, messageQueue: [], CHAT_MESSAGE_QUEUE_LIMIT: 3, getTraexHistoryBaseline: () => undefined,
    composerCapabilitiesReady: true, models: [], claudeSkillMentionForPrompt: () => null,
    setInput() {}, setCaret() {}, setSelectedMentions() {}, setSelectedResources() {}, setCollaborationTarget() {}, clearMatchingDraft() {},
    queueDispatchBlocked: { current: false }, message: { info() {}, warning() {}, error() {} },
    ...overrides,
  };
}

for (const file of ['tasks-app-server-chat-panel.tsx', 'tasks-claude-chat-panel.tsx']) {
  const callback = panelCallback(file);
  test(`${file}: switching away and back during enqueue cannot send the restored draft twice`, async () => {
    const { useChatSubmitGuard } = loadGuard();
    const pending = deferred(), sent = [];
    const bindings = panelBindings({
      enqueueMessage: async (draft) => { sent.push(draft); await pending.promise; },
    });
    const original = useChatSubmitGuard('chat');
    const first = callback({ ...bindings, submitOnce: original })();
    const remounted = useChatSubmitGuard('chat');
    assert.notEqual(remounted, original);
    await callback({ ...bindings, submitOnce: remounted })();
    assert.equal(sent.length, 1, 'restoring the persisted draft must not enqueue a second UUID');
    pending.resolve();
    await first;
  });

  for (const invalid of [
    { input: '' },
    { input: ' \n ' },
    { composerReady: false },
    { steering: { busy: true } },
    { hasUserReferences: true, selectedMentions: [{ kind: 'user', token: '@user' }] },
    { messageQueue: [{}, {}, {}] },
    { input: '@chat:chat', selectedMentions: [{ kind: 'chat', token: '@chat:chat', chatId: 'chat' }] },
    ...(file.includes('claude') ? [{ input: '/model invalid' }] : [{ modelSavingRef: { current: true } }]),
  ]) {
    test(`${file}: invalid submission ${JSON.stringify(invalid)} does not debounce the next valid send`, async () => {
      let now = 0, locks = 0;
      const guard = createChatSubmitGuard(() => now), sent = [];
      const bindings = panelBindings({
        submitOnce: (submit) => { locks++; return guard(submit); },
        SELF_CHAT_REFERENCE_ERROR: '不能在会话中引用自身',
        enqueueMessage: async (draft) => { sent.push(draft); },
      });
      await callback({ ...bindings, ...invalid })();
      assert.equal(locks, 0, 'validation must run before acquiring any submission slot');
      assert.equal(sent.length, 0);
      now = 200;
      await callback(bindings)();
      assert.equal(sent.length, 1);
    });
  }

  for (const sessionInitialized of [false, true]) {
    test(`${file}: repeated sends produce one ${sessionInitialized ? 'queued' : 'direct'} submission with its attachments`, async () => {
      let now = 0;
      const pending = deferred(), sent = [];
      const resources = [{ resourceId: 'image' }];
      const bindings = {
        ...queueDispatch, assertNoSelfChatMention,
        submitOnce: createChatSubmitGuard(() => now),
        workingDirectoryReady: true, steering: { busy: false }, collaborationTarget: null,
        hasUserReferences: false, userReferences: { blocked: false, retain() {} },
        modelSavingRef: { current: false }, effortContext: { saving: false }, composerReady: true, presentation: 'main',
        input: 'hello', selectedResources: resources, selectedMentions: [], chatId: 'chat',
        commands: [], providerName: 'Codex', cwdRepo: undefined, cwdPath: '.', fullAccess: true,
        sessionInitialized, running: false, messageQueue: [], CHAT_MESSAGE_QUEUE_LIMIT: 3, getTraexHistoryBaseline: () => undefined,
        claudeSkillMentionForPrompt: () => null,
        setInput() {}, setCaret() {}, setSelectedMentions() {}, setSelectedResources() {}, setCollaborationTarget() {}, clearMatchingDraft() {},
        queueDispatchBlocked: { current: false },
        message: { info: assert.fail, warning: assert.fail, error: assert.fail },
        enqueueMessage: async (draft) => { sent.push(draft); await pending.promise; },
        dispatchMessage: async (draft) => { sent.push(draft); await pending.promise; return 'sent'; },
      };
      const send = callback(bindings);
      const first = send();
      await send();
      now = 2000;
      const rerenderedSend = callback({ ...bindings });
      await rerenderedSend();
      assert.equal(sent.length, 1, 'keyboard, click and stale render cannot submit another message');
      assert.equal(sent[0].text, 'hello');
      assert.deepEqual(sent[0].resources, resources);
      pending.resolve();
      await first;
      await callback({ ...bindings, input: 'next prompt' })();
      assert.equal(sent.length, 2);
      assert.equal(sent[1].text, 'next prompt');
      assert.notEqual(sent[1].id, sent[0].id);
    });
  }
}
