import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { groupInitializationLoader } from './group-initialization-test-loader.mjs';

const root = path.resolve(import.meta.dirname, '..');
const read = (relative) => fs.readFileSync(path.join(root, relative), 'utf8');

test('requirements are team scoped without requirement sets or template bindings', () => {
  const service = read('module/teams/service.ts');
  const types = read('module/teams/types.ts');
  assert.doesNotMatch(service, /weacon_requirement_sets|requirement_set_id|template_id/);
  assert.doesNotMatch(types, /RequirementSet|requirement_set_id|template_id/);
  assert.match(service, /INSERT INTO weacon_requirements \(team_id, owner_sso_id, name, description, association_values\)/);
});

test('repository templates flatten repos independently during task creation', () => {
  const tasksView = read('app/tasks-view.tsx');
  const service = read('module/repository-templates/service.ts');
  assert.match(tasksView, /name="repositoryTemplateId"/);
  assert.match(tasksView, /repository-templates\/\$\{templateId\}\/resolve-repos/);
  assert.match(service, /FROM weacon_requirement_templates WHERE id = \? AND team_id = \?/);
  assert.doesNotMatch(service, /\bweacon_requirements\b/);
});

test('deleting a repository template respects team access and existing Bot bindings', async () => {
  const templates = new Map([[7, 1], [8, 2]]);
  let boundTemplate = 7, boundAgentTemplate = null;
  let access = { role: 'member', archived_at: null };
  const load = groupInitializationLoader({
    'module/rds/schema': { ensureWeaconSchema: async () => {}, agentTaskDispatchSchemaAvailable: async () => true },
    'module/rds': {
      queryOneWeaconRow: async () => access,
      withWeaconTransaction: async (callback) => {
        let lockedTemplate = null;
        return callback({
          queryOne: async (sql, [id, teamId]) => {
            if (sql.includes('weacon_requirement_templates')) {
              assert.match(sql, /WHERE id = \? AND team_id = \? FOR UPDATE/);
              if (templates.get(id) !== teamId) return null;
              lockedTemplate = id;
              return { id };
            }
            if (sql.includes('FROM weacon_agent_configs')) {
              assert.equal(id, lockedTemplate);
              return boundAgentTemplate === id ? { id: 2 } : null;
            }
            assert.match(sql, /FROM weacon_user_bots WHERE repository_template_id = \?/);
            assert.equal(id, lockedTemplate);
            return boundTemplate === id ? { id: 1 } : null;
          },
          execute: async (sql, [id, teamId]) => {
            assert.match(sql, /DELETE FROM weacon_requirement_templates WHERE id = \? AND team_id = \?/);
            assert.equal(id, lockedTemplate);
            assert.equal(teamId, templates.get(id));
            templates.delete(id);
          },
        });
      },
    },
  });
  const { deleteRepositoryTemplate } = load('module/repository-templates/service.ts');
  const remove = (id) => deleteRepositoryTemplate(1, id, 'actor');
  await assert.rejects(remove(8), { status: 404, code: 'REPOSITORY_TEMPLATE_NOT_FOUND' });
  await assert.rejects(remove(7), { status: 409, code: 'REPOSITORY_TEMPLATE_IN_USE' });

  boundTemplate = null;
  access = { ...access, role: 'observer' };
  await assert.rejects(remove(7), { status: 403, code: 'REPOSITORY_TEMPLATE_READ_ONLY' });
  access = { ...access, role: null };
  await assert.rejects(remove(7), { status: 403, code: 'NOT_TEAM_MEMBER' });
  access = { ...access, role: 'admin', archived_at: '2026-12-04' };
  await assert.rejects(remove(7), { status: 409, code: 'TEAM_ARCHIVED' });
  assert.deepEqual([...templates], [[7, 1], [8, 2]]);

  access = { role: 'member', archived_at: null };
  boundAgentTemplate = 7;
  await assert.rejects(remove(7), { status: 409, code: 'REPOSITORY_TEMPLATE_IN_USE' });
  assert.equal(templates.get(7), 1);
  boundAgentTemplate = null;
  await remove(7);
  assert.deepEqual([...templates], [[8, 2]]);
  await assert.rejects(remove(7), { status: 404, code: 'REPOSITORY_TEMPLATE_NOT_FOUND' });
});

