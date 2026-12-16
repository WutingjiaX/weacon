import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import ts from 'typescript';

const requirement = { id: 1, team_id: 1, name: '需求', description: '原上下文',
  feishu_chat_id: 'oc_original', association_values: { link: 'original' } };
function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
function find(node, predicate) {
  if (Array.isArray(node)) return node.map((child) => find(child, predicate)).find(Boolean);
  if (!node || typeof node !== 'object') return null;
  return predicate(node) ? node : find(node.props?.children, predicate);
}

// Execute the real component's hooks and handlers, with controlled form/API inputs.
function fixture() {
  const slots = [], effects = [], saved = [], calls = [], errors = [];
  let cursor = 0, tree, props, response, validation;
  const react = {
    useRef(initial) { const index = cursor++; return slots[index] ??= { current: initial }; },
    useState(initial) {
      const slot = react.useRef(initial);
      return [slot.current, (value) => { slot.current = value; }];
    },
    useEffect(effect, deps) {
      const index = cursor++;
      if (!slots[index] || deps.some((value, i) => !Object.is(value, slots[index][i]))) effects.push(effect);
      slots[index] = deps;
    },
  };
  const form = {
    values: {},
    setFieldsValue(values) { this.values = { ...this.values, ...structuredClone(values) }; },
    resetFields() { this.values = {}; },
    async validateFields() { return validation ? await validation : structuredClone(this.values); },
  };
  const api = { async updateRequirement(teamId, id, values) {
    calls.push({ teamId, id, values });
    return response ? await response : { ...props.requirement, name: values.name.trim(), description: values.description,
      feishu_chat_id: values.feishuChatId, association_values: values.associationValues };
  } };
  const jsx = (type, props) => ({ type, props });
  const modules = {
    react,
    'react/jsx-runtime': { jsx, jsxs: jsx },
    '@ant-design/icons': {},
    antd: { App: { useApp: () => ({ message: { error: (error) => errors.push(error), success() {} } }) },
      Form: Object.assign(() => null, { useForm: () => [form] }), Input: { TextArea: 'textarea' }, Typography: {} },
    '@/theme/tokens': { space: [] },
    '../lib/teamApi': { teamApi: api },
    './FeishuChatIdField': {},
  };
  const code = ts.transpileModule(readFileSync(new URL('../app/components/RequirementDetails.tsx', import.meta.url), 'utf8'),
    { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX } }).outputText;
  const exports = {};
  new Function('exports', 'require', code)(exports, (id) => { assert(id in modules, id); return modules[id]; });
  function render(next = {}) {
    props = { teamId: 1, requirement, fields: [], readOnly: false, onSaved: (value) => {
      saved.push(value); render({ requirement: value });
    }, ...props, ...next };
    cursor = 0;
    tree = exports.RequirementDetails(props);
    effects.splice(0).forEach((effect) => effect());
  }
  render();
  return {
    render, form, saved, calls, errors,
    edit(values) { form.setFieldsValue(values); find(tree, (node) => node.props?.onValuesChange).props.onValuesChange(values, form.values); },
    save: () => find(tree, (node) => node.props?.onClick && node.props.children === '保存').props.onClick(),
    respond(promise) { response = promise; },
    validate(promise) { validation = promise; },
  };
}
const settle = () => new Promise(setImmediate);

test('summary polling and full refresh preserve all unsaved fields, including cleared values', () => {
  const f = fixture();
  const draft = { name: '新需求名', description: '', feishuChatId: '', associationValues: { link: 'draft' } };
  f.edit(draft);
  for (let count = 1; count <= 3; count++) {
    f.render({ requirement: { ...requirement, chat_count: count, has_running_chat: true } });
    assert.deepEqual(f.form.values, draft);
  }
  f.render({ requirement: { ...requirement, name: '远端修改', description: '远端上下文' } });
  assert.deepEqual(f.form.values, draft);
});

test('pristine forms accept refreshed data and switching requirement or team clears old drafts', () => {
  const f = fixture();
  f.render({ requirement: { ...requirement, description: '新上下文' } });
  assert.equal(f.form.values.description, '新上下文');
  f.edit({ description: '未保存', associationValues: { stale: 'old' } });
  f.render({ requirement: { ...requirement, id: 2, association_values: {} } });
  assert.equal(f.form.values.description, requirement.description);
  assert.deepEqual(f.form.values.associationValues, {});
  f.edit({ description: '另一个草稿' });
  f.render({ teamId: 2, requirement: { ...requirement, id: 2, team_id: 2 } });
  assert.equal(f.form.values.description, requirement.description);
});

test('successful saves use the draft, adopt normalized results and resume pristine synchronization', async () => {
  const f = fixture();
  f.edit({ name: '  保存的名称  ', description: '保存的上下文' });
  f.save();
  await settle();
  assert.equal(f.calls[0].values.description, '保存的上下文');
  assert.equal(f.form.values.name, '保存的名称');
  assert.equal(f.saved.length, 1);
  f.render({ requirement: { ...f.saved[0], description: '后续刷新' } });
  assert.equal(f.form.values.description, '后续刷新');
});

test('failed saves and validation errors keep the draft protected', async () => {
  for (const phase of ['validation', 'request']) {
    const f = fixture(), pending = deferred();
    f.edit({ description: '请保留' });
    if (phase === 'validation') f.validate(pending.promise);
    else f.respond(pending.promise);
    f.save();
    await settle();
    pending.reject(new Error('保存失败'));
    await settle();
    f.render({ requirement: { ...requirement } });
    assert.equal(f.form.values.description, '请保留');
    assert.equal(f.saved.length, 0);
    assert.deepEqual(f.errors, ['保存失败']);
  }
});

test('edits during a pending save survive its response and later polls', async () => {
  const f = fixture(), pending = deferred();
  f.respond(pending.promise);
  f.edit({ description: '提交的内容' });
  f.save();
  await settle();
  f.edit({ description: '继续编辑的内容' });
  pending.resolve({ ...requirement, description: '提交的内容' });
  await settle();
  f.render({ requirement: { ...f.saved[0], chat_count: 10 } });
  assert.equal(f.form.values.description, '继续编辑的内容');
});

test('edits while asynchronous validation runs also remain protected', async () => {
  const f = fixture(), pending = deferred();
  f.edit({ description: '校验前的内容' });
  const validating = structuredClone(f.form.values);
  f.validate(pending.promise);
  f.save();
  f.edit({ description: '校验期间继续输入' });
  pending.resolve(validating);
  await settle();
  f.render({ requirement: { ...requirement } });
  assert.equal(f.form.values.description, '校验期间继续输入');
});

test('late save responses cannot overwrite a different requirement, even after switching back', async () => {
  const f = fixture(), pending = deferred();
  f.respond(pending.promise);
  f.edit({ description: '先前提交' });
  f.save();
  await settle();
  f.render({ requirement: { ...requirement, id: 2 } });
  f.render({ requirement: { ...requirement } });
  f.edit({ description: '当前草稿' });
  pending.resolve({ ...requirement, description: '先前提交' });
  await settle();
  assert.equal(f.form.values.description, '当前草稿');
  assert.equal(f.saved.length, 0);
});

test('repeated save clicks during validation submit once', async () => {
  const f = fixture(), pending = deferred();
  f.validate(pending.promise);
  f.save();
  f.save();
  pending.resolve(structuredClone(f.form.values));
  await settle();
  assert.equal(f.calls.length, 1);
});
