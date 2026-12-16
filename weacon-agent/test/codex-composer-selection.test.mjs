import assert from 'node:assert/strict';
import test from 'node:test';
import { readCodexComposerSelection } from '../dist/actions/codex-composer-selection.js';

test('Codex existing chat reads only its thread metadata without resume or config fallback', async () => {
  const calls = [];
  const selection = await readCodexComposerSelection(async (method, params) => {
    calls.push({method,params});
    return {thread:{model:'thread-model',reasoningEffort:'xhigh',privateValue:'never expose'}};
  }, 'thread-id', '/workspace', []);
  assert.deepEqual(selection,{currentModel:'thread-model',currentEffort:'xhigh'});
  assert.deepEqual(calls,[{method:'thread/read',params:{threadId:'thread-id',includeTurns:false}}]);
});

test('Codex new chat resolves cwd config and returns only model preference fields', async () => {
  const selection = await readCodexComposerSelection(async (method,params) => {
    assert.equal(method,'config/read');
    assert.deepEqual(params,{cwd:'/workspace',includeLayers:false});
    return {config:{model:'configured',model_reasoning_effort:'high',secret:'never expose'}};
  }, '', '/workspace', [{model:'other',isDefault:true,defaultReasoningEffort:'low'}]);
  assert.deepEqual(selection,{currentModel:'configured',currentEffort:'high'});
});

test('Codex new chat uses catalog defaults only when native config leaves them unset', async () => {
  assert.deepEqual(await readCodexComposerSelection(async()=>({config:{model:null,model_reasoning_effort:null}}), '', '.', [
    {model:'catalog-default',isDefault:true,defaultReasoningEffort:'medium'},
  ]),{currentModel:'catalog-default',currentEffort:'medium'});
});

test('older Codex runtime metadata failures gracefully return unknown selection', async () => {
  assert.deepEqual(await readCodexComposerSelection(async()=>{throw new Error('unknown method');},'old-thread','.',[]),{});
  assert.deepEqual(await readCodexComposerSelection(async()=>({thread:{model:null}}),'old-thread','.',[]),{
    currentModel:undefined,currentEffort:undefined,
  });
});

test('Codex old thread missing metadata falls back to effective user config', async () => {
  for (const missing of ['empty', 'unsupported']) {
    const calls = [];
    const result = await readCodexComposerSelection(async (method) => {
      calls.push(method);
      if (method === 'thread/read') {
        if (missing === 'unsupported') throw new Error('unsupported');
        return { thread: {} };
      }
      return { config: { model: 'user-model', model_reasoning_effort: 'high', secret: 'not-returned' } };
    }, 'old-thread', '.', []);
    assert.deepEqual(result, { currentModel: 'user-model', currentEffort: 'high' });
    assert.deepEqual(calls, ['thread/read', 'config/read']);
  }
});

test('Codex keeps a known thread model without borrowing another model user effort', async () => {
  const result = await readCodexComposerSelection(async (method) => method === 'thread/read'
    ? { thread: { model: 'thread-model' } }
    : { config: { model: 'other-model', model_reasoning_effort: 'xhigh' } }, 'thread', '.', [
      { model: 'thread-model', defaultReasoningEffort: 'medium' },
    ]);
  assert.deepEqual(result, { currentModel: 'thread-model', currentEffort: 'medium' });
});

test('Codex preserves known thread preferences when config lookup fails', async () => {
  const result = await readCodexComposerSelection(async (method) => {
    if (method === 'thread/read') return { thread: { model: 'thread-model' } };
    throw new Error('unavailable');
  }, 'thread', '.', [{ model: 'thread-model', defaultReasoningEffort: 'low' }]);
  assert.deepEqual(result, { currentModel: 'thread-model', currentEffort: 'low' });
});

test('Codex inherits user effort when the user leaves the matching catalog model implicit', async () => {
  const result = await readCodexComposerSelection(async (method) => method === 'thread/read'
    ? { thread: { model: 'catalog-model' } }
    : { config: { model: null, model_reasoning_effort: 'high' } }, 'thread', '.', [
      { model: 'catalog-model', isDefault: true, defaultReasoningEffort: 'medium' },
    ]);
  assert.deepEqual(result, { currentModel: 'catalog-model', currentEffort: 'high' });
});
