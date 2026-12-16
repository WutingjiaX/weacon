import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import ts from 'typescript';

const source = fs.readFileSync(new URL('../module/tasks/antigravity-model-settings.ts', import.meta.url), 'utf8');
const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } }).outputText;
const { resolveAntigravityModelSelection: select } = await import('data:text/javascript;base64,' + Buffer.from(compiled).toString('base64'));
const models = [{ id: 'native', supportedReasoningEfforts: [{ reasoningEffort: 'low' }, { reasoningEffort: 'high' }] }, { id: 'model-only' }];

test('Antigravity rejects a fabricated default effort and saves explicit native selections', () => {
  assert.deepEqual(select(models, { model: 'native', effort: 'low' }), { model: 'native', effort: 'low' });
  assert.deepEqual(select(models, { model: 'native', effort: 'high' }), { model: 'native', effort: 'high' });
  for (const effort of ['', undefined, 'default', 'max', 3]) assert.throws(() => select(models, { model: 'native', effort }));
  assert.throws(() => select(models, { model: 'missing', effort: 'low' }));
});

test('Antigravity supports a model without thinking options and a genuinely advertised empty value', () => {
  assert.deepEqual(select(models, { model: 'model-only' }), { model: 'model-only', effort: '' });
  assert.throws(() => select(models, { model: 'model-only', effort: 'high' }));
  assert.deepEqual(select([{ id: 'empty', supportedReasoningEfforts: [{ reasoningEffort: '' }] }], { model: 'empty', effort: '' }), { model: 'empty', effort: '' });
});

test('Antigravity selector offers only native efforts and saves model-only leaves', async () => {
  const component = fs.readFileSync(new URL('../app/components/AntigravityModelSelector.tsx', import.meta.url), 'utf8');
  const js = ts.transpileModule(component, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX } }).outputText;
  const sent = [], saved = [];
  const exports = {};
  const dependencies = {
    react: { useEffect() {}, useMemo: factory => factory(), useRef: current => ({ current }), useState: value => [value, () => {}] },
    'react/jsx-runtime': { jsx: (type, props) => ({ type, props }) },
    antd: { App: { useApp: () => ({ message: { error: error => { throw new Error(error); } } }) }, Cascader: 'cascader' },
    '../lib/basePath': { withBase: value => '/weacon' + value },
    './ChatComposerSelectorButton': { ChatComposerSelectorButton: 'button' },
  };
  new Function('require', 'exports', 'fetch', js)(name => {
    assert.ok(name in dependencies, name); return dependencies[name];
  }, exports, async (url, request) => {
    sent.push({ url, ...JSON.parse(request.body) });
    return { ok: true, json: async () => ({ ok: true, settings: JSON.parse(request.body).args }) };
  });
  const view = exports.AntigravityModelSelector({ chatId: 'chat', cwdPath: 'repo', models, settings: { model: 'native', effort: '' }, defaultEffort: 'low',
    disabled: false, running: false, request: { sequence: 0 }, onSaved: value => saved.push(value), onSavingChange() {} });
  assert.deepEqual(view.props.options[0].children.map(option => option.value), ['low', 'high']);
  assert.equal(view.props.options[1].children, undefined);
  assert.deepEqual(view.props.value, ['native', 'low'], 'legacy empty settings show the actual native current effort');
  await view.props.onChange(['native', 'high']);
  await view.props.onChange(['model-only']);
  assert.deepEqual(saved, [{ model: 'native', effort: 'high' }, { model: 'model-only', effort: '' }]);
  assert.equal(sent[0].cwdPath, 'repo');
  assert.equal(sent[0].url, '/weacon/api/tasks/chat/chat/command');
});
