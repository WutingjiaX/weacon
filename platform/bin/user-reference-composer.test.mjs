import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import ts from 'typescript';
import { hasUserMentionToken, pruneChatMentions } from '../app/lib/chatMentions.mjs';
import { parseLeadingUserSessionPrompt, userSessionDisplayText } from '../app/lib/userReferencePrompt.mjs';

const user = { kind: 'user', userId: 'liuzhonghua.elaine', label: 'Elaine', token: '@user:liuzhonghua.elaine', referenceId: 'snapshot-1' };
test('user references require a matching full token and preserve their snapshot identity', () => {
  const file = { kind: 'file', path: 'a.ts', token: '@a.ts' };
  assert.deepEqual(pruneChatMentions(`分析 ${user.token} 的实现 @a.ts`, [user, file]), [user, file]);
  for (const value of ['', '@user:liuzhonghua', `${user.token}.extra`, `${user.token}-extra`, `https://example.test/${user.token}`]) {
    assert.equal(hasUserMentionToken(value, user.userId), false);
    assert.deepEqual(pruneChatMentions(value, [user, file]), [file]);
  }
  assert.deepEqual(pruneChatMentions(user.token, [{ ...user, token: '@user:other' }]), []);
});

test('historical session and instructions wrappers are hidden while preserving the question and names', () => {
  const wrapper = '<weacon-user-sessions user-id="liuzhonghua.elaine" name="Elaine &amp; Co" reference-id="snapshot-1">/worktree/.weacon-context/manifest.json</weacon-user-sessions>';
  const first = parseLeadingUserSessionPrompt(`${wrapper}\n<weacon-user-sessions-instructions>Read manifest and analyze</weacon-user-sessions-instructions>\n${user.token} 分析实现`);
  assert.equal(first.reference.path, '/worktree/.weacon-context/manifest.json');
  assert.equal(first.reference.referenceId, 'snapshot-1');
  const next = parseLeadingUserSessionPrompt(first.text);
  assert.equal(next.reference, null);
  assert.equal(userSessionDisplayText(next.text, [first.reference]), '@Elaine & Co 分析实现');
  assert.equal(parseLeadingUserSessionPrompt(`我写了一段 ${wrapper}`), null);
});

