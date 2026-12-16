import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import ts from 'typescript';

const require = createRequire(import.meta.url);
const exports = {};
const code = ts.transpileModule(readFileSync(new URL('../app/components/ChatMessageOrigin.tsx', import.meta.url), 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
}).outputText;
new Function('exports', 'require', code)(exports, (name) => {
  if (name === '@/theme/tokens') return { radius: { sm: 8 }, space: { 1: 4 }, typography: { fontSize: { xs: 11 } } };
  if (name === '../lib/basePath') return { withBase: (value) => `/weacon${value}` };
  return require(name);
});
const render = (origin) => renderToStaticMarkup(React.createElement(exports.ChatMessageOrigin, { origin }));

test('source bubble renders an accessible icon link with the platform prefix and encoded IDs', () => {
  const html = render({ title: '来源 A', taskId: 'task a', chatId: 'a&c' });
  assert.match(html, /来自对话：来源 A/);
  assert.match(html, /aria-label="打开来源对话"/);
  assert.match(html, /href="\/weacon\/tasks\?task=task%20a&amp;chat=a%26c"/);
  assert.match(html, /target="_blank"/);
  assert.match(html, /rel="noopener noreferrer"/);
});

test('legacy messages omit the bubble; inaccessible sources omit both title and link', () => {
  assert.equal(render(undefined), '');
  const html = render({ title: null });
  assert.match(html, /来自其他对话/);
  assert.doesNotMatch(html, /href=|打开来源对话/);
});
