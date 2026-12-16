import { testSocket } from './test-socket.mjs';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import mysql from 'mysql2/promise';
import { groupInitializationLoader } from './group-initialization-test-loader.mjs';

const socketPath = testSocket;
const actor = { ssoId: 'owner', email: 'owner@example.test', username: 'Owner' };
const link = 'https://meego.feishu.cn/project/story/detail/817';

test('workspace operations validate identities, team scope, modes and repository paths before writes', () => {
  const { parseWorkspaceInput: parse } = groupInitializationLoader()('module/tasks/workspace-input.ts');
  const task = { operation: 'task-create', name: 'A', requestId: randomUUID() };
  assert.equal(parse('host', task).devboxId, 'host');
  for (const input of [
    { requirementId: 12 }, { meegoUrl: link }, { teamId: 1, requirementId: 12, meegoUrl: link },
    { requestId: 'oops' }, { ownerSsoId: 'other' }, { teamId: '2' }, { repos: {} },
    { repos: [{ name: 'app', branch: 'base', targetPath: '../escape' }] },
    { repos: [{ name: 'app', branch: 'base', gitPath: 'forged' }] },
    { repos: [{ name: 'app', branch: 'b' }, { name: 'app2', branch: 'b', targetPath: './app' }] },
    { operation: 'requirement-create', teamId: 1, meegoUrl: link },
    { operation: 'requirement-create', teamId: 1, associationValues: ['bad'] },
  ]) assert.throws(() => parse('host', { ...task, ...input }), { status: 400 });
});

test('managed manual writes require all public Webhook readers to support source filtering', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'manual-meego-release-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'state.json');
  const { requireManualMeegoWriter } = groupInitializationLoader()('module/meego/manual-release.ts');
  const active = { id: 'new', meegoLinkSource: 1 };
  const legacy = { id: 'old' };
  const env = { WEACON_PLATFORM_RUNTIME_STATE: file, WEACON_RELEASE_ID: active.id };
  const result = async state => {
    writeFileSync(file, JSON.stringify(state));
    return requireManualMeegoWriter({ queryOne: async sql => {
      assert.match(sql, /085.*LOCK IN SHARE MODE/);
      return { version: '085' };
    } }, env);
  };
  await result({ candidate: active });
  await result({ live: active, previous: legacy });
  for (const state of [{ live: legacy, candidate: active }, { live: active, candidate: legacy },
    { live: active, manualMeegoBlocked: true }, { live: legacy }]) {
    await assert.rejects(result(state), { code: 'MANUAL_MEEGO_UNAVAILABLE' });
  }
});

