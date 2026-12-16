import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import test from 'node:test';
import ts from 'typescript';
import { groupInitializationLoader } from './group-initialization-test-loader.mjs';

const require = createRequire(import.meta.url);
const source = fs.readFileSync(new URL('../app/components/agent-configs/AgentSnapshotImport.tsx', import.meta.url), 'utf8');
const { outputText } = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX } });
function render({ teams = [{ id: 12, name: 'Team', my_role: 'admin' }], readonly = false } = {}) {
  const messages = [], imported = [], fieldWrites = [];
  const form = { validateFields: async () => ({ teamId: 12, name: 'Team reviewer' }), resetFields: () => {}, setFieldsValue: (values) => fieldWrites.push(values) };
  const Form = Object.assign(() => null, { useForm: () => [form], Item: 'field' });
  const module = { exports: {} };
  const mocks = {
    '@ant-design/icons': { ImportOutlined: 'icon' },
    react: { useState: (initial) => [initial, () => {}], useRef: (initial) => ({ current: initial }), useEffect: () => {} },
    antd: { Button: 'button', Form, Input: 'input', Modal: 'modal', Select: 'select', Typography: { Text: 'text' }, App: { useApp: () => ({ message: { success: (value) => messages.push(value), error: (value) => messages.push(value) } }) } },
    '../../(shell)/TeamSpaceContext': { useTeamSpace: () => ({ teams }) },
    '../../lib/basePath': { withBase: (path) => `/weacon${path}` },
    '../../lib/agentConfigEditor': { isFormValidationError: () => false },
    '../../../module/agent-configs/types': groupInitializationLoader()('module/agent-configs/types.ts'),
  };
  new Function('require', 'module', 'exports', outputText)((id) => mocks[id] ?? require(id), module, module.exports);
  const tree = module.exports.AgentSnapshotImport({ source: { id: 42, name: 'Personal reviewer', version: 'v:42', readonly }, onImported: (agent) => imported.push(agent) });
  const [button, modal] = tree.props.children;
  return { button, modal, imported, messages, fieldWrites };
}

test('personal import sends a versioned snapshot to a selected team, including read-only sources', async (t) => {
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    requests.push({ url, body: JSON.parse(init.body) });
    return Response.json({ ok: true, agent: { id: 108, scope: 'team', teamId: 12 } });
  });
  const ui = render({ readonly: true, teams: [{ id: 12, name: 'Team', my_role: 'member' }] });
  assert.equal(ui.button.props.disabled, false);
  ui.button.props.onClick();
  await ui.modal.props.onOk();
  assert.equal(requests[0].url, '/weacon/api/teams/12/agent-configs/import-from-personal');
  assert.deepEqual(requests[0].body, { sourceId: 42, sourceVersion: 'v:42', name: 'Team reviewer', requestId: requests[0].body.requestId });
  assert.match(requests[0].body.requestId, /^[a-f0-9-]{36}$/);
  assert.equal(ui.imported[0].id, 108);
});

test('snapshot import retries reuse the same request ID after a lost response', async (t) => {
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    requests.push(JSON.parse(init.body));
    if (requests.length === 1) throw new Error('network interrupted');
    return Response.json({ ok: true, agent: { id: 108 } });
  });
  const ui = render();
  ui.button.props.onClick();
  await ui.modal.props.onOk();
  assert.equal(ui.imported.length, 0);
  await ui.modal.props.onOk();
  assert.equal(requests[0].requestId, requests[1].requestId);
  assert.equal(ui.imported.length, 1);
});

test('personal import is disabled without an active writable destination team', () => {
  for (const teams of [[], [{ id: 12, my_role: 'observer' }], [{ id: 12, my_role: 'member', archived_at: '2026-11-01' }]]) {
    assert.equal(render({ teams }).button.props.disabled, true);
  }
});