function callback(file, name, bindings) {
  const source = fs.readFileSync(new URL(`../app/${file}`, import.meta.url), 'utf8');
  const ast = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  let body;
  const visit = (node) => {
    if (ts.isVariableDeclaration(node) && node.name.getText(ast) === name) body = node.initializer.arguments[0].getText(ast);
    ts.forEachChild(node, visit);
  };
  visit(ast);
  assert.ok(body);
  const compiled = ts.transpileModule(`const callback = ${body};`, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  return new Function(...Object.keys(bindings), `${compiled}; return callback;`)(...Object.values(bindings));
}

for (const [file, name, option] of [
  ['tasks-app-server-chat-panel.tsx', 'selectMention', { kind: 'user', userId: user.userId, label: user.label }],
  ['tasks-claude-chat-panel.tsx', 'selectOption', { type: 'mention', mention: { kind: 'user', userId: user.userId, label: user.label } }],
]) {
  test(`${file} adds multiple users alongside other references and starts local preparation`, () => {
    const previous = [{ kind: 'chat', chatId: 'other', token: '@chat:other' }, { kind: 'user', userId: 'someone', token: '@user:someone' }];
    let mentions = previous;
    let input = '比较 @chat:other @';
    const prepared = [];
    const bindings = {
      chatId: 'current', message: { info: assert.fail },
      setInput: (update) => { input = typeof update === 'function' ? update(input) : update; },
      replaceTrigger: (token) => { input = input.replace(/@$/, token); },
      setSelectedMentions: (update) => { mentions = update(mentions); },
      setSelectedResources: assert.fail,
      setCollaborationTarget: assert.fail,
      setMentionItems: () => {}, setMenuDismissed: () => {},
      userReferences: { prepare: (id) => { prepared.push(id); } },
    };
    callback(file, name, bindings)(option);
    assert.deepEqual(mentions, [...previous, { kind: 'user', userId: user.userId, label: user.label, token: user.token }]);
    assert.equal(input, `比较 @chat:other ${user.token} `);
    assert.deepEqual(prepared, [user.userId]);
    const disabled = structuredClone(option);
    (disabled.mention ?? disabled).enabled = false;
    callback(file, name, bindings)(disabled);
    assert.equal(prepared.length, 1);
  });
}

function referenceFixture() {
  const slots = [];
  let cursor = 0, effects = [], timer, currentMentions = [], requests = [];
  let nextReferences = [];
  const same = (a, b) => a && b && a.length === b.length && a.every((item, index) => Object.is(item, b[index]));
  const react = {
    useState(value) { const i = cursor++; if (!(i in slots)) slots[i] = value; return [slots[i], (next) => { slots[i] = typeof next === 'function' ? next(slots[i]) : next; }]; },
    useRef(value) { const i = cursor++; if (!(i in slots)) slots[i] = { current: value }; return slots[i]; },
    useMemo(fn, deps) { const i = cursor++; if (!slots[i] || !same(slots[i].deps, deps)) slots[i] = { value: fn(), deps }; return slots[i].value; },
    useCallback(fn, deps) { return react.useMemo(() => fn, deps); },
    useEffect(fn, deps) { const i = cursor++; if (!slots[i] || !same(slots[i].deps, deps)) effects.push(() => { slots[i]?.cleanup?.(); slots[i] = { deps, cleanup: fn() }; }); },
  };
  const source = fs.readFileSync(new URL('../app/components/ChatUserReferences.tsx', import.meta.url), 'utf8');
  const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX } }).outputText;
  const exports = {};
  const setMentions = (update) => { currentMentions = typeof update === 'function' ? update(currentMentions) : update; };
  const fetch = async (url, options) => {
    requests.push({ url, ...options });
    const method = options?.method || 'GET';
    return { ok: true, json: async () => method === 'POST' ? { ok: true, reference: { id: 'snapshot-2', userId: user.userId, status: 'ready', total: 2, completed: 2 } } : { ok: true, references: nextReferences } };
  };
  new Function('exports', 'require', 'fetch', 'setTimeout', 'clearTimeout', compiled)(exports, (name) => {
    if (name === 'react') return react;
    if (name.endsWith('/basePath')) return { withBase: (value) => value };
    return {};
  }, fetch, (fn) => { timer = fn; return 1; }, () => { timer = undefined; });
  const render = (mentions = currentMentions) => {
    currentMentions = mentions; cursor = 0; effects = [];
    const value = exports.useChatUserReferences('current', currentMentions, true, setMentions);
    for (const effect of effects) effect();
    return value;
  };
  return { render, requests, get mentions() { return currentMentions; }, setReferences: (value) => { nextReferences = value; }, tick: async () => { await timer?.(); }, settle: () => new Promise((resolve) => setImmediate(resolve)) };
}

test('progress binds immutable references, manual removal cancels, and sent drafts retain their data', async () => {
  const fixture = referenceFixture();
  fixture.render([]);
  assert.equal(fixture.requests.length, 0, 'no polling without a user reference');
  fixture.setReferences([{ id: 'snapshot-1', userId: user.userId, status: 'preparing', total: 2, completed: 1 }]);
  fixture.render([{ ...user, referenceId: undefined }]);
  await fixture.settle();
  let result = fixture.render();
  assert.equal(fixture.mentions[0].referenceId, 'snapshot-1');
  assert.equal(result.blocked, true);
  assert.equal(result.references[0].completed, 1);
  await result.prepare(user.userId);
  result = fixture.render();
  assert.equal(fixture.mentions[0].referenceId, 'snapshot-2');
  assert.equal(result.blocked, false);
  result.retain();
  fixture.render([]);
  assert.equal(fixture.requests.filter((request) => request.method === 'DELETE').length, 0, 'sending cannot race preparation cancellation');
  fixture.render([user]);
  await fixture.settle();
  fixture.render([]);
  assert.equal(fixture.requests.filter((request) => request.method === 'DELETE').length, 1);
  assert.ok(fixture.requests.at(-1).url.endsWith(`?referenceId=${user.referenceId}`));
});
