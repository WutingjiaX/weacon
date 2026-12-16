import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import ts from 'typescript';
import { composerTrigger, replaceComposerTrigger } from '../app/lib/composerCompletion.mjs';
import { hasChatMentionToken, hasUserMentionToken } from '../app/lib/chatMentions.mjs';

for (const allowDollar of [false, true]) {
  for (const marker of ['@', '/', ...(allowDollar ? ['$'] : [])]) {
    test(`${allowDollar ? 'app-server' : 'Claude'} ${marker} opens at every insertion position, ignoring the suffix`, () => {
      for (const prefix of ['', '测试', 'word', '测试 ', 'word\t', '第一行\n', '（', '/model ']) {
        for (const suffix of ['', '测试测试', '后面 已有文案', '\n第二行', '@other /goal']) {
          const caret = prefix.length + 1;
          const trigger = composerTrigger(`${prefix}${marker}${suffix}`, caret, allowDollar);
          assert.equal(trigger?.type, marker === '/' ? 'slash' : 'mention', JSON.stringify({ prefix, suffix }));
          assert.equal(trigger.query, '');
          assert.equal(trigger.start, prefix.length);
          assert.equal(trigger.end, caret);
        }
      }
    });
  }
}

test('queries stop at the caret; whitespace closes completion and a fresh marker starts a new query', () => {
  const text = '测试@change后面不参与';
  assert.equal(composerTrigger(text, '测试@change'.length).query, 'change');
  assert.equal(composerTrigger('/GOAL已有文案', 5).query, 'goal');
  for (const text of ['', '普通文案', '@query ', '/goal\n', 'a@b done']) {
    assert.equal(composerTrigger(text, text.length), null);
  }
  assert.equal(composerTrigger('@old@', 5).query, '');
  assert.equal(composerTrigger('/old/', 5).query, '');
});

test('slashes inside references keep the full mention query and replacement range', () => {
  for (const allowDollar of [false, true]) {
    for (const marker of ['@', ...(allowDollar ? ['$'] : [])]) {
      for (const query of ['src/', 'src/app', 'src/nested/app.ts', '/absolute/file', 'plugin/skill']) {
        const prefix = '前文';
        const before = `${prefix}${marker}${query}`;
        const text = `${before}后文 保留`;
        const trigger = composerTrigger(text, before.length, allowDollar);
        assert.deepEqual(trigger, { type: 'mention', marker, query, start: prefix.length, end: before.length });
        const replacement = `${marker}src/selected.ts `;
        assert.deepEqual(replaceComposerTrigger(text, trigger, replacement), {
          text: `${prefix}${replacement}后文 保留`, caret: prefix.length + replacement.length,
        });
      }
      const completedPath = `${marker}src/model `;
      assert.equal(composerTrigger(completedPath, completedPath.length, allowDollar), null);
    }
  }
  assert.equal(composerTrigger('@old/path@', 10).query, '');
  assert.equal(composerTrigger('@old/path$skill', 14, true).marker, '$');
  const fresh = '@src/app /';
  assert.equal(composerTrigger(fresh, fresh.length).type, 'slash');
});

test('model IDs retain their slash separators without becoming slash commands', () => {
  for (const allowDollar of [false, true]) {
    for (const query of ['', 'openai/', 'openai/gpt-5', 'provider/org/model']) {
      const prefix = '前文';
      const before = `${prefix}/model ${query}`;
      const text = `${before}后文`;
      const trigger = composerTrigger(text, before.length, allowDollar);
      assert.deepEqual(trigger, { type: 'model', query, start: prefix.length, end: before.length });
      assert.deepEqual(replaceComposerTrigger(text, trigger, ''), { text: `${prefix}后文`, caret: prefix.length });
    }
  }
});

