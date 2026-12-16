import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { groupInitializationLoader } from './group-initialization-test-loader.mjs';

const load = groupInitializationLoader();
const { parseGroupTemplateSelection, parseGroupDevboxSelection, parseGroupProviderSelection, unfinishedAutomationKeys, groupRetryKind } = load('module/user-bot-gateway/group-initialization-policy.ts');
const { buildUserBotWorktreeCard } = load('module/user-bot-gateway/cards.ts');
const flatten = value => Array.isArray(value) ? value.flatMap(flatten)
  : value && typeof value === 'object' ? [value, ...Object.values(value).flatMap(flatten)] : [];

test('template form submits exact IDs from normalized and raw callbacks without accepting forged shapes', () => {
  for (const raw of [
    { form_value: { repository_template: '17' } },
    { action: { formValue: { repository_template: '17' } } },
    { event: { action: { form_value: { repository_template: { value: '17' } } } } },
  ]) assert.equal(parseGroupTemplateSelection(raw), 17);
  for (const value of [null, {}, { form_value: {} }, { form_value: { repository_template: ['17'] } },
    ...['', '0', '-1', '1.1', '1e3', '9007199254740992'].map((value) => ({ form_value: { repository_template: value } }))]) {
    assert.equal(parseGroupTemplateSelection(value), null);
  }
});

test('selection stays on the initialization card and does not implicitly submit the first template', () => {
  const card = buildUserBotWorktreeCard({ state: 'processing', content: '请选择', platformUrl: '',
    selection: { options: [{ id: 17, label: '前端 - 「A」' }, { id: 18, label: '前端 - 「B」' }] } });
  assert.equal(card.header.title.content, '选择仓库模板');
  const controls = flatten(card);
  const select = controls.find((item) => item.tag === 'select_static');
  assert.equal(select.name, 'repository_template');
  assert.equal(select.initial_option, undefined);
  assert.deepEqual(select.options.map((item) => [item.value, item.text.content]), [['17', '前端 - 「A」'], ['18', '前端 - 「B」']]);
  const submit = controls.find((item) => item.form_action_type === 'submit');
  assert.equal(submit.value, undefined);
  assert.deepEqual(submit.behaviors, [{ type: 'callback', value: { action: 'confirm_group_template' } }]);
  assert.ok(controls.some((item) => item.behaviors?.[0]?.value?.action === 'refresh_group_templates'));
});

test('empty template lists offer refresh without an unusable confirmation button', () => {
  const card = buildUserBotWorktreeCard({ state: 'processing', content: '请选择', platformUrl: '', selection: { options: [] } });
  const controls = flatten(card);
  assert.equal(controls.some((item) => item.form_action_type === 'submit'), false);
  assert.ok(controls.some((item) => item.behaviors?.[0]?.value?.action === 'refresh_group_templates'));
});

test('failed cards expose retry, pre-Task failures allow reselection, and running or ready cards close retry', () => {
  for (const state of ['processing', 'conclusion', 'error']) {
    const card = buildUserBotWorktreeCard({ state, content: '阶段', platformUrl: '/tasks', retryable: true,
      reselectable: true, templateLabel: '前端 - 「A」' });
    const buttons = flatten(card).filter((item) => item.tag === 'button');
    assert.equal(buttons.some((item) => item.behaviors?.[0]?.value?.action === 'retry_group_worktree'), state === 'error');
    assert.equal(buttons.some((item) => item.behaviors?.[0]?.value?.action === 'reselect_group_template'), state === 'error');
    assert.match(JSON.stringify(card), /前端/);
  }
});

test('automation retry preserves snapshot order, skips completed steps, and rejects active or invalid runs', () => {
  const steps = [
    { executionKey: 'repo:a', status: 'succeeded' }, { executionKey: 'repo:b', status: 'failed' },
    { executionKey: 'repo:c', status: 'pending' }, { executionKey: 'repo:d', status: 'cancelled' },
  ];
  assert.deepEqual(unfinishedAutomationKeys(steps), ['repo:b', 'repo:c', 'repo:d']);
  assert.throws(() => unfinishedAutomationKeys([{ executionKey: 'repo:a', status: 'running' }]));
  assert.throws(() => unfinishedAutomationKeys([{ executionKey: 'repo:a', status: 'succeeded' }]));
  assert.throws(() => unfinishedAutomationKeys([{ status: 'failed' }]));
});

test('error recovery distinguishes missing worktrees from failed scripts and rejects archived or active tasks', () => {
  const task = { archived_at: null, worktree_status: 'failed', setup_status: 'skipped' };
  assert.equal(groupRetryKind(task), 'create');
  assert.equal(groupRetryKind({ ...task, worktree_status: 'ready', setup_status: 'failed' }), 'setup');
  assert.equal(groupRetryKind({ ...task, worktree_status: 'ready', setup_status: 'blocking_succeeded' }), 'setup');
  assert.throws(() => groupRetryKind({ ...task, worktree_status: 'creating' }));
  assert.throws(() => groupRetryKind({ ...task, archived_at: '2026-10-22' }));
});

