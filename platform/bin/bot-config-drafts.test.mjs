import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import ts from 'typescript';

// A small hook runner tests drafts across refreshes without a browser or network.
function drafts() {
  const slots = [];
  let cursor = 0;
  let effects = [];
  let rerender = false;
  const react = {
    useRef: (value) => { const index = cursor++; return slots[index] ??= { current: value }; },
    useState: (initial) => {
      const index = cursor++;
      slots[index] ??= { value: initial };
      return [slots[index].value, (value) => {
        if (!Object.is(slots[index].value, value)) { slots[index].value = value; rerender = true; }
      }];
    },
    useEffect: (fn, deps) => {
      const index = cursor++;
      if (!slots[index] || deps.some((value, i) => !Object.is(value, slots[index][i]))) effects.push(fn);
      slots[index] = deps;
    },
  };
  const exports = {};
  const source = readFileSync(new URL('../app/lib/useBotConfigDrafts.ts', import.meta.url), 'utf8');
  const code = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  new Function('exports', 'require', code)(exports, (name) => { assert.equal(name, 'react'); return react; });
  const form = () => ({ values: {}, setFieldsValue(value) { this.values = { ...this.values, ...value }; }, resetFields() { this.values = {}; } });
  const target = form();
  const group = form();
  const agents = [];
  const providers = [];
  let props;
  let result;
  function render(bot = props) {
    props = bot;
    for (let i = 0; i < 20; i++) {
      cursor = 0; effects = []; rerender = false;
      result = exports.useBotConfigDrafts(props, agents, target, group, providers);
      effects.forEach((fn) => fn());
      if (!rerender) return result;
    }
    throw new Error('render loop');
  }
  return { render, target, group };
}
const bot = { id: 7, scope: 'team', configVersion: 1, conversationEnabled: true, taskId: 'original',
  systemPrompt: 'original', helpText: 'original', helpActions: [], devboxIds: ['box-a'] };

test('polling preserves unsaved private, group and help drafts and their original versions', () => {
  const f = drafts();
  let state = f.render(bot);
  f.target.values.taskId = 'draft-task';
  state.setTargetDirty(true);
  f.group.values.systemPrompt = 'draft-prompt';
  state.setGroupFormDirty(true);
  state.setHelpText('draft-help');
  state = f.render({ ...bot, configVersion: 2, taskId: 'remote-task', systemPrompt: 'remote-prompt', helpText: 'remote-help' });
  assert.equal(f.target.values.taskId, 'draft-task');
  assert.equal(f.group.values.systemPrompt, 'draft-prompt');
  assert.equal(state.helpText, 'draft-help');
  assert.equal(state.targetVersion.current, 1);
  assert.equal(state.groupConfigVersionRef.current, 1);
  assert.equal(state.helpVersion.current, 1);
});

test('saving one section does not advance the version of another unsaved section', () => {
  const f = drafts();
  let state = f.render(bot);
  f.group.values.systemPrompt = 'unsaved';
  state.setGroupFormDirty(true);
  state = f.render({ ...bot, configVersion: 2, helpText: 'saved-help' });
  assert.equal(state.helpVersion.current, 2);
  assert.equal(state.targetVersion.current, 2);
  assert.equal(state.groupConfigVersionRef.current, 1);
  assert.equal(f.group.values.systemPrompt, 'unsaved');
});

test('switching bots replaces drafts, while a successful save adopts the new version', () => {
  const f = drafts();
  let state = f.render(bot);
  state.setHelpText('draft');
  state.setTargetDirty(true);
  state.setGroupFormDirty(true);
  state = f.render({ ...bot, id: 9, configVersion: 10, helpText: 'other bot' });
  assert.equal(state.helpText, 'other bot');
  assert.equal(state.helpVersion.current, 10);
  assert.equal(state.groupConfigVersionRef.current, 10);
  assert.equal(state.targetVersion.current, 10);
  state.setHelpText('saved');
  f.render();
  state.setHelpDirty(false);
  state = f.render({ ...bot, id: 9, configVersion: 11, helpText: 'saved' });
  assert.equal(state.helpVersion.current, 11);
  assert.equal(state.helpText, 'saved');
});