test('choosing references preserves text around the caret and produces valid full tokens', () => {
  for (const prefix of ['', 'word', '（', '前文\n']) {
    const input = `${prefix}@us原文 保留`;
    const trigger = composerTrigger(input, prefix.length + 3);
    for (const token of ['@chat:chat-id', '@user:owner']) {
      const result = replaceComposerTrigger(input, trigger, `${token} `);
      const separator = prefix === 'word' ? ' ' : '';
      assert.equal(result.text, `${prefix}${separator}${token} 原文 保留`);
      assert.equal(result.caret, prefix.length + separator.length + token.length + 1);
      assert.equal(token.startsWith('@chat:') ? hasChatMentionToken(result.text, 'chat-id') : hasUserMentionToken(result.text, 'owner'), true);
    }
  }
});

test('command insertion and immediate commands preserve surrounding drafts, including model selection', () => {
  const input = '前文/go原文';
  const trigger = composerTrigger(input, 5);
  assert.deepEqual(replaceComposerTrigger(input, trigger, '/goal '), { text: '前文/goal 原文', caret: 8 });
  assert.deepEqual(replaceComposerTrigger(input, trigger, ''), { text: '前文原文', caret: 2 });
  const modelInput = '前文/model so原文';
  const model = composerTrigger(modelInput, 11);
  assert.equal(model.type, 'model');
  assert.equal(model.query, 'so');
  assert.deepEqual(replaceComposerTrigger(modelInput, model, ''), { text: '前文原文', caret: 2 });
});

// Execute the actual panels' handlers as well as the shared parser so a missing
// caret update, stale dismissal or whole-draft replacement regresses this test.
for (const panel of ['tasks-claude-chat-panel.tsx', 'tasks-app-server-chat-panel.tsx']) {
  test(`${panel} wires input and selection to completion, replacement and menu reopening`, () => {
    const source = readFileSync(new URL(`../app/${panel}`, import.meta.url), 'utf8');
    const ast = ts.createSourceFile(panel, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
    const expressions = {};
    function visit(node) {
      if (ts.isVariableDeclaration(node) && ['trigger', 'replaceTrigger'].includes(node.name.getText(ast))) {
        expressions[node.name.getText(ast)] = node.initializer.arguments[0].getText(ast);
      }
      if ((ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) && node.tagName.getText(ast) === 'ChatComposerInput') {
        for (const prop of node.attributes.properties) {
          if (['onChange', 'onSelect'].includes(prop.name?.getText(ast))) expressions[prop.name.getText(ast)] = prop.initializer.expression.getText(ast);
        }
      }
      ts.forEachChild(node, visit);
    }
    visit(ast);
    let input = '', caret = 0, activated, dismissed = true, selection;
    const bindings = {
      composerTrigger, replaceComposerTrigger, chatId: 'current',
      setInput: (value) => { input = value; }, setCaret: (value) => { caret = value; },
      setMenuActivatedChatId: (value) => { activated = value; },
      setMenuDismissed: (value) => { dismissed = value; },
      textareaRef: { current: { focus() {}, nativeElement: { focus() {}, setSelectionRange(start, end) { selection = [start, end]; } } } },
      window: { requestAnimationFrame: (fn) => fn() },
    };
    function evaluate(name, extra = {}) {
      assert.ok(expressions[name], `${name} must exist`);
      const scope = { ...bindings, input, caret, ...extra };
      const compiled = ts.transpileModule(`const handler = ${expressions[name]};`, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
      return new Function(...Object.keys(scope), `${compiled}; return handler;`)(...Object.values(scope));
    }
    for (const marker of ['@', '/']) {
      const target = { value: `前文${marker}后文`, selectionStart: 3 };
      dismissed = true;
      evaluate('onChange')({ target });
      assert.equal(activated, 'current');
      assert.equal(dismissed, false);
      let trigger = evaluate('trigger')();
      assert.equal(trigger.query, '');
      assert.equal(trigger.start, 2);
      const replacement = marker === '@' ? '@chat:other ' : '/goal ';
      evaluate('replaceTrigger', { trigger })(replacement);
      assert.equal(input, `前文${replacement}后文`);
      assert.equal(dismissed, true);
      assert.deepEqual(selection, [2 + replacement.length, 2 + replacement.length]);
      // Clicking before the query recomputes from the real selection position.
      evaluate('onSelect')({ currentTarget: { selectionStart: 2 } });
      assert.equal(evaluate('trigger')(), null);
    }
  });
}
