import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import ts from 'typescript';
import { matchSkillText, rankSkills } from '../app/lib/skillSearch.mjs';

const names = (items) => items.map((item) => item.name);

test('name tiers always precede description tiers, with label as secondary text', () => {
  const skills = [
    { name: 'other', description: 'change' }, { name: 'c-h-a-n-g-e' },
    { name: 'review-local-changes' }, { name: 'changelog' }, { name: 'change' },
    { name: 'label-only', label: 'change' }, { name: 'unrelated' },
  ];
  assert.deepEqual(names(rankSkills(skills, 'CHANGE')), [
    'change', 'changelog', 'review-local-changes', 'c-h-a-n-g-e', 'other', 'label-only',
  ]);
  assert.equal(skills[0].name, 'other');
});

test('screenshot query ranks names above continuous and fuzzy descriptions', () => {
  const skills = [
    { name: 'weacon-production-deploy', description: 'publish changed alpha clients' },
    { name: 'changelog', description: 'Changelog' },
    { name: 'review-local-changes', description: 'Local Changes Review' },
    { name: 'lark-bot-notify', description: 'c h a n g e' },
  ];
  assert.deepEqual(names(rankSkills(skills, 'change')), [
    'changelog', 'review-local-changes', 'weacon-production-deploy', 'lark-bot-notify',
  ]);
});

test('secondary matches use the same tiers and do not match across fields', () => {
  const skills = ['c-h-a-n-g-e', 'a change', 'changes', 'change'].map((description, index) => ({ name: String(index), description }));
  assert.deepEqual(names(rankSkills(skills, 'change')), ['3', '2', '1', '0']);
  assert.equal(rankSkills([{ name: 'cha', description: 'nge' }], 'change').length, 0);
});

test('tightest fuzzy window wins, then earliest position, with stable ties', () => {
  const skills = [
    { name: 'c-----hg' }, { name: 'xxc-hg' }, { name: 'c-hg', id: 1 }, { name: 'c-hg', id: 2 },
  ];
  const sorted = rankSkills(skills, 'chg');
  assert.deepEqual(names(sorted), ['c-hg', 'c-hg', 'xxc-hg', 'c-----hg']);
  assert.deepEqual(sorted.slice(0, 2).map((item) => item.id), [1, 2]);
  assert.deepEqual(matchSkillText('c-----hc-hg', 'chg').indexes, [7, 9, 10]);
});

test('empty queries keep enabled source order; ranking precedes truncation', () => {
  const skills = [
    { name: 'change', enabled: false },
    ...Array.from({ length: 40 }, (_, index) => ({ name: `other-${index}`, description: 'change' })),
    { name: 'changelog' },
  ];
  assert.deepEqual(rankSkills(skills, '  '), skills.slice(1));
  assert.equal(rankSkills(skills, 'change', 30).length, 30);
  assert.equal(rankSkills(skills, 'change', 30)[0].name, 'changelog');
  assert.deepEqual(rankSkills(skills, 'no-match'), []);
});

test('highlight positions support Chinese, emoji and lowercase expansions', () => {
  assert.deepEqual(matchSkillText('😀更新日志', '更新').indexes, [1, 2]);
  assert.deepEqual(matchSkillText('İ-CHANGE', 'change').indexes, [2, 3, 4, 5, 6, 7]);
  assert.deepEqual(matchSkillText('更新版本日志', '更新日志').indexes, [0, 1, 4, 5]);
  assert.equal(matchSkillText('', 'change'), null);
});

