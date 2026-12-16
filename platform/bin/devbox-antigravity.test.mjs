import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import ts from 'typescript';

const read = file => readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
const compile = (source, jsx = false) => ts.transpileModule(source, { compilerOptions: {
  module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022,
  ...(jsx ? { jsx: ts.JsxEmit.React, jsxFactory: 'jsx' } : {}),
} }).outputText;
const providers = {};
new Function('exports', compile(read('module/tasks/providers.ts')))(providers);
const source = read('app/components/DevboxDetail.tsx');
const ast = ts.createSourceFile('detail.tsx', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const rowsFunction = ast.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === 'aiAgentRows');
assert.ok(rowsFunction);
const rows = new Function('CHAT_PROVIDERS', 'providerLabel', `${compile(rowsFunction.getText(ast))}; return aiAgentRows;`)(providers.CHAT_PROVIDERS, providers.providerLabel);
function callback(name, bindings) {
  let declaration;
  function visit(node) {
    if (ts.isVariableDeclaration(node) && node.name.getText(ast) === name) declaration = node;
    ts.forEachChild(node, visit);
  }
  visit(ast);
  assert.ok(declaration?.initializer && ts.isCallExpression(declaration.initializer), name);
  const code = compile(`const selected = ${declaration.initializer.arguments[0].getText(ast)};`, true);
  return new Function(...Object.keys(bindings), `${code}; return selected;`)(...Object.values(bindings));
}

test('DevBox catalog includes all registered providers and distinguishes an old Agent', () => {
  assert.deepEqual(rows().map(row => row.provider), providers.CHAT_PROVIDERS);
  assert.equal(rows().find(row => row.provider === 'antigravity').needsUpgrade, true);
  const agy = rows({ antigravity: { available: false } }).find(row => row.provider === 'antigravity');
  assert.equal(agy.available, false); assert.equal(agy.needsUpgrade, false);
});

test('DevBox probe preserves the Antigravity row after success, legacy response and failure', async () => {
  for (const response of [{ antigravity: { available: true } }, { codex: { available: true } }, null]) {
    let saved, loaded = false, failed = false;
    const load = callback('loadAiAgents', {
      aiAgentRows: rows, agentId: 'device', aiAgentRequestRef: { current: null },
      window: { setTimeout: () => 1, clearTimeout() {} }, withBase: path => '/weacon' + path,
      setLoadingAiAgents() {}, setAiAgentsLoaded: value => { loaded = value; },
      setAiAgentLoadError: value => { failed = value; }, setPluginSupported() {}, setPluginUninstallSupported() {},
      setAiAgents: value => { saved = value; },
      fetch: async (url, options) => {
        assert.equal(url, '/weacon/api/agents/device/action');
        assert.deepEqual(JSON.parse(options.body), { type: 'aiagent-capabilities' });
        if (!response) throw new Error('offline');
        return { ok: true, json: async () => ({ body: { ok: true, result: { providers: response } } }) };
      },
    });
    await load();
    assert.equal(saved.length, providers.CHAT_PROVIDERS.length);
    const agy = saved.find(row => row.provider === 'antigravity');
    assert.equal(agy.available, response?.antigravity?.available === true);
    assert.equal(loaded, response !== null); assert.equal(failed, response === null);
  }
});

function columns(overrides = {}) {
  const updates = [], selected = [], guide = [];
  const jsx = (type, props, ...children) => ({ type, props: { ...props, ...(children.length ? { children: children.length === 1 ? children[0] : children } : {}) } });
  const bindings = {
    jsx, ...Object.fromEntries(['Button', 'Space', 'Text', 'Tooltip', 'Switch', 'AgentProviderIcon', 'PlusOutlined', 'EditOutlined'].map(name => [name, name])),
    space: { 1: 4, 2: 8 }, s: { textTertiary: '#888' }, agent: { status: 'online' },
    manageable: true, aiAgentsLoaded: true, savingDefaultAiAgent: null, defaultAiAgentProvider: null,
    setSavingDefaultAiAgent() {}, patchDefaults: async body => { updates.push(body); },
    setDefaultAiAgentProvider: provider => { selected.push(provider); }, message: { error: error => { throw error; } },
    plugin: { renderStatus: () => null }, modal: { info: options => { guide.push(options); } },
    setInstallingAiAgent: () => assert.fail('unsupported native installer opened'),
    setEditingAiAgent: () => assert.fail('unsupported native editor opened'), ...overrides,
  };
  return { value: callback('aiAgentColumns', bindings)(), updates, selected, guide };
}

test('available Antigravity can be selected and an unavailable saved default can be cleared', async () => {
  const agy = rows({ antigravity: { available: true } }).find(row => row.provider === 'antigravity');
  const current = columns();
  const toggle = current.value.find(column => column.key === 'default').render(null, agy);
  assert.equal(toggle.props.disabled, false);
  await toggle.props.onChange(true);
  assert.deepEqual(current.updates, [{ defaultAiAgentProvider: 'antigravity' }]);
  assert.deepEqual(current.selected, ['antigravity']);
  const missing = rows().find(row => row.provider === 'antigravity');
  assert.equal(columns().value[0].render(null, missing).props.disabled, true);
  const saved = columns({ defaultAiAgentProvider: 'antigravity' });
  const clear = saved.value[0].render(null, missing);
  assert.equal(clear.props.disabled, false);
  await clear.props.onChange(false);
  assert.deepEqual(saved.updates, [{ defaultAiAgentProvider: null }]);
});