test('the new feature uses its exact additive migration gate', () => {
  const sql = readFileSync(new URL('../module/rds/migrations/059_user_bot_group_initializations.sql', import.meta.url));
  const schema = readFileSync(new URL('../module/rds/schema.ts', import.meta.url), 'utf8');
  assert.ok(schema.includes(createHash('sha256').update(sql).digest('hex')));
  assert.match(sql.toString(), /UNIQUE KEY `uk_group_initialization` \(`bot_id`, `feishu_chat_id`\)/);
  assert.doesNotMatch(sql.toString(), /(?:^|\n)\s*(?:ALTER|DROP|UPDATE|DELETE|TRUNCATE)\b/);
});

test('unrelated legacy actions tolerate an absent migration and the feature gate retries after migration', async () => {
  const rows = [];
  const loader = groupInitializationLoader({ 'module/rds/index': { queryOneWeaconRow: async (_sql, params) => rows.find((row) => row.version === params[0]) || null } });
  const gate = loader('module/rds/schema.ts');
  assert.equal(await gate.groupInitializationSchemaAvailable(), false);
  await assert.rejects(gate.ensureGroupInitializationSchema(), /059/);
  rows.push({ version: '059', checksum: createHash('sha256').update(readFileSync(new URL('../module/rds/migrations/059_user_bot_group_initializations.sql', import.meta.url))).digest('hex') });
  assert.equal(await gate.groupInitializationSchemaAvailable(), true);
  await gate.ensureGroupInitializationSchema();
});

test('environment callbacks parse both SDK shapes and reject malformed identifiers and providers', () => {
  for (const form of [
    { form_value: { devbox: 'agent-b', ai_agent: 'codex' } },
    { event: { action: { form_value: { devbox: { value: 'agent-b' }, ai_agent: { value: 'codex' } } } } },
  ]) {
    assert.equal(parseGroupDevboxSelection(form), 'agent-b');
    assert.equal(parseGroupProviderSelection(form), 'codex');
  }
  for (const value of [[], {}, ['agent-b'], '../secret', 'a'.repeat(65), 1]) {
    assert.equal(parseGroupDevboxSelection({ form_value: { devbox: value } }), null);
  }
  for (const value of [[], {}, ['codex'], 'unknown', 'Codex', 1]) {
    assert.equal(parseGroupProviderSelection({ form_value: { ai_agent: value } }), null);
  }
});

test('missing environment and template share a form, with no implicit choices', () => {
  const card = buildUserBotWorktreeCard({ state: 'processing', content: '请选择', platformUrl: '',
    selection: { options: [{ id: 17, label: '仓库' }], devboxes: [{ id: 'agent-b', label: '机器' }],
      providers: [{ id: 'codex', label: 'Codex' }] } });
  assert.equal(card.header.title.content, '选择运行环境');
  const controls = flatten(card);
  assert.deepEqual(controls.filter((item) => item.tag === 'select_static').map((item) => item.name),
    ['devbox', 'ai_agent', 'repository_template']);
  assert.equal(controls.filter((item) => item.tag === 'select_static').every((item) => item.required && !item.initial_option), true);
  assert.equal(controls.filter((item) => item.form_action_type === 'submit').length, 1);
});

test('configured templates are reused and an empty DevBox list prevents submission', () => {
  for (const devboxes of [[{ id: 'agent-b', label: '机器' }], []]) {
    const card = buildUserBotWorktreeCard({ state: 'processing', content: '请选择', platformUrl: '',
      selection: { options: [], templateRequired: false, devboxes } });
    const controls = flatten(card);
    assert.equal(controls.some((item) => item.name === 'repository_template'), false);
    assert.equal(controls.some((item) => item.form_action_type === 'submit'), devboxes.length > 0);
  }
});

test('environment selection is guarded by its exact additive migration', async () => {
  const checksum = createHash('sha256').update(readFileSync(new URL('../module/rds/migrations/065_bot_context_group_environment.sql', import.meta.url))).digest('hex');
  const rows = [];
  const loader = groupInitializationLoader({ 'module/rds/index': { queryOneWeaconRow: async () => rows[0] ?? null } });
  const gate = loader('module/rds/schema.ts');
  assert.equal(await gate.groupEnvironmentSchemaAvailable(), false);
  await assert.rejects(gate.ensureGroupEnvironmentSchema(), /065/);
  rows.push({ version: '065', checksum: 'wrong' });
  await assert.rejects(gate.groupEnvironmentSchemaAvailable(), /checksum/);
  rows[0].checksum = checksum;
  assert.equal(await gate.groupEnvironmentSchemaAvailable(), true);
});