test('workspace CLI writes, receipts, Meego and authorization on isolated SQL', { skip: !socketPath }, async t => {
  assert.match(socketPath, /^\/tmp\/.+\.sock$/);
  const database = 'weacon_workspace_test_' + randomUUID().replaceAll('-', '');
  const admin = await mysql.createConnection({ user: 'root', socketPath, multipleStatements: true });
  await admin.query('CREATE DATABASE ' + database + ' CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci');
  const db = mysql.createPool({ user: 'root', socketPath, database });
  t.after(async () => {
    await db.end();
    await admin.query('DROP DATABASE ' + database);
    await admin.end();
  });
  await admin.query('USE ' + database);
  for (const file of ['001_weacon_schema', '019_meego_requirement_links', '084_workspace_create_requests', '084_workspace_create_requests',
    '085_meego_link_source', '085_meego_link_source']) {
    await admin.query(readFileSync(new URL('../module/rds/migrations/' + file + '.sql', import.meta.url), 'utf8'));
  }
  await admin.query(`
    ALTER TABLE weacon_requirements ADD COLUMN deleted_at datetime(3), ADD COLUMN association_values json, ADD COLUMN feishu_chat_id varchar(128);
    ALTER TABLE weacon_tasks ADD COLUMN task_create_action_id char(36), ADD COLUMN workspace_kind varchar(20),
      ADD COLUMN worktree_status varchar(20), ADD COLUMN setup_status varchar(32), ADD COLUMN setup_blocking tinyint;
    CREATE TABLE weacon_team_collaboration_configs (team_id bigint, requirement_association_fields json);
    CREATE TABLE weacon_devbox_team_shares (team_id bigint, agent_id varchar(64));
    INSERT INTO weacon_teams (id, name, created_by) VALUES (1,'first','owner'), (2,'second','owner');
    INSERT INTO weacon_team_members (team_id, user_id, role) VALUES (1,'owner@example.test','member'),(2,'owner','admin'),(1,'observer','observer');
    INSERT INTO weacon_agents (agent_id, ip, port, owner_sso_id) VALUES ('box','127.0.0.1',9,'owner'), ('private','127.0.0.1',8,'other');
  `);
  const operations = conn => {
    const query = async (sql, args = []) => (await conn.execute(sql, args))[0];
    return { query, execute: query, queryOne: async (...args) => (await query(...args))[0] ?? null };
  };
  const { query, queryOne } = operations(db);
  const rds = { queryOneWeaconRow: queryOne, queryWeaconRows: query, executeWeacon: query, withWeaconTransaction: async fn => {
    const conn = await db.getConnection();
    try {
      await conn.beginTransaction();
      const result = await fn(operations(conn));
      await conn.commit();
      return result;
    } catch (error) { await conn.rollback(); throw error; } finally { conn.release(); }
  } };
  let status = 200, lookups = 0, identityLookups = 0;
  const actions = [];
  const load = groupInitializationLoader({
    'module/rds': rds,
    'module/rds/schema': { ensureWorkspaceCreateSchema: async () => {}, ensureMeegoLinkSourceSchema: async () => {}, ensureTeamSchema: async () => {},
      ensureDevboxSharingSchema: async () => {}, isTaskCreateRetrySchemaReady: async () => true },
    'module/teams/http': { teamActorIds: user => [user.email, user.ssoId] },
    'module/analytics/events': { analyticsEventId: () => 'id', recordAnalyticsBestEffort: async () => {} },
    'module/agents/registry': { getAgent: async id => ({ agent_id: id }), dispatchAction: async (box, action, opts) => {
      if (action.type === 'repo-list') return { ok: true, body: { result: { repoDetails: [
        { name: 'a', remoteUrl: 'git@example.test:a.git', status: 'ready' }, { name: 'b', path: '/work/b', status: 'ready' },
      ] } } };
      actions.push({ box, action, opts });
      return { ok: status === 200, status, actionId: opts.actionId };
    } },
    'module/team-repositories': { materializeTeamRepositoryConfigs: async (_team, _ids, targets) => targets },
    'module/meego/identity': { resolveMeegoUser: async value => { identityLookups++; assert.deepEqual(value, actor); return { userKey: 'owner-key' }; } },
    'module/meego/client': { meegoRequest: async (path, req, key) => {
      assert.equal(key, 'owner-key');
      assert.equal(path, '/open_api/project/work_item/story/query');
      lookups++;
      const [id] = req.work_item_ids;
      return { data: id === 404 ? [] : [{ id, name: 'Meego ' + id, description: 'from upstream' }] };
    } },
  });
  const { operateWorkspace } = load('module/tasks/workspace-cli.ts');
  const run = (input, who = actor) => operateWorkspace(who, 'box', { teamId: 1, requestId: randomUUID(), ...input });
  const list = who => operateWorkspace(who, 'box', { teamId: 1, operation: 'requirement-list' });
  const observer = { ...actor, ssoId: 'observer', email: 'viewer@example.test' };
  const plain = { operation: 'requirement-create', name: 'Manual', requestId: randomUUID() };
  const [one, two] = await Promise.all([run(plain), run(plain)]);
  assert.equal(one.requirementId, two.requirementId);
  assert.equal([one, two].filter(item => item.replayed).length, 1);
  await assert.rejects(run({ ...plain, name: 'Changed' }), { code: 'REQUEST_CONFLICT' });
  await assert.rejects(run(plain, observer), { status: 403 });
  await assert.rejects(list({ ...observer, ssoId: 'outsider' }), { status: 403 });
  assert.equal((await list(observer)).requirements.length, 1);
  const fromMeego = { operation: 'requirement-create', meegoUrl: link + '?from=group' };
  await assert.rejects(run(fromMeego, observer), { status: 403 });
  await assert.rejects(run({ ...fromMeego, meegoUrl: 'https://other.test/project/story/detail/817' }), { code: 'MEEGO_LINK_INVALID' });
  assert.equal(lookups, 0);
  await assert.rejects(operateWorkspace(actor, 'box', { ...fromMeego, requestId: randomUUID(), teamId: 1 },
    async () => { throw new Error('revoked'); }), /revoked/);
  assert.equal((await list(observer)).requirements.length, 1);
  const [first, second] = await Promise.all([run(fromMeego), run(fromMeego)]);
  assert.equal(first.requirementId, second.requirementId);
  assert.equal(first.requirement.meegoUrl, link);
  assert.equal(first.requirement.name, 'Meego 817');
  const before = lookups;
  const reused = await run({ ...fromMeego, meegoUrl: link.replace('feishu.cn', 'larkoffice.com') });
  assert.equal(reused.existing, true);
  assert.equal(reused.requirementId, first.requirementId);
  assert.equal(lookups, before);
  const attach = { operation: 'requirement-link-meego', requirementId: one.requirementId, meegoUrl: link };
  await assert.rejects(run(attach), { status: 409 });
  const attached = await run({ ...attach, meegoUrl: link + '1' });
  assert.equal(attached.requirement.name, 'Manual');
  assert.equal(attached.requirement.meegoUrl, link + '1');
  await assert.rejects(run({ ...attach, meegoUrl: link + '2' }), { status: 409 });
  assert.equal((await list(observer)).requirements.length, 2);
  const task = { operation: 'task-create', name: 'New Task', requestId: randomUUID(), meegoUrl: link + '2',
    repos: [{ name: 'b', branch: 'main' }, { name: 'a', branch: 'release', targetPath: './src' }] };
  await assert.rejects(run({ ...task, devboxId: 'private' }), { status: 403 });
  await assert.rejects(run({ ...task, meegoUrl: link.replace('817', '404') }), { code: 'MEEGO_WORK_ITEM_NOT_FOUND' });
  await assert.rejects(run({ operation: 'task-create', name: 'Cross-team', teamId: 2, requirementId: one.requirementId }), { status: 404 });
  assert.equal(actions.length, 0);
  const tasks = await Promise.all([run(task), run(task)]);
  const created = tasks.find(item => !item.replayed);
  assert.equal(created.status, 'accepted');
  assert.equal(actions.length, 1);
  assert.equal(actions[0].box, 'box');
  assert.equal(actions[0].action.type, 'task-create');
  assert.equal(actions[0].action.payload.requirementId, undefined);
  assert.deepEqual(actions[0].action.payload.repos, [{ ...task.repos[0], targetPath: './b' }, task.repos[1]]);
  assert.deepEqual(actions[0].action.payload.managedConfigs.map(config => config.gitPath), ['/work/b', 'git@example.test:a.git']);
  const saved = await queryOne('SELECT * FROM weacon_tasks WHERE task_id = ?', [created.taskId]);
  assert.equal(saved.requirement_id, created.requirementId);
  assert.equal(saved.task_create_action_id, created.actionId);
  assert.equal(saved.owner_sso_id, actor.ssoId);
  await query("INSERT INTO weacon_action_dispatches (action_id, agent_id, action_type, status) VALUES (?, 'box', 'task-create', 'accepted')",
    [created.actionId]);
  assert.equal((await run(task)).status, 'accepted');
  await query("UPDATE weacon_tasks SET status = 'ready', worktree_status = 'ready', setup_status = 'succeeded'");
  assert.equal((await run(task)).status, 'ready');
  assert.equal(actions.length, 1);
  await query('UPDATE weacon_tasks SET requirement_id = NULL WHERE task_id = ?', [created.taskId]);
  await assert.rejects(run(task), { code: 'TASK_CHANGED' });
  status = 504;
  const delayed = await run({ operation: 'task-create', name: 'Timeout', requirementId: one.requirementId });
  assert.equal(delayed.status, 'unknown');
  assert.equal((await queryOne('SELECT status FROM weacon_tasks WHERE task_id = ?', [delayed.taskId])).status, 'creating');
  status = 503;
  const failed = await run({ operation: 'task-create', name: 'Fail', requirementId: one.requirementId });
  assert.equal(failed.status, 'failed');
  assert.equal((await queryOne('SELECT status FROM weacon_tasks WHERE task_id = ?', [failed.taskId])).status, 'failed');
  await t.test('direct URL creation, association and Task creation work without a Meego identity or calls', async () => {
    const initial = { identityLookups, lookups };
    status = 200;
    const manualActor = { ssoId: 'owner', username: 'Owner', email: '' };
    const direct = input => run({ teamId: 2, ...input }, manualActor);
    const url = link.replace('817', '900');
    const req = { operation: 'requirement-create-from-url', meegoUrl: url + '?from=chat#pos' };
    const requestId = randomUUID();
    await query('INSERT INTO weacon_team_collaboration_configs VALUES (2, ?)', [
      JSON.stringify([{ name: 'PRD', required: true }, { name: 'Area', required: false }]),
    ]);
    const info = await operateWorkspace(manualActor, 'box', { operation: 'requirement-list', teamId: 2 });
    assert.deepEqual(info.associationFields, [{ name: 'PRD', required: true }, { name: 'Area', required: false }]);
    await assert.rejects(direct({ ...req, requestId }), {
      code: 'REQUIREMENT_FIELDS_REQUIRED', missingFields: ['name', 'associationValues.PRD'],
    });
    assert.equal(await queryOne('SELECT id FROM weacon_requirements WHERE team_id = 2'), null);
    assert.equal(await queryOne('SELECT request_id FROM weacon_workspace_create_requests WHERE request_id = ?', [requestId]), null);
    await assert.rejects(direct({ ...req, name: 'No PRD' }), { missingFields: ['associationValues.PRD'] });
    await assert.rejects(direct({ ...req, name: 'Bad', associationValues: { PRD: 'x'.repeat(501) } }), { status: 400 });
    await assert.rejects(direct({ ...req, meegoUrl: 'https://meego.feishu.cn:8443/project/story/detail/900' }), { code: 'MEEGO_LINK_INVALID' });
    await assert.rejects(direct({ ...req, sourceKind: 'api' }), { status: 400 });
    await assert.rejects(direct({ ...req, projectKey: 'forged' }), { status: 400 });
    await assert.rejects(run(req, observer), { status: 403 });
    const input = { ...req, name: ' Direct ', description: ' user supplied ', associationValues: { PRD: 'doc', unknown: 'omit' } };
    const [a, b] = await Promise.all([direct({ ...input, requestId }), direct({ ...input, meegoUrl: url.replace('feishu.cn','larkoffice.com') })]);
    assert.equal(a.requirementId, b.requirementId);
    assert.equal([a, b].filter(row => !row.existing).length, 1);
    assert.equal(a.requirement.meegoSource, 'manual');
    assert.equal(a.requirement.name, 'Direct');
    assert.equal(new URL(a.requirement.meegoUrl).pathname, '/project/story/detail/900');
    assert.ok(!a.requirement.meegoUrl.includes('?'));
    assert.equal((await direct({ ...input, requestId })).replayed, true);
    await assert.rejects(direct({ ...input, requestId, name: 'Changed' }), { code: 'REQUEST_CONFLICT' });
    assert.equal((await direct(req)).existing, true);
    assert.equal((await direct({ ...req, name: 'No overwrite' })).requirement.name, 'Direct');
    const record = await queryOne('SELECT * FROM weacon_requirements WHERE id = ?', [a.requirementId]);
    assert.equal(record.description, 'user supplied');
    assert.deepEqual(typeof record.association_values === 'string' ? JSON.parse(record.association_values) : record.association_values,
      { PRD: 'doc', Area: '' });
    const { assertLegacyQueueRollbackReady: checkRollback } = await import('./queue-compat.mjs');

    const check = legacy => rds.withWeaconTransaction(tx =>
      checkRollback(tx.query, [{ version: '085' }], 10, legacy));
    await check(false);
    await assert.rejects(check(true), /手填 Meego/);
    const source = await queryOne('SELECT * FROM weacon_requirement_meego_links WHERE requirement_id = ?', [a.requirementId]);
    assert.deepEqual([source.project_key, source.project_simple_name, source.work_item_type_key, source.work_item_id,
      source.state_key, source.meego_created_at, source.meego_updated_at, source.source_kind],
    ['project', 'project', 'story', '900', null, null, null, 'manual']);
    const plain = await direct({ operation: 'requirement-create', name: 'Existing', associationValues: { PRD: 'doc' } });
    const bind = { operation: 'requirement-link-url', requirementId: plain.requirementId, meegoUrl: url + '1' };
    await assert.rejects(direct({ ...bind, meegoUrl: url }), { status: 409 });
    await assert.rejects(direct({ ...bind, requirementId: first.requirementId }), { status: 404 });
    const bound = await direct(bind);
    assert.equal(bound.requirement.name, 'Existing');
    assert.equal(bound.requirement.meegoSource, 'manual');
    assert.equal((await direct(bind)).existing, true);
    await assert.rejects(direct({ ...bind, meegoUrl: url + '2' }), { status: 409 });
    assert.equal((await run({ ...req, meegoUrl: link })).requirement.meegoSource, 'api');
    const taskInput = { operation: 'task-create-from-url', name: 'Work', description: 'Task description', meegoUrl: url + '3' };
    const before = actions.length;
    await assert.rejects(direct(taskInput), { code: 'REQUIREMENT_FIELDS_REQUIRED' });
    assert.equal(actions.length, before);
    const created = await direct({ ...taskInput, requirementName: 'Parent', requirementDescription: 'Goal', associationValues: { PRD: 'spec' } });
    assert.equal(created.status, 'accepted');
    assert.equal((await direct(taskInput)).requirementId, created.requirementId);
    assert.deepEqual(await queryOne(`SELECT t.name, t.description, r.name AS parent, r.description AS goal
       FROM weacon_tasks t JOIN weacon_requirements r ON t.requirement_id = r.id WHERE t.task_id = ?`, [created.taskId]),
    { name: 'Work', description: 'Task description', parent: 'Parent', goal: 'Goal' });
    assert.deepEqual({ identityLookups, lookups }, initial);

    const hooks = groupInitializationLoader({
      'module/rds': rds, 'module/lark/cards': {}, 'module/lark/messages': {}, 'module/lark/users': {},
      'module/user-bots/registry': {}, 'module/user-bots/lark-app': {},
    });
    const { resolveBotNotifyGroup } = hooks('module/webhooks/bot-notify.ts');
    await query("UPDATE weacon_requirements SET feishu_chat_id = 'oc_manual' WHERE id = ?", [a.requirementId]);
    await assert.rejects(resolveBotNotifyGroup({ meegoid: '900' }), { status: 404 });
    assert.equal((await resolveBotNotifyGroup({ requirementid: a.requirementId })).groupId, 'oc_manual');
    await query("UPDATE weacon_requirements SET feishu_chat_id = 'oc_api' WHERE id = ?", [first.requirementId]);
    assert.equal((await resolveBotNotifyGroup({ meegoid: '817' })).groupId, 'oc_api');

    // Owner /connect-meego can verify the same requirement, but a project alias must
    // never promote a different group's manually recorded work item.
    const binding = { owner_sso_id: 'owner', team_id: 2, requirement_id: plain.requirementId };
    const bot = groupInitializationLoader({
      'module/rds': { ...rds, queryOneWeaconRow: async () => binding },
      'module/rds/schema': { groupEnvironmentSchemaAvailable: async () => false },
      'module/auth/users': { getUserBySsoId: async () => actor },
      'module/user-bot-gateway/group-template-options': {}, 'module/user-bot-gateway/group-initialization-store': {},
      'module/user-bot-gateway/group-initialization-environment': {}, 'module/user-bot-gateway/worktree-setup-card': {},
      'module/user-bot-gateway/bot-chat': {}, 'module/user-bot-gateway/store': {},
      'module/user-bots/agent-config-bindings': {}, 'module/user-bots/credentials': {}, 'module/team-repositories': {},
      'module/meego/identity': { resolveMeegoUser: async () => ({ userKey: 'owner-key' }) },
      'module/meego/client': { meegoRequest: async () => ({ data: [{ id: 900, name: 'API', project_key: 'project' }] }) },
    })('module/user-bot-gateway/group-worktrees.ts');
    const connect = url => bot.connectGroupRequirementToMeego({ config: { ownerSsoId: 'owner' }, chatId: 'oc_manual', url });
    await assert.rejects(connect(url.replace('project', 'alias')), /已关联/);
    await assert.rejects(resolveBotNotifyGroup({ meegoid: '900' }), { status: 404 });
    binding.requirement_id = a.requirementId;
    await connect(url);
    assert.equal((await resolveBotNotifyGroup({ meegoid: '900' })).groupId, 'oc_manual');
    assert.equal((await direct(req)).requirement.name, 'Direct');
    assert.equal((await direct(req)).requirement.meegoSource, 'api');
  });

});
