import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (file) => fs.readFileSync(path.join(root, file), 'utf8');
const importTypeScriptModule = async (file) => {
  const source = read(file);
  const output = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  return import(`data:text/javascript;base64,${Buffer.from(output).toString('base64')}`);
};

test('Meego credentials and user identity remain server-owned', () => {
  const client = read('module/meego/client.ts');
  const config = read('module/meego/config.ts');
  const route = read('app/api/teams/[teamId]/requirements/meego/route.ts');
  const view = read('app/requirements-view.tsx');
  assert.match(config, /process\.env\.MEEGO_PLUGIN_SECRET/);
  assert.match(route, /currentTeamIdentity\(\)/);
  assert.match(route, /resolveMeegoUser\(identity\)/);
  assert.doesNotMatch(view, /MEEGO_PLUGIN|X-User-Key|X-Plugin-Token/);
});

test('Meego import creates the requirement and unique source binding atomically', () => {
  const migration = read('module/rds/migrations/019_meego_requirement_links.sql');
  const service = read('module/teams/service.ts');
  assert.match(migration, /UNIQUE KEY `uk_requirement_meego_requirement` \(`requirement_id`\)/);
  assert.match(migration, /UNIQUE KEY `uk_requirement_meego_item` \(`team_id`,`project_key`,`work_item_type_key`,`work_item_id`\)/);
  assert.match(service, /withTransaction\(async \(connection\)/);
  assert.match(service, /INSERT INTO weacon_requirement_meego_links/);
});

test('Meego links are restricted to the expected HTTPS host and detail shape', () => {
  const linkParser = read('module/meego/link.ts');
  assert.match(linkParser, /url\.protocol !== 'https:'/);
  assert.match(linkParser, /!HOSTS\.has\(url\.hostname\)/);
  assert.match(linkParser, /parts\.length !== 4/);
  assert.match(linkParser, /test\(parts\[3\]\)/);
});

test('Meego issue and sub-task detail links are accepted across import entry points', async () => {
  const { findMeegoLinkInText, meegoWorkItemIdFromUrl, parseMeegoLinkValue } = await importTypeScriptModule('module/meego/link.ts');
  const tasks = read('app/tasks-view.tsx');
  const groupWorktrees = read('module/user-bot-gateway/group-worktrees.ts');
  assert.deepEqual(parseMeegoLinkValue('https://meego.larkoffice.com/flowco/issue/detail/7366624707'), {
    url: 'https://meego.larkoffice.com/flowco/issue/detail/7366624707',
    projectKey: 'flowco', workItemTypeKey: 'issue', workItemId: '7366624707',
  });
  assert.deepEqual(parseMeegoLinkValue('https://meego.feishu.cn/flowco/issue/detail/7366624707'), {
    url: 'https://meego.feishu.cn/flowco/issue/detail/7366624707',
    projectKey: 'flowco', workItemTypeKey: 'issue', workItemId: '7366624707',
  });
  assert.equal(meegoWorkItemIdFromUrl('https://meego.larkoffice.com/flowco/issue/detail/7371009019'), '7371009019');
  assert.equal(meegoWorkItemIdFromUrl('https://meego.feishu.cn/flowco/issue/detail/7366624707'), '7366624707');
  assert.equal(meegoWorkItemIdFromUrl('https://example.com/flowco/issue/detail/7366624707'), undefined);
  assert.equal(findMeegoLinkInText('关联单：https://meego.feishu.cn/flowco/sub_task/detail/7366982569')?.workItemId, '7366982569');
  assert.equal(findMeegoLinkInText('非法：https://meego.feishu.cn/flowco/issue/detail/123abc'), null);
  assert.equal(findMeegoLinkInText('非法：https://meego.feishu.cn/flowco/issue/detail/123/extra'), null);
  assert.equal(findMeegoLinkInText('合法：https://meego.feishu.cn/flowco/issue/detail/123?from=group')?.workItemId, '123');
  assert.deepEqual(parseMeegoLinkValue('https://meego.larkoffice.com/flowco/sub_task/detail/7366982569'), {
    url: 'https://meego.larkoffice.com/flowco/sub_task/detail/7366982569',
    projectKey: 'flowco', workItemTypeKey: 'sub_task', workItemId: '7366982569',
  });
  assert.equal(parseMeegoLinkValue('https://example.com/flowco/issue/detail/7366624707'), null);

  assert.match(tasks, /parseMeegoLinkValue\(url\)/);
  assert.match(groupWorktrees, /findMeegoLinkInText\(description\)/);
  assert.doesNotMatch(tasks, /meego\\\.(?:larkoffice|feishu)/);
  assert.doesNotMatch(groupWorktrees, /meego\\\.(?:larkoffice|feishu)/);
});

test('existing Meego bindings are matched by canonical project key and work-item type', () => {
  const service = read('module/teams/service.ts');
  assert.match(service, /meego_source\.project_key === link\.projectKey/);
  assert.match(service, /meego_source\.work_item_type_key === link\.workItemTypeKey/);
  assert.doesNotMatch(service, /meego_source\.project_simple_name === link\.projectKey/);
});

test('task creation resolves pasted Meego links and reuses or creates a requirement', () => {
  const tasks = read('app/tasks-view.tsx');
  const lookup = read('app/api/teams/[teamId]/requirements/meego/lookup/route.ts');
  const create = read('app/api/teams/[teamId]/requirements/meego/route.ts');
  assert.match(tasks, /lookupRequirementFromMeego/);
  assert.match(tasks, /form\.setFieldValue\('requirementId', result\.requirement\.id\)/);
  assert.match(tasks, /createRequirementFromMeego/);
  assert.match(tasks, /创建并关联/);
  assert.match(lookup, /findTeamRequirementByMeegoLink/);
  assert.match(create, /if \(existing\).*existing: true/s);
});

test('soft deletion releases the Meego binding without orphaning linked task history', () => {
  const service = read('module/teams/service.ts');
  assert.match(service, /UPDATE weacon_requirements SET deleted_at = CURRENT_TIMESTAMP\(3\)/);
  assert.match(service, /DELETE FROM weacon_requirement_meego_links WHERE requirement_id = \? AND team_id = \?/);
  assert.match(service, /withTransaction\(async \(connection\)/);
  assert.doesNotMatch(service, /DELETE FROM weacon_requirements WHERE/);
});
