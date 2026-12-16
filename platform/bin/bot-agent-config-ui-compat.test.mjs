import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import ts from 'typescript';

function load(file, modules, globals = {}) {
  const exports = {};
  const code = ts.transpileModule(readFileSync(new URL(`../${file}`, import.meta.url), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
  }).outputText;
  new Function('exports', 'require', ...Object.keys(globals), code)(exports, (name) => {
    assert.ok(Object.hasOwn(modules, name), `Unexpected dependency: ${name}`);
    return modules[name];
  }, ...Object.values(globals));
  return exports;
}

async function loadBotList(scope, status, code, { teams = [], teamResponses = {} } = {}) {
  const states = [], errors = [], requests = [];
  const bot = { id: 7, scope: 'team', worktreeAgentConfigId: 42, worktreeTeamAgentConfigId: null };
  const modules = {
    react: { useState: (initial) => {
      const slot = states.length; states.push(initial);
      return [initial, (value) => { states[slot] = typeof value === 'function' ? value(states[slot]) : value; }];
    }, useRef: (current) => ({ current }), useCallback: (fn) => fn, useEffect: () => {} },
    antd: { App: { useApp: () => ({ message: { error: (text) => errors.push(text) } }) } },
    'next/navigation': { useRouter: () => ({}), useSearchParams: () => new URLSearchParams() },
    '../(shell)/TeamSpaceContext': { useTeamSpace: () => ({ selectedTeam: { id: 1 }, teams }) },
    './useTeamBotLink': { useTeamBotLink: () => ({ waitingForLink: false, linkError: '', linkedBotId: null }) },
    './basePath': { withBase: (path) => path },
  };
  const fetch = async (url) => {
    requests.push(url);
    if (!url.endsWith('/agent-configs?view=summary')) return Response.json({ ok: true, bots: [bot], agents: [], tasks: [] });
    const teamId = Number(url.match(/\/teams\/(\d+)\//)?.[1]);
    const response = teamResponses[teamId] ?? { status, code, agents: [{ id: 8, name: 'Available' }] };
    return Response.json({ ok: response.status === 200, code: response.code, error: '配置列表不可用', agents: response.agents }, { status: response.status });
  };
  const hook = load('app/lib/useBotList.ts', modules, { fetch }).useBotList(scope);
  await hook.load();
  return { bots: states[0], configs: states[4], teamConfigs: states[5], errors, requests };
}

test('team Bot list remains usable before migration 071 and retains the historical personal binding', async () => {
  const state = await loadBotList('team', 503, 'SCHEMA_REQUIRED');
  assert.equal(state.bots[0].worktreeAgentConfigId, 42);
  assert.deepEqual(state.configs, []);
  assert.deepEqual(state.errors, []);
});

test('configuration list failures other than the exact team schema response remain visible', async () => {
  for (const [scope, status, code] of [
    ['team', 401, 'SCHEMA_REQUIRED'], ['team', 403, 'SCHEMA_REQUIRED'], ['team', 500, 'INTERNAL_ERROR'],
    ['team', 503, 'INTERNAL_ERROR'], ['user', 503, 'SCHEMA_REQUIRED'],
  ]) {
    const state = await loadBotList(scope, status, code);
    assert.deepEqual(state.bots, []);
    assert.deepEqual(state.errors, ['配置列表不可用']);
  }
  assert.equal((await loadBotList('team', 200)).configs[0].name, 'Available');
});

test('personal Bot loads summary options for active member and admin teams independently', async () => {
  const state = await loadBotList('user', 200, undefined, {
    teams: [
      { id: 2, name: 'First team', my_role: 'member' },
      { id: 3, name: 'Second team', my_role: 'admin' },
      { id: 4, name: 'Observer team', my_role: 'observer' },
      { id: 5, name: 'Archived team', my_role: 'admin', archived_at: '2026-12-08' },
    ],
    teamResponses: { 3: { status: 500 } },
  });
  assert.equal(state.bots[0].id, 7);
  assert.deepEqual(state.errors, []);
  assert.deepEqual(state.teamConfigs.entries, [{ id: 8, name: 'Available', teamName: 'First team' }]);
  assert.equal(state.teamConfigs.failed, true);
  assert.deepEqual(state.requests.filter((url) => url.includes('/teams/')), [
    '/api/teams/2/agent-configs?view=summary', '/api/teams/3/agent-configs?view=summary',
  ]);
});

function renderAgentPicker(scope, readonly, values = {}, props = {}) {
  const jsx = (type, props) => ({ type, props });
  const Form = Object.assign(() => {}, { Item: 'form-item', useWatch: (name) => values[name] });
  const updates = [];
  let dirty = 0;
  const modules = {
    'react/jsx-runtime': { jsx, jsxs: jsx },
    antd: { Button: 'button', Card: 'card', Form, Input: { TextArea: 'textarea' }, Segmented: 'segmented', Select: 'select', Switch: 'switch', Typography: { Paragraph: 'paragraph', Title: 'title' } },
    './BotSystemPromptField': { BotSystemPromptField: 'system-prompt' },
    '@/theme/tokens': { space: { 4: 16 } },
    './UserBotTopicConfig': { UserBotTopicConfig: 'topic-config' },
    './UserBotCardActionEditor': { UserBotCardActionEditor: 'action-editor' },
  };
  const card = load('app/components/UserBotGroupConfigCard.tsx', modules).UserBotGroupConfigCard({
    form: { setFieldsValue: (fields) => { updates.push(fields); Object.assign(values, fields); } }, bot: { scope }, agents: [],
    userAgentConfigs: [{ id: 8, name: scope === 'team' ? 'Team Research' : 'Personal Research', readonly, sourceName: null }],
    teamAgentConfigs: [{ id: 8, name: 'Team Research', teamName: 'R&D' }],
    providerOptions: [], repositoryTemplates: [], teamSelected: true, saving: false, onDirty: () => { dirty++; },
    ...props,
  });
  const visit = (node) => {
    if (Array.isArray(node)) return node.flatMap(visit);
    if (!node || typeof node !== 'object') return [];
    return [node, ...visit(node.props?.children)];
  };
  const items = visit(card);
  return {
    formDisabled: card.props.children.props.disabled,
    save: card.props.extra.props,
    picker: items.find((node) => node.props?.id === 'bot-group-agent-config').props,
    systemPrompt: items.find((node) => node.type === 'system-prompt').props,
    updates,
    isDirty: () => dirty > 0,
  };
}

test('a member can save only a changed team Agent binding while other Bot controls stay disabled', () => {
  const props = { disabled: true, bindingOnly: true, bot: { scope: 'team', worktreeTeamAgentConfigId: 8 } };
  const member = renderAgentPicker('team', false, { teamAgentConfigId: 8 }, props);
  assert.equal(member.formDisabled, true);
  assert.equal(member.picker.disabled, false);
  assert.equal(member.save.disabled, true);
  assert.equal(renderAgentPicker('team', false, {}, props).save.disabled, false);
  assert.equal(renderAgentPicker('team', false, { teamAgentConfigId: 9 }, props).save.disabled, false);
  assert.equal(renderAgentPicker('team', false, {}, { ...props, saving: true }).picker.disabled, true);
  const observer = renderAgentPicker('team', true, {}, { disabled: true });
  assert.equal(observer.picker.disabled, true);
  assert.equal(observer.save.disabled, true);
});

test('readonly team permissions do not label a team Agent as a personal symlink', () => {
  assert.deepEqual(renderAgentPicker('team', true).picker.options, [{ value: 'team:8', label: 'Team Research' }]);
  assert.equal(renderAgentPicker('user', false).picker.options[0].options[0].label, 'Personal Research');
  assert.equal(renderAgentPicker('user', true).picker.options[0].options[0].label, 'Personal Research · 来自 其他用户 · 软链');
});

test('personal Bot selector distinguishes overlapping IDs and updates only the selected binding', () => {
  const values = { teamAgentConfigId: 8, systemPrompt: '自定义提示' };
  const { picker, systemPrompt, updates, isDirty } = renderAgentPicker('user', false, values);
  assert.equal(picker.value, 'team:8');
  assert.equal(systemPrompt.disabled, true);
  assert.deepEqual(picker.options, [
    { label: '个人 Agent', options: [{ value: 'personal:8', label: 'Personal Research' }] },
    { label: '团队 Agent', options: [{ value: 'team:8', label: 'Team Research · R&D' }] },
  ]);
  picker.onChange('team:8');
  picker.onChange('personal:8');
  picker.onChange(undefined);
  assert.deepEqual(updates, [
    { userAgentConfigId: undefined, teamAgentConfigId: 8 },
    { userAgentConfigId: 8, teamAgentConfigId: undefined },
    { userAgentConfigId: undefined, teamAgentConfigId: undefined },
  ]);
  assert.equal(values.systemPrompt, '自定义提示');
  assert.equal(isDirty(), true);
});

test('an unavailable saved team binding can still be displayed and cleared', () => {
  const { picker, systemPrompt } = renderAgentPicker('user', false, { teamAgentConfigId: 12 });
  assert.equal(picker.value, 'team:12');
  assert.equal(systemPrompt.disabled, true);
  assert.match(picker.options[1].options.find(({ value }) => value === 'team:12').label, /已不可用/);
});