test('saving unchanged repository template repos relies on the follow-up read for existence', () => {
  const service = read('module/repository-templates/service.ts');
  const updateStart = service.indexOf('export async function updateRepositoryTemplateRepos(');
  const updateEnd = service.indexOf('\nfunction repositoryName(', updateStart);
  const update = service.slice(updateStart, updateEnd);

  assert.match(update, /await executeWeacon\([\s\S]*UPDATE weacon_requirement_templates/);
  assert.doesNotMatch(update, /affectedRows/);
  assert.match(update, /if \(!row\) throw new TeamError\('仓库模板不存在', 404, 'REPOSITORY_TEMPLATE_NOT_FOUND'\)/);
});

test('Add repo can flatten a repository template without batch URL input', () => {
  const modal = read('app/components/AddRepoModal.tsx');
  const detail = read('app/components/DevboxDetail.tsx');
  assert.match(modal, /name="repositoryTemplateId"/);
  assert.match(modal, /template\.repo_config\.map/);
  assert.doesNotMatch(modal, /batchInput|Input\.TextArea|parseGitUrlList/);
  assert.match(detail, /teamApi\.listRepositoryTemplates\(teamId\)/);
});

test('navigation distinguishes script management from script configuration', () => {
  const nav = read('app/nav.tsx');
  assert.match(nav, /key: 'scripts',[^\n]+label: '脚本管理'/);
  assert.match(nav, /key: 'repositories',[^\n]+label: '脚本配置'/);
  assert.doesNotMatch(nav, /key: 'teams',[^\n]+label: '人员管理'/);
  assert.ok(nav.indexOf("key: 'team-config'") > nav.indexOf("key: 'repository-templates'"));
});

test('chat autocomplete remains team scoped while linked mentions have no team gate', () => {
  const registry = read('module/tasks/registry.ts');
  const sendRoute = read('app/api/tasks/chat/send/route.ts');
  assert.match(registry, /target_requirement\.team_id = source_requirement\.team_id/);
  assert.doesNotMatch(sendRoute, /assertChatMentionTeamAccess|sourceRequirement\.team_id|targetRequirement\.team_id/);
  assert.match(sendRoute, /prepareLinkedChatMentions/);
});

test('task creation rejects a requirement from a different selected team', () => {
  const route = read('app/api/tasks/route.ts');
  assert.match(route, /requirement\.team_id !== teamId/);
  assert.match(route, /需求与当前团队不匹配/);
});

test('expand migration preserves ids and remains retryable while old releases are live', () => {
  const migration = read('module/rds/migrations/012_subagent_runs_and_user_settings.sql');
  const repositoryExpand = migration.slice(migration.indexOf('-- Expand-only repository-template storage'));
  assert.match(repositoryExpand, /CREATE TABLE IF NOT EXISTS `weacon_repository_templates` LIKE `weacon_requirement_templates`/);
  assert.match(repositoryExpand, /INSERT INTO `weacon_repository_templates`/);
  assert.match(repositoryExpand, /ON DUPLICATE KEY UPDATE/);
  assert.doesNotMatch(repositoryExpand, /\bDROP\b|\bRENAME\b|ALTER TABLE/);
  const service = read('module/repository-templates/service.ts');
  assert.doesNotMatch(service, /FROM weacon_repository_templates|UPDATE weacon_repository_templates|INSERT INTO weacon_repository_templates/);
});

test('team switches clear stale requirements and templates before independent reloads', () => {
  const tasksView = read('app/tasks-view.tsx');
  const effect = tasksView.slice(tasksView.indexOf('useEffect(() => {\n    setRequirements([]);'));
  assert.match(effect, /setRequirements\(\[\]\);[\s\S]*setRepositoryTemplates\(\[\]\);[\s\S]*if \(!teamId\)/);
  assert.doesNotMatch(effect.slice(0, effect.indexOf('return () => { cancelled = true; };')), /Promise\.all/);
});

test('tasks linked to another team offer a guarded team switch instead of loading an empty requirement tree', () => {
  const tasksView = read('app/tasks-view.tsx');
  const taskRegistry = read('module/tasks/registry.ts');
  const crossTeamPromptStart = tasksView.indexOf('{requirementIsInAnotherTeam ? (');
  const crossTeamPrompt = tasksView.slice(
    crossTeamPromptStart,
    tasksView.indexOf('{!requirementIsInAnotherTeam', crossTeamPromptStart),
  );
  assert.match(taskRegistry, /requirement\.team_id AS requirement_team_id/);
  assert.match(taskRegistry, /requirement_team\.name AS requirement_team_name/);
  assert.match(tasksView, /task\.requirement_team_id === teamId/);
  assert.match(tasksView, /team\.id === task\.requirement_team_id && !team\.archived_at/);
  assert.match(crossTeamPrompt, /该任务需要切换到空间/);
  assert.match(crossTeamPrompt, /type="link"/);
  assert.match(crossTeamPrompt, /teamSpace\.selectScope/);
  assert.match(crossTeamPrompt, /`「\$\{task\.requirement_team_name \?\? requirementTeam\.name\}」`/);
  assert.doesNotMatch(crossTeamPrompt, /点击切换/);
  assert.match(tasksView, /当前不可访问/);
});
