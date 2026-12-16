import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import ts from 'typescript';

const source = fs.readFileSync(new URL('../app/tasks-codex-model-options.ts', import.meta.url), 'utf8');
const js = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } }).outputText;
const { codexModelOptions, codexDisplaySelection } = await import('data:text/javascript;base64,' + Buffer.from(js).toString('base64'));

test('codex selector and header resolve inherited defaults and explicit selections consistently', () => {
  const models = [
    { id: 'alias', model: 'user-model', displayName: 'User model', defaultReasoningEffort: 'medium' },
    { model: 'other', defaultReasoningEffort: 'low' },
  ];
  assert.deepEqual(codexDisplaySelection(models, {}, { model: 'alias', effort: 'high' }), {
    model: 'user-model', effort: 'high', label: 'User model · high',
  });
  assert.equal(codexDisplaySelection(models, {}, { model: 'user-model' }).effort, 'medium');
  assert.equal(codexDisplaySelection(models, { model: 'other', effort: '' }, { model: 'user-model', effort: 'high' }).effort, 'low');
  assert.equal(codexDisplaySelection(models, { model: 'other', effort: 'max' }, { model: 'user-model', effort: 'high' }).label, 'other · max');
});
const policySource = fs.readFileSync(new URL('../module/tasks/codex-model-settings.ts', import.meta.url), 'utf8');
const policyJS = ts.transpileModule(policySource, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } }).outputText;
const { resolveCodexModelSelection } = await import('data:text/javascript;base64,' + Buffer.from(policyJS).toString('base64'));

test('Codex server validates model and effort together and normalizes model aliases', () => {
  const models = [
    {id:'alias-a',model:'a',defaultReasoningEffort:'low',supportedReasoningEfforts:[{reasoningEffort:'low'}]},
    {model:'b',supportedReasoningEfforts:[{reasoningEffort:'max'}]},
    {model:'plain'},
  ];
  assert.deepEqual(resolveCodexModelSelection(models,{model:'alias-a'}),{model:'a',effort:'low'});
  assert.deepEqual(resolveCodexModelSelection(models,{model:'plain',effort:''}),{model:'plain',effort:''});
  assert.throws(()=>resolveCodexModelSelection(models,{model:'a',effort:'max'}),/unsupported.*reasoning effort/);
  assert.throws(()=>resolveCodexModelSelection(models,{model:'plain',effort:'high'}),/unsupported.*reasoning effort/);
  assert.throws(()=>resolveCodexModelSelection(models,{model:'missing',effort:'low'}),/unsupported.*model/);
  assert.throws(()=>resolveCodexModelSelection(models,{model:'a',effort:3}),/invalid.*reasoning effort/);
});

test('Codex keeps each model effort list separate and retains runtime order', () => {
  const options = codexModelOptions([
    { model: 'a', displayName: 'Model A', defaultReasoningEffort: 'medium',
      supportedReasoningEfforts: [{ reasoningEffort: 'medium', description: 'Balanced' }, { reasoningEffort: 'future-level' }] },
    { id: 'b', supportedReasoningEfforts: [{ reasoningEffort: 'low' }] },
  ]);
  assert.equal(options[0].label, 'Model A');
  assert.deepEqual(options[0].children.map((item) => item.value), ['medium', 'future-level']);
  assert.equal(options[0].children[0].title, 'Balanced');
  assert.match(options[0].children[0].label, /模型默认/);
  assert.deepEqual(options[1].children.map((item) => item.value), ['low']);
});

test('Codex missing efforts use a clearable runtime default, never invented levels', () => {
  assert.deepEqual(codexModelOptions([{ model: 'plain' }])[0].children.map((entry) => entry.value), ['']);
  assert.deepEqual(codexModelOptions([]), []);
});

test('Codex normalizes incomplete and duplicate entries', () => {
  const options = codexModelOptions([{}, { id: 'a', supportedReasoningEfforts: [
    {}, { reasoningEffort: '' }, { reasoningEffort: 'high' }, { reasoningEffort: 'high' },
  ] }, { model: 'a' }]);
  assert.equal(options.length, 1);
  assert.deepEqual(options[0].children.map((entry) => entry.value), ['high']);
});

test('Codex selector has no dependency on the other provider implementation', () => {
  const selector = fs.readFileSync(new URL('../app/tasks-codex-model-effort-selector.tsx', import.meta.url), 'utf8');
  assert.doesNotMatch(selector, /from ['"][^'"]*tasks-traex-/);
  assert.doesNotMatch(source, /from ['"][^'"]*tasks-traex-/);
});