for (const provider of ['codex', 'traex', 'pi']) {
  test(`${provider} mentions route ranks before limiting and preserves skill identity`, async () => {
    const skills = [
      { name: 'change', enabled: false },
      ...Array.from({ length: 35 }, (_, index) => ({ name: `other-${index}`, description: 'change' })),
      { name: 'changelog', label: 'Release notes', description: 'updates', path: '/skills/changelog', origin: { scope: 'project' } },
    ];
    const modules = {
      'next/server': { NextResponse: { json: (body) => body } },
      'next/headers': { cookies: () => ({ get: () => ({ value: 'session' }) }) },
      '@/app/lib/skillSearch.mjs': { rankSkills },
      '@/module/auth': { SESSION_COOKIE_NAME: 'session', parseSession: () => ({ ssoId: 'owner' }) },
      '@/module/agents/files': { queryAgentFiles: () => { throw new Error('unexpected file search'); } },
      '@/module/tasks/shared-chat-file-candidates': { querySharedChatFiles: () => { throw new Error('unexpected shared file search'); }, sharedWorktreePath: (value) => value },
      '@/module/agents/access': { DevboxAccessError: class extends Error {} },
      '@/module/tasks/app-server': { chatSettings: () => ({}), queryAppServerOptions: async () => ({ skills }) },
      '@/module/tasks/claude': { getInteractiveChatContext: async () => ({ chat: { provider }, task: { task_id: 'task', repos: [] } }) },
      '@/module/tasks/user-session-reference-sources': { listUserSessionReferenceCandidates: async () => [] },
    '@/module/teams/http': { teamActorIds: (actor) => [actor.ssoId] },
    '@/module/tasks/registry': {},
    };
    const source = fs.readFileSync(new URL('../app/api/tasks/chat/[chatId]/mentions/route.ts', import.meta.url), 'utf8');
    const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
    const exports = {};
    new Function('exports', 'require', compiled)(exports, (name) => {
      assert.ok(Object.hasOwn(modules, name), `unexpected dependency ${name}`);
      return modules[name];
    });
    const result = await exports.GET({ url: 'http://localhost/mentions?q=change&kinds=skill' }, { params: { chatId: 'chat' } });
    assert.equal(result.ok, true);
    assert.equal(result.items.length, 30);
    assert.equal(result.items[0].name, 'changelog');
    assert.equal(result.items[0].label, 'changelog');
    assert.equal(result.items[0].path, '/skills/changelog');
    assert.deepEqual(result.items[0].origin, { scope: 'project' });
    assert.equal(result.items[0].description, 'Release notes · updates');
    assert.ok(result.items.every((item) => item.enabled !== false));
  });
}

function composerOptions(panel, bindings) {
  const source = fs.readFileSync(new URL(`../app/${panel}`, import.meta.url), 'utf8');
  const ast = ts.createSourceFile(panel, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  let callback;
  function visit(node) {
    if (ts.isVariableDeclaration(node) && node.name.getText(ast) === 'composerOptions') {
      callback = node.initializer.arguments[0].getText(ast);
    }
    ts.forEachChild(node, visit);
  }
  visit(ast);
  assert.ok(callback, 'composer options callback exists');
  const compiled = ts.transpileModule(`const result = (${callback})();`, {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText;
  return new Function(...Object.keys(bindings), `${compiled}; return result;`)(...Object.values(bindings));
}

test('Claude composer ranks skills and plugin skills, omits regular commands', () => {
  const options = composerOptions('tasks-claude-chat-panel.tsx', {
    trigger: { type: 'mention', query: 'change' }, activeCategory: 'skill', mentionItems: [],
    commands: [
      { name: 'weacon-production-deploy', source: 'skill', description: 'changed clients' },
      { name: 'review-local-changes', source: 'plugin' },
      { name: 'changelog', source: 'skill', origin: { scope: 'project' } },
      { name: 'change', source: 'builtin' },
    ], rankSkills, compareComposerMentionGroups: () => 0,
  });
  assert.deepEqual(options.map((option) => option.mention.name), ['changelog', 'review-local-changes', 'weacon-production-deploy']);
  assert.equal(options[0].key, 'mention:skill:changelog');
  assert.deepEqual(options[0].mention.origin, { scope: 'project' });
});

test('app-server composer keeps ranked order for both @ and $ skill selection', () => {
  for (const mentionTrigger of ['@', '$']) {
    const options = composerOptions('tasks-app-server-chat-panel.tsx', {
      mentionQuery: 'change', mentionTrigger, activeCategory: mentionTrigger === '@' ? 'skill' : 'agent',
      mentionItems: [
        { kind: 'skill', id: 'skill:changelog', name: 'changelog' },
        { kind: 'skill', id: 'skill:review-local-changes', name: 'review-local-changes' },
        { kind: 'file', id: 'file:change', name: 'change' },
      ], compareComposerMentionGroups: () => 0,
    });
    assert.deepEqual(options.map((option) => option.mention.name), ['changelog', 'review-local-changes']);
    assert.equal(options[0].key, 'mention:skill:changelog');
  }
});