test('Antigravity shows an upgrade hint for old Agents and a guide instead of unsupported actions', () => {
  const current = columns();
  const agy = rows().find(row => row.provider === 'antigravity');
  const support = current.value.find(column => column.dataIndex === 'available').render(false, agy);
  assert.match(support.props.title, /升级 Agent/);
  const action = current.value.find(column => column.key === 'actions').render(null, agy);
  assert.equal(action.props.children, '使用指引'); action.props.onClick();
  assert.match(JSON.stringify(current.guide), /agy/);
  assert.match(JSON.stringify(current.guide), /暂未开放/);
  assert.equal(columns({ manageable: false }).value.at(-1).render(null, agy).props.disabled, true);
});

test('existing provider installation and configuration actions keep their previous behavior', () => {
  const installs = [], edits = [];
  const current = columns({ setInstallingAiAgent: row => installs.push(row), setEditingAiAgent: row => edits.push(row) });
  const render = current.value.find(column => column.key === 'actions').render;
  const missing = rows({ codex: { available: false } }).find(row => row.provider === 'codex');
  const pending = render(null, missing).props.children;
  assert.equal(pending[0].props.children, 'Add');
  assert.equal(pending[1].props.children.props.children.props.disabled, true);
  pending[0].props.onClick(); assert.deepEqual(installs, [missing]);
  const installed = { ...missing, available: true };
  const ready = render(null, installed).props.children;
  assert.equal(ready[0], null);
  const edit = ready[1].props.children.props.children;
  assert.equal(edit.props.disabled, false); edit.props.onClick(); assert.deepEqual(edits, [installed]);
});

test('DevBox default PATCH accepts Antigravity and retains authentication, ownership and enum checks', async () => {
  const updates = [];
  let identity = { ssoId: 'owner' }, owner = 'owner';
  const exports = {};
  const modules = {
    'next/server': { NextResponse: { json: (body, options) => ({ body, status: options?.status ?? 200 }) } },
    'next/headers': { cookies: () => ({ get: () => ({ value: 'session' }) }) },
    '@/module/auth': { SESSION_COOKIE_NAME: 'session', parseSession: () => identity },
    '@/module/agents/registry': { getAgent: async () => ({ owner_sso_id: owner }), updateDefaultAiAgentProvider: async (...args) => { updates.push(args); } },
    '@/module/auth/user-settings': {}, '@/module/agents/restart': {}, '@/module/tasks/providers': providers,
  };
  new Function('exports', 'require', compile(read('app/api/agents/[id]/route.ts')))(exports, name => {
    assert.ok(Object.hasOwn(modules, name), name); return modules[name];
  });
  const patch = provider => exports.PATCH({ json: async () => ({ defaultAiAgentProvider: provider }) }, { params: { id: 'device' } });
  assert.equal((await patch('antigravity')).status, 200);
  assert.deepEqual(updates, [['device', 'owner', 'antigravity']]);
  assert.equal((await patch('agy')).status, 400);
  owner = 'other'; assert.equal((await patch('antigravity')).status, 404);
  identity = null; assert.equal((await patch('antigravity')).status, 401);
  assert.equal(updates.length, 1);
});

test('default-created and preview Antigravity chats use the matching requirement panel', () => {
  const file = read('app/requirements-view.tsx');
  const tree = ts.createSourceFile('requirements.tsx', file, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const selections = [];
  function visit(node) {
    if (ts.isJsxAttribute(node) && node.name.getText(tree) === 'providerName') selections.push(node.initializer.expression.getText(tree));
    ts.forEachChild(node, visit);
  }
  visit(tree); assert.equal(selections.length, 1);
  for (const selection of selections) {
    const value = new Function('chat', `return ${selection};`);
    assert.equal(value({ provider: 'antigravity' }), 'Antigravity');
    assert.equal(value({ provider: 'codex' }), 'Codex');
  }
  assert.match(file, /<ConversationHistoryPreview[\s\S]*?provider=\{chat\.provider\}/);
  const preview = {};
  new Function('exports', 'require', 'jsx', compile(read('app/components/ConversationHistoryPreview.tsx'), true))(
    preview, name => ({ default: name }), (component, props) => ({ component, props }),
  );
  for (const [provider, label] of [['antigravity', 'Antigravity'], ['codex', 'Codex']]) {
    const rendered = preview.default({ provider, chatId: 'preview' });
    assert.equal(rendered.component, '../tasks-app-server-chat-panel');
    assert.equal(rendered.props.providerName, label);
    assert.equal(rendered.props.readOnly, true);
    assert.equal(rendered.props.historyPreview, true);
  }
});
