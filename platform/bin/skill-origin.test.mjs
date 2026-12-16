import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import ts from 'typescript';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { skillOriginPresentation } from '../app/lib/skillOrigin.mjs';

test('legacy native scopes and missing metadata render reliable source tags', () => {
  for (const [skill, tags] of [
    [{ scope: 'repo' }, ['项目']], [{ scope: 'user' }, ['个人']], [{ scope: 'system' }, ['系统']],
    [{ location: 'project' }, ['项目']], [{ source: 'plugin' }, ['来源未知', '插件']],
    [{ name: 'official-looking-name' }, ['来源未知']], [{ scope: 'unrecognized' }, ['来源未知']],
  ]) assert.deepEqual(skillOriginPresentation(skill).tags, tags);
});

test('normalized source overrides legacy fields and plugin names remain literal text', () => {
  assert.deepEqual(skillOriginPresentation({ scope: 'user', origin: { scope: 'system', official: true } }).tags, ['系统', '官方']);
  const plugin = skillOriginPresentation({ scope: 'repo', origin: { scope: 'user', plugin: true, pluginName: '<demo>' } });
  assert.deepEqual(plugin.tags, ['个人', '插件']);
  assert.match(plugin.title, /插件：<demo>/);
});

function loadComponent() {
  const source = fs.readFileSync(new URL('../app/components/ComposerSkillOption.tsx', import.meta.url), 'utf8');
  const compiled = ts.transpileModule(source, { compilerOptions: {
    module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.React,
  } }).outputText;
  const tag = ({ children }) => React.createElement('span', { 'data-tag': true }, children);
  const text = ({ children }) => React.createElement('span', {}, children);
  const modules = {
    antd: { Tooltip: ({ title, children }) => React.createElement('span', { title }, children), Typography: { Text: text } },
    '@/theme/tokens': { space: { 1: 4 }, typography: { fontSize: { xs: 11 } } },
    '../lib/skillOrigin.mjs': { skillOriginPresentation },
    './BusinessTag': { BusinessTag: tag },
    './ComposerMatchText': { ComposerMatchText: ({ value }) => value },
    './ComposerSkillOption.module.css': { default: { row: 'row', content: 'content', heading: 'heading', tags: 'tags' } },
  };
  const exports = {};
  new Function('exports', 'require', 'React', compiled)(exports, (name) => {
    assert.ok(Object.hasOwn(modules, name), `unexpected dependency ${name}`);
    return modules[name];
  }, React);
  return exports.ComposerSkillOption;
}

test('same component renders @ and / origin tags with escaped tooltip and stable source markup', () => {
  const Component = loadComponent();
  const skill = { name: 'demo:search', description: '检索资料', origin: { scope: 'user', pluginName: '<demo>', plugin: true } };
  for (const slash of [false, true]) {
    const html = renderToStaticMarkup(React.createElement(Component, { skill, query: '', slash }));
    assert.match(html, /data-skill-scope="user"/);
    assert.match(html, /个人/);
    assert.match(html, /插件/);
    assert.match(html, /插件：&lt;demo&gt;/);
    assert.ok(!html.includes('<demo>'));
    assert.match(html, /class="content".*class="tags"/);
    if (slash) assert.match(html, /\/demo:search/);
  }
});
