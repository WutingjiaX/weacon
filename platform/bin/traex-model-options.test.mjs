import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import ts from 'typescript';

const source = fs.readFileSync(new URL('../app/tasks-traex-model-options.ts', import.meta.url), 'utf8');
const js = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } }).outputText;
const { traexModelOptions, traexDisplaySelection } = await import('data:text/javascript;base64,' + Buffer.from(js).toString('base64'));

test('traex selector and header resolve inherited defaults and explicit selections consistently', () => {
  const models = [
    { id: 'alias', model: 'user-model', displayName: 'User model', defaultReasoningEffort: 'medium' },
    { model: 'other', defaultReasoningEffort: 'low' },
  ];
  assert.deepEqual(traexDisplaySelection(models, {}, { model: 'alias', effort: 'high' }), {
    model: 'user-model', effort: 'high', label: 'User model · high',
  });
  assert.equal(traexDisplaySelection(models, {}, { model: 'user-model' }).effort, 'medium');
  assert.equal(traexDisplaySelection(models, { model: 'other', effort: '' }, { model: 'user-model', effort: 'high' }).effort, 'low');
  assert.equal(traexDisplaySelection(models, { model: 'other', effort: 'max' }, { model: 'user-model', effort: 'high' }).label, 'other · max');
});
const policySource = fs.readFileSync(new URL('../module/tasks/traex-model-settings.ts', import.meta.url), 'utf8');
const policyJS = ts.transpileModule(policySource, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } }).outputText;
const { resolveTraeXModelSelection } = await import('data:text/javascript;base64,' + Buffer.from(policyJS).toString('base64'));

test('TraeX server validates model and effort together and normalizes model aliases', () => {
  const models = [
    {id:'alias-a',model:'a',modelProviderId:'provider-a',defaultReasoningEffort:'low',supportedReasoningEfforts:[{reasoningEffort:'low'}]},
    {model:'b',modelProviderId:'provider-b',supportedReasoningEfforts:[{reasoningEffort:'max'}]},
    {model:'plain',modelProviderId:'provider-b'},
  ];
  assert.deepEqual(resolveTraeXModelSelection(models,{model:'alias-a'}),{model:'a',modelProviderId:'provider-a',effort:'low'});
  assert.deepEqual(resolveTraeXModelSelection(models,{model:'plain',effort:''}),{model:'plain',modelProviderId:'provider-b',effort:''});
  assert.throws(()=>resolveTraeXModelSelection(models,{model:'a',effort:'max'}),/unsupported.*reasoning effort/);
  assert.throws(()=>resolveTraeXModelSelection(models,{model:'plain',effort:'high'}),/unsupported.*reasoning effort/);
  assert.throws(()=>resolveTraeXModelSelection(models,{model:'missing',effort:'low'}),/unsupported.*model/);
  assert.throws(()=>resolveTraeXModelSelection(models,{model:'a',effort:3}),/invalid.*reasoning effort/);
});

test('TraeX shows both suppliers for the same model and validates the requested pair', () => {
  const models = [
    { model: 'shared', modelProviderId: 'provider-a', displayName: 'Shared', defaultReasoningEffort: 'low', supportedReasoningEfforts: [{ reasoningEffort: 'low' }] },
    { model: 'shared', modelProviderId: 'provider-b', displayName: 'Shared', defaultReasoningEffort: 'high', supportedReasoningEfforts: [{ reasoningEffort: 'high' }] },
  ];
  const options = traexModelOptions(models);
  assert.deepEqual(options.map(option => option.label), ['Shared（provider-a）', 'Shared（provider-b）']);
  assert.notEqual(options[0].value, options[1].value);
  const selection = resolveTraeXModelSelection(models, { model: options[1].model, modelProviderId: options[1].modelProviderId });
  assert.deepEqual(selection, { model: 'shared', modelProviderId: 'provider-b', effort: 'high' });
  assert.equal(traexDisplaySelection(models, selection, {}).label, 'Shared（provider-b） · high');
  assert.equal(traexDisplaySelection(models, {}, { model: 'shared', modelProviderId: 'provider-a' }).effort, 'low');
  assert.throws(() => resolveTraeXModelSelection(models, { model: 'shared' }), /同名/);
  assert.throws(() => resolveTraeXModelSelection(models, { model: 'shared', modelProviderId: 'other' }), /unsupported TraeX model/);
  assert.throws(() => resolveTraeXModelSelection([{ model: 'shared' }], { model: 'shared' }), /更新.*weacon-agent/);
  assert.throws(() => resolveTraeXModelSelection([{ model: 'shared', modelProviderId: null }], { model: 'shared' }), /无法确认/);
});

test('TraeX keeps each model effort list separate and retains runtime order', () => {
  const options = traexModelOptions([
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

test('TraeX missing efforts use a clearable runtime default, never invented levels', () => {
  assert.deepEqual(traexModelOptions([{ model: 'plain' }])[0].children.map((entry) => entry.value), ['']);
  assert.deepEqual(traexModelOptions([]), []);
});

test('TraeX normalizes incomplete and duplicate entries', () => {
  const options = traexModelOptions([{}, { id: 'a', supportedReasoningEfforts: [
    {}, { reasoningEffort: '' }, { reasoningEffort: 'high' }, { reasoningEffort: 'high' },
  ] }, { model: 'a' }]);
  assert.equal(options.length, 1);
  assert.deepEqual(options[0].children.map((entry) => entry.value), ['high']);
});

test('TraeX selector has no dependency on the other provider implementation', () => {
  const selector = fs.readFileSync(new URL('../app/tasks-traex-model-effort-selector.tsx', import.meta.url), 'utf8');
  assert.doesNotMatch(selector, /from ['"][^'"]*tasks-codex-/);
  assert.doesNotMatch(source, /from ['"][^'"]*tasks-codex-/);
});
