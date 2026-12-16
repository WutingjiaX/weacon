import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import test from 'node:test';
import ts from 'typescript';
import { renderToStaticMarkup } from 'react-dom/server';
import { createElement } from 'react';

const require = createRequire(import.meta.url);
function load(file, modules = {}) {
  const exports = {};
  const source = readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
  const code = ts.transpileModule(source, { compilerOptions: {
    module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX,
  } }).outputText;
  new Function('exports', 'require', code)(exports, name => modules[name] ?? require(name));
  return exports;
}

const providers = load('module/tasks/providers.ts');
const marks = load('app/components/agentProviderMarks.ts');
const { AgentProviderIcon } = load('app/components/AgentProviderIcon.tsx', {
  '@/module/tasks/providers': providers, './agentProviderMarks': marks,
});

test('every provider uses its local vector paths, with no bitmap or filter stage', () => {
  assert.deepEqual(Object.keys(marks.AGENT_PROVIDER_MARKS), [...providers.CHAT_PROVIDERS]);
  for (const provider of providers.CHAT_PROVIDERS) {
    const asset = readFileSync(new URL(`../public/agent-icons/${provider}.svg`, import.meta.url), 'utf8');
    assert.doesNotMatch(asset, /<(?:image|filter|foreignObject)\b|data:image|<fe[A-Z]/);
    const mark = marks.AGENT_PROVIDER_MARKS[provider];
    assert.ok(mark.paths.length > 0, provider);
    assert.ok(asset.includes(`viewBox="${mark.viewBox}"`), provider);
    for (const path of mark.paths) assert.ok(asset.includes(`d="${path.d}"`), provider);

    const html = renderToStaticMarkup(createElement(AgentProviderIcon, {
      provider, size: 12, style: { color: '#76767c' },
    }));
    assert.match(html, /<svg\b/);
    assert.match(html, /fill="currentColor"/);
    assert.match(html, /width:12px;height:12px/);
    assert.match(html, /color:#76767c/);
    assert.ok(html.includes(`aria-label="${providers.providerLabel(provider)}"`));
    assert.ok(html.includes(`title="${providers.providerLabel(provider)}"`));
    assert.doesNotMatch(html, /<(?:image|filter|img|use)\b|data:image|mask-image|url\(/);
    for (const path of mark.paths) assert.ok(html.includes(`d="${path.d}"`), provider);
  }
});

test('decorative marks retain native vectors without a duplicate accessible label', () => {
  const html = renderToStaticMarkup(createElement(AgentProviderIcon, { provider: 'codex', decorative: true }));
  assert.match(html, /aria-hidden="true"/);
  assert.doesNotMatch(html, /role="img"|aria-label=|title=/);
  assert.match(html, /focusable="false"/);
  assert.match(html, /width:16px;height:16px/);
});
