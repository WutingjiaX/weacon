import { testSocket } from './test-socket.mjs';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import mysql from 'mysql2/promise';
import { groupInitializationLoader } from './group-initialization-test-loader.mjs';
import { migrateUnifiedAgents, parseOptions } from './unify-agent-configs.mjs';

const socketPath = testSocket;
const read = (file) => readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
const admin = { ssoId: 'owner', email: 'owner@example.com', username: 'Owner' };
const outsider = { ssoId: 'other', email: 'other@example.com', username: 'Other' };
const observer = { ssoId: 'observer', email: 'observer@example.com', username: 'Observer' };

test('migration CLI requires an explicit stopped-writer acknowledgement for writes', () => {
  assert.deepEqual(parseOptions([]), { apply: false, help: false });
  assert.throws(() => parseOptions(['--apply']), /writers-stopped/);
  assert.throws(() => parseOptions(['--unknown']), /Unknown/);
});

test('real SQL: migration, legacy compatibility, canonical operations, ACL and binding lifecycle', { skip: !socketPath }, async (t) => {
  assert.match(socketPath, /^\/tmp\/.+\.sock$/, 'integration test uses an explicitly supplied temporary Unix socket only');
  const connection = await mysql.createConnection({ socketPath, user: 'root', timezone: 'Z', supportBigNumbers: true });
  const database = `weacon_agent_test_${randomUUID().replaceAll('-', '')}`;
  await connection.query(`CREATE DATABASE ${database} CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`);
  await connection.query(`USE ${database}`);
  let observedQueries;
  const query = async (sql, values = []) => {
    observedQueries?.push(sql);
    return (await connection.execute(sql, values))[0];
  };
  const execute = async (sql, values = []) => { const result = (await connection.execute(sql, values))[0]; return { insertId: Number(result.insertId), affectedRows: result.affectedRows }; };
  const tx = { query, queryOne: async (...args) => (await query(...args))[0] ?? null, execute };
  const transaction = async (fn) => { await connection.beginTransaction(); try { const result = await fn(tx); await connection.commit(); return result; } catch (error) { await connection.rollback(); throw error; } };
  const statements = (sql) => sql.split(/;\s*(?:\n|$)/).map((s) => s.trim()).filter(Boolean);
  const applyMigration = async (version) => {
    const sql = read(`module/rds/migrations/${version}.sql`);
    for (const statement of statements(sql)) await connection.query(statement);
    await execute('INSERT INTO weacon_schema_migrations (version, checksum) VALUES (?, ?)', [version.slice(0, 3), createHash('sha256').update(sql).digest('hex')]);
  };
  try {
    await connection.query(`CREATE TABLE weacon_schema_migrations (version varchar(8) PRIMARY KEY, checksum char(64) NOT NULL)`);
    const botsMigration = read('module/rds/migrations/020_user_bots.sql').split('ALTER TABLE `weacon_requirements`')[0];
    for (const sql of statements(botsMigration)) await connection.query(sql);
    await connection.query(`ALTER TABLE weacon_user_bots ADD COLUMN scope varchar(16) NOT NULL DEFAULT 'user', ADD COLUMN team_id bigint unsigned,
      ADD COLUMN worktree_welcome_text text, ADD COLUMN worktree_welcome_actions_json json`);
    await connection.query('CREATE TABLE weacon_user_bot_devboxes (bot_id bigint unsigned, agent_id varchar(64), position int unsigned)');
    for (const version of ['021_user_bot_prompts_and_group_collaboration', '022_user_bot_cross_team_mentions',
      '025_user_agent_configs_and_bot_workflows', '051_user_bot_group_reply_mode', '052_user_bot_platform_button_style', '054_user_bot_topic_auto_reply']) {
      await applyMigration(version);
    }
    for (const [file, table] of [
      ['001_weacon_schema', 'weacon_action_dispatches'],
      ['004_local_devices', 'weacon_reverse_actions'],
      ['048_agent_ws_transport', 'weacon_ws_actions'],
    ]) {
      const ddl = statements(read(`module/rds/migrations/${file}.sql`))
        .find((sql) => sql.startsWith('CREATE TABLE IF NOT EXISTS `' + table + '`'));
      assert.ok(ddl, `missing prerequisite ${table}`);
      await connection.query(ddl);
    }
    await applyMigration('071_team_agent_configs');
    await applyMigration('074_unified_agent_configs');
    await connection.query('CREATE TABLE weacon_teams (id bigint unsigned PRIMARY KEY, name varchar(128) NOT NULL, archived_at datetime(3) NULL)');
    await connection.query('CREATE TABLE weacon_team_members (id bigint unsigned PRIMARY KEY AUTO_INCREMENT, team_id bigint unsigned, user_id varchar(128), role varchar(16), UNIQUE (team_id, user_id))');
    await connection.query('CREATE TABLE weacon_users (sso_id varchar(128) PRIMARY KEY, name varchar(128), username varchar(128), email varchar(128))');
    await execute("INSERT INTO weacon_teams VALUES (1, 'One', NULL), (2, 'Two', NULL)");
    await execute("INSERT INTO weacon_team_members (team_id, user_id, role) VALUES (1, ?, 'admin'), (1, ?, 'observer'), (2, ?, 'admin')", [admin.email, observer.email, admin.ssoId]);
    await execute('INSERT INTO weacon_users VALUES (?, ?, ?, ?)', [admin.ssoId, 'Owner', 'owner', admin.email]);
    const token = 'A'.repeat(43);
    await execute("INSERT INTO weacon_user_agent_configs (id, owner_sso_id, name, agents_md, skills, share_token) VALUES (7, ?, 'Personal', 'personal prompt', '[]', ?)", [admin.ssoId, token]);
    await execute("INSERT INTO weacon_team_agent_configs (id, team_id, name, agents_md, skills, revision, created_by, updated_by) VALUES (7, 1, 'Team', 'team prompt', '[]', 4, ?, ?)", [admin.ssoId, admin.ssoId]);
    await execute('INSERT INTO weacon_user_agent_config_imports (importer_sso_id, agent_config_id) VALUES (?, 7)', [outsider.ssoId]);
    await execute(`INSERT INTO weacon_user_bots (id, scope, team_id, owner_sso_id, app_id, app_secret_encrypted, worktree_agent_config_id, worktree_team_agent_config_id)
      VALUES (1, 'user', NULL, ?, 'cli_user', 'fake', 7, NULL), (2, 'team', 1, 'departed-owner', 'cli_team', 'fake', NULL, 7)`, [admin.ssoId]);
    const load = groupInitializationLoader({
      'module/rds/index': { queryWeaconRows: query, queryOneWeaconRow: tx.queryOne, executeWeacon: execute, withWeaconTransaction: transaction },
      'module/rds': { queryWeaconRows: query, queryOneWeaconRow: tx.queryOne, executeWeacon: execute, withWeaconTransaction: transaction },
      'module/agents/registry': {},
      'module/analytics/bot-links': {},
      'module/teams/service': {
        listMyTeams: async () => [],
        resolveRequirementForTask: async (requirementId, actors) => {
          const requirement = await tx.queryOne(`SELECT requirement.id FROM weacon_requirements requirement
            JOIN weacon_teams team ON team.id = requirement.team_id AND team.archived_at IS NULL
            JOIN weacon_team_members member ON member.team_id = team.id AND member.user_id IN (${actors.map(() => '?').join(',')})
            WHERE requirement.id = ? AND requirement.deleted_at IS NULL`, [...actors, requirementId]);
          if (!requirement) throw new Error('需求不可访问');
          return requirement;
        },
      },
      'module/teams/http': { teamActorIds: (actor) => [actor.email, actor.ssoId].filter(Boolean) },
      'module/user-bots/credentials': { decryptBotSecret: () => 'fixture' },
      'module/user-bots/lark-app': { fetchLarkAppMetadata: async () => null },
    });
    const service = load('module/agent-configs/service.ts');
    const registry = load('module/user-agent-configs/registry.ts');
    const botBindings = load('module/user-bots/agent-config-bindings.ts');
    const get = (actor, scope, id = 7, teamId = 1) => service.operateAgentConfig(actor, { operation: 'get', scope, id, ...(scope === 'team' ? { teamId } : {}) });
    await t.test('unactivated storage fails closed; preview leaves all data unchanged', async () => {
      await assert.rejects(get(admin, 'personal'), { code: 'AGENT_STORAGE_NOT_READY' });
      assert.deepEqual(await transaction((tx) => migrateUnifiedAgents(tx)), { activated: false, personal: 1, team: 1, imports: 1, boundBots: 2 });
      assert.equal(Number((await tx.queryOne('SELECT COUNT(*) AS count FROM weacon_agent_configs')).count), 0);
    });
    await t.test('invalid binding rolls back the entire copy and activation', async () => {
      await execute('UPDATE weacon_user_bots SET worktree_agent_config_id = 7 WHERE id = 2');
      await assert.rejects(transaction((tx) => migrateUnifiedAgents(tx, { apply: true, legacyHighWatermark: 100 })), /conflicting/);
      assert.equal(Number((await tx.queryOne('SELECT COUNT(*) AS count FROM weacon_agent_configs')).count), 0);
      assert.equal(Number((await tx.queryOne('SELECT COUNT(*) AS count FROM weacon_agent_config_legacy_ids')).count), 0);
      await execute('UPDATE weacon_user_bots SET worktree_agent_config_id = NULL WHERE id = 2');
    });
    await t.test('a write failure after copying content rolls back rows, aliases, bindings and activation together', async () => {
      await assert.rejects(transaction((tx) => migrateUnifiedAgents({ ...tx, execute: async (sql, values) => {
        if (sql.startsWith('INSERT INTO weacon_agent_config_imports')) throw new Error('injected import failure');
        return tx.execute(sql, values);
      } }, { apply: true, legacyHighWatermark: 100 })), /injected import failure/);
      assert.equal(Number((await tx.queryOne('SELECT COUNT(*) AS count FROM weacon_agent_configs')).count), 0);
      assert.equal(Number((await tx.queryOne('SELECT COUNT(*) AS count FROM weacon_agent_config_legacy_ids')).count), 0);
      assert.equal((await tx.queryOne('SELECT agent_config_id FROM weacon_user_bots WHERE id = 2')).agent_config_id, null);
    });
    const oldPersonal = await tx.queryOne('SELECT * FROM weacon_user_agent_configs WHERE id = 7');
    const legacyVersion = registry.personalConfigVersion({ id: 7, name: oldPersonal.name, agentsMd: oldPersonal.agents_md, skills: [], updatedAt: oldPersonal.updated_at.toISOString() });
    await t.test('colliding IDs are mapped, contents and personal version remain stable, activation is idempotent', async () => {
      const migrated = await transaction((tx) => migrateUnifiedAgents(tx, { apply: true, legacyHighWatermark: 100 }));
      assert.equal(migrated.activated, true);
      assert.equal((await transaction((tx) => migrateUnifiedAgents(tx, { apply: true, legacyHighWatermark: 100 }))).alreadyActive, true);
      const personal = (await get(admin, 'personal')).agent, team = (await get(admin, 'team')).agent;
      assert.equal(personal.id, 7); assert.equal(team.id, 7); assert.equal(personal.version, legacyVersion);
      assert.equal(team.version, 'team:4'); assert.ok(team.globalId > 100); assert.notEqual(team.globalId, personal.globalId);
      assert.equal((await get(outsider, 'personal')).agent.readonly, true);
      const importedList = await registry.listUserAgentConfigs(outsider.ssoId);
      assert.equal(importedList[0].sourceName, 'Owner'); assert.equal(importedList[0].readonly, true);
      const teamList = await service.operateAgentConfig(observer, { protocolVersion: 2, operation: 'list', type: 'team', teamId: 1 });
      assert.equal(teamList.agents[0].id, team.globalId); assert.equal(teamList.agents[0].capabilities.canEdit, false);
      assert.equal((await tx.queryOne('SELECT agent_config_id FROM weacon_user_bots WHERE id = 2')).agent_config_id, team.globalId);
      assert.equal((await botBindings.resolveBotAgentConfig({ scope: 'team', teamId: 1, ownerSsoId: 'departed-owner', agentConfigId: team.globalId })).agentsMd, 'team prompt');
    });
    await t.test('summary projection omits file data and preserves visibility on schema 074', async () => {
      const personal = { type: 'personal' }, team = { type: 'team', teamId: 1 };
      observedQueries = [];
      try {
        const [owned] = await service.listConfigSummaries(admin, personal);
        const [shared] = await service.listConfigSummaries(outsider, personal);
        const [teamAdmin] = await service.listConfigSummaries(admin, team);
        const [teamObserver] = await service.listConfigSummaries(observer, team);
        assert.deepEqual(await service.listConfigSummaries(observer, personal), []);
        assert.deepEqual(await service.listConfigSummaries(admin, { type: 'team', teamId: 2 }), []);
        await assert.rejects(service.listConfigSummaries(outsider, team), { code: 'TEAM_NOT_FOUND' });
        assert.equal(owned.id, 7);
        assert.equal(owned.readonly, false);
        assert.equal(owned.sourceName, null);
        assert.deepEqual(shared, { ...owned, readonly: true, sourceName: 'Owner' });
        assert.equal(teamAdmin.id, 7);
        assert.equal(teamAdmin.teamId, 1);
        assert.equal(teamAdmin.revision, 4);
        assert.equal(teamAdmin.readonly, false);
        assert.deepEqual(teamObserver, { ...teamAdmin, readonly: true });
        for (const item of [owned, shared, teamAdmin, teamObserver]) {
          assert.equal(item.defaultProvider, 'claude-code');
          for (const field of ['agentsMd', 'skills', 'files', 'version', 'unifiedVersion']) assert.ok(!Object.hasOwn(item, field), field);
        }
        const projections = observedQueries.filter((sql) => /FROM weacon_agent_configs config\b/.test(sql));
        assert.equal(projections.length, 6);
        for (const sql of projections) {
          assert.doesNotMatch(sql.split(/\s+FROM\b/, 1)[0], /\*|agents_md|skills|default_provider|share_token/);
        }
        assert.equal((await get(admin, 'personal')).agent.agentsMd, 'personal prompt');
        assert.equal((await get(observer, 'team')).agent.agentsMd, 'team prompt');
      } finally {
        observedQueries = undefined;
      }
    });
    const { listAgentChats } = load('module/tasks/list-agent-chats.ts');
    await t.test('Agent history requires config read access and supports schemas before 075', async () => {
      assert.deepEqual(await listAgentChats(admin, { type: 'personal' }, 7), []);
      await assert.rejects(listAgentChats(observer, { type: 'personal' }, 7), { code: 'AGENT_NOT_FOUND' });
    });
    await applyMigration('075_action_queries_and_agent_chats');
    await t.test('old personal hash and team revision guard writes to the unified table exclusively', async () => {
      const updated = await service.operateAgentConfig(admin, { operation: 'update', scope: 'personal', id: 7, expectedVersion: legacyVersion, agentsMd: 'new personal prompt' });
      assert.equal(updated.agent.revision, 2);
      await assert.rejects(service.operateAgentConfig(admin, { operation: 'update', id: 7, expectedVersion: legacyVersion, name: 'Stale' }), { code: 'CONFIG_CHANGED' });
      assert.equal((await tx.queryOne('SELECT agents_md FROM weacon_user_agent_configs WHERE id = 7')).agents_md, 'personal prompt');
      const updatedTeam = await service.operateAgentConfig(admin, { operation: 'update', scope: 'team', teamId: 1, id: 7, expectedVersion: 'team:4', name: 'Team renamed' });
      assert.equal(updatedTeam.agent.version, 'team:5');
      await assert.rejects(get(outsider, 'team'), { code: 'TEAM_NOT_FOUND' });
      assert.equal((await get(observer, 'team')).agent.readonly, true);
      await assert.rejects(service.operateAgentConfig(observer, { operation: 'update', scope: 'team', teamId: 1, id: 7, expectedVersion: 'team:5', name: 'Forbidden' }), { code: 'TEAM_AGENT_READ_ONLY' });
    });
    await t.test('V2 uses global IDs and strict versions; shared copy works in both directions with source ACL', async () => {
      const team = (await get(admin, 'team')).agent;
      const canonical = await service.operateAgentConfig(admin, { protocolVersion: 2, operation: 'get', id: team.globalId });
      assert.equal(canonical.agent.id, team.globalId); assert.equal(canonical.agent.type, 'team'); assert.equal(canonical.agent.version, 'agent:5');
      await assert.rejects(service.operateAgentConfig(admin, { protocolVersion: 2, operation: 'get', type: 'personal', id: team.globalId }), { code: 'AGENT_NOT_FOUND' });
      await assert.rejects(service.operateAgentConfig(admin, { protocolVersion: 2, operation: 'update', id: team.globalId, expectedVersion: 'team:5', name: 'Bad' }), { code: 'CONFIG_CHANGED' });
      const first = await service.operateAgentConfig(admin, { protocolVersion: 2, operation: 'copy', type: 'personal', sourceId: team.globalId, sourceVersion: 'agent:5', name: 'Team snapshot', requestId: 'copy-team' });
      assert.ok(first.agent.id > 100); assert.equal(first.agent.version, 'agent:1');
      const input = { protocolVersion: 2, operation: 'copy', type: 'team', teamId: 2, sourceId: first.agent.id, sourceVersion: 'agent:1', name: 'Other team snapshot', requestId: 'copy-personal' };
      const second = await service.operateAgentConfig(admin, input);
      assert.equal((await service.operateAgentConfig(admin, input)).agent.id, second.agent.id);
      await assert.rejects(service.operateAgentConfig(outsider, { ...input, requestId: 'copy-denied' }), { code: 'TEAM_NOT_FOUND' });
      await assert.rejects(service.operateAgentConfig(outsider, { protocolVersion: 2, operation: 'copy', type: 'personal', sourceId: team.globalId, sourceVersion: 'agent:5', name: 'Secret', requestId: 'copy-secret' }), { code: 'TEAM_NOT_FOUND' });
    });
    await t.test('V2 snapshot import replays after source deletion while preserving target ACL and request identity', async () => {
      const source = (await service.operateAgentConfig(admin, { protocolVersion: 2, operation: 'create', type: 'personal',
        name: 'Retry source', agentsMd: 'original snapshot', skills: [], requestId: 'retry-source' })).agent;
      const request = { protocolVersion: 2, operation: 'import-from-personal', type: 'team', teamId: 1,
        sourceId: source.id, sourceVersion: source.version, name: 'Retry snapshot', requestId: 'retry-snapshot' };
      const imported = (await service.operateAgentConfig(admin, request)).agent;
      await service.operateAgentConfig(admin, { protocolVersion: 2, operation: 'delete', id: source.id, expectedVersion: source.version });
      const replay = (await service.operateAgentConfig(admin, request)).agent;
      assert.equal(replay.id, imported.id); assert.equal(replay.agentsMd, 'original snapshot');
      assert.equal(Number((await tx.queryOne('SELECT COUNT(*) AS count FROM weacon_agent_configs WHERE type = ? AND name = ?', ['team', request.name])).count), 1);
      await assert.rejects(service.operateAgentConfig(admin, { ...request, name: 'Different request' }), { code: 'REQUEST_CONFLICT' });
      await assert.rejects(service.operateAgentConfig(admin, { ...request, requestId: 'retry-new' }), { code: 'AGENT_NOT_FOUND' });
      await execute("UPDATE weacon_team_members SET role = 'member' WHERE team_id = 1 AND user_id = ?", [admin.email]);
      try {
        assert.equal((await service.operateAgentConfig(admin, request)).agent.id, imported.id);
        await execute("UPDATE weacon_team_members SET role = 'observer' WHERE team_id = 1 AND user_id = ?", [admin.email]);
        await assert.rejects(service.operateAgentConfig(admin, request), { code: 'TEAM_AGENT_READ_ONLY' });
      }
      finally { await execute("UPDATE weacon_team_members SET role = 'admin' WHERE team_id = 1 AND user_id = ?", [admin.email]); }
    });
    await t.test('all pool connections can run mutations and resolve Agent references without borrowing another connection', async () => {
      const configs = [];
      for (const name of ['Pool first', 'Pool second']) configs.push((await registry.createUserAgentConfig(admin.ssoId, name)));
      const pool = mysql.createPool({ socketPath, user: 'root', database, timezone: 'Z', connectionLimit: 2, waitForConnections: true });
      let active = 0, completed = 0, releaseBarrier;
      const newBarrier = () => new Promise((resolve) => { releaseBarrier = resolve; });
      let barrier = newBarrier();
      const poolRds = {
        queryOneWeaconRow: async (sql, values = []) => {
          assert.ok(active < 2, 'a transaction must not borrow a second connection from a full pool');
          return (await pool.execute(sql, values))[0][0] ?? null;
        },
        withWeaconTransaction: async (fn) => {
          const client = await pool.getConnection();
          try {
            await client.beginTransaction();
            active++;
            if (active === 2) releaseBarrier();
            await barrier;
            const query = async (sql, values = []) => (await client.execute(sql, values))[0];
            const result = await fn({ query, queryOne: async (...args) => (await query(...args))[0] ?? null,
              execute: async (...args) => { const row = await query(...args); return { insertId: row.insertId, affectedRows: row.affectedRows }; } });
            await client.commit(); completed++;
            return result;
          } catch (error) { await client.rollback(); throw error; }
          finally { active--; client.release(); }
        },
      };
      try {
        const loadStore = () => groupInitializationLoader({ 'module/rds': poolRds, 'module/rds/index': poolRds })('module/agent-configs/store.ts');
        const store = loadStore();
        const results = await Promise.all(configs.map((config) => store.updateConfig(admin, { type: 'personal' }, config.id,
          { operation: 'update', expectedVersion: config.version, name: `${config.name} changed` })));
        assert.deepEqual(results.map((config) => config.revision), [2, 2]);
        assert.equal(completed, 2); assert.equal(active, 0);

        barrier = newBarrier();
        const coldStore = loadStore();
        const references = await Promise.all(configs.map((config) => poolRds.withWeaconTransaction((tx) =>
          coldStore.readConfigReference(admin, { type: 'personal' }, config.id, tx))));
        assert.deepEqual(references.map((config) => config.defaultProvider), ['claude-code', 'claude-code']);
        assert.equal(completed, 4); assert.equal(active, 0);
      } finally { await pool.end(); }
    });
    await t.test('Agent preference validates, versions, survives legacy updates and is copied into snapshots', async () => {
      const personal = (await get(admin, 'personal')).agent;
      assert.equal(personal.defaultProvider, 'claude-code');
      const request = { operation: 'create', scope: 'personal', name: 'New Agent preference', requestId: 'default-provider', defaultProvider: 'pi' };
      const created = (await service.operateAgentConfig(admin, request)).agent;
      assert.equal(created.defaultProvider, 'pi');
      await assert.rejects(service.operateAgentConfig(admin, { ...request, defaultProvider: 'codex' }), { code: 'REQUEST_CONFLICT' });
      await assert.rejects(service.operateAgentConfig(admin, { ...request, defaultProvider: 'bad' }), /有效的默认/);
      const renamed = (await service.operateAgentConfig(admin, { operation: 'update', scope: 'personal', id: created.id,
        name: 'Renamed Agent preference', expectedVersion: created.version })).agent;
      assert.equal(renamed.defaultProvider, 'pi');
      const updated = (await service.operateAgentConfig(admin, { operation: 'update', scope: 'personal', id: created.id,
        expectedVersion: renamed.version, defaultProvider: 'antigravity' })).agent;
      assert.notEqual(updated.version, renamed.version);
      assert.equal(updated.defaultProvider, 'antigravity');
      const copied = (await service.operateAgentConfig(admin, { operation: 'import-from-personal', scope: 'team', teamId: 1,
        sourceId: updated.id, sourceVersion: updated.version, name: 'Preference snapshot', requestId: 'preference-snapshot' })).agent;
      assert.equal(copied.defaultProvider, 'antigravity');
      assert.equal((await registry.resolveVisibleUserAgentConfig(admin.ssoId, created.id)).defaultProvider, 'antigravity');
      const personalSummaries = await service.listConfigSummaries(admin, { type: 'personal' });
      const teamSummaries = await service.listConfigSummaries(observer, { type: 'team', teamId: 1 });
      assert.equal(personalSummaries.find((item) => item.id === updated.id).defaultProvider, 'antigravity');
      assert.equal(teamSummaries.find((item) => item.id === copied.id).defaultProvider, 'antigravity');
    });
    await t.test('local Agent discovery spans all joined teams, returns only metadata, and honors execution ACL', async () => {
      const rds = { queryWeaconRows: query, queryOneWeaconRow: tx.queryOne, executeWeacon: execute, withWeaconTransaction: transaction };
      const fixture = groupInitializationLoader({
        'module/rds': rds, 'module/rds/index': rds,
        'module/auth/user-settings': { getSelectedTeamId: () => assert.fail('local discovery must not consult the selected team') },
        'module/auth/users': {}, 'module/agents/registry': {}, 'module/tasks/registry': {},
        'module/teams/http': { teamActorIds: (actor) => [actor.email, actor.ssoId].filter(Boolean) },
      });
      const { listLocalAgentConfigCandidates } = fixture('module/local-chats/agent-configs.ts');
      const { resolveAgentChatTarget } = fixture('module/tasks/agent-chats.ts');
      const create = (actor, values) => service.operateAgentConfig(actor, { operation: 'create', ...values });
      const personal = (await create(admin, { scope: 'personal', name: 'Local run', requestId: 'local-personal' })).agent;
      const teamOne = (await create(admin, { scope: 'team', teamId: 1, name: 'Local run', requestId: 'local-one' })).agent;
      const teamTwo = (await create(admin, { scope: 'team', teamId: 2, name: 'Local run', requestId: 'local-two',
        defaultProvider: 'codex', agentsMd: 'Private instructions', files: [{ path: 'asset.bin', encoding: 'base64', content: 'AAE=' }] })).agent;

      const candidates = await listLocalAgentConfigCandidates(admin);
      assert.deepEqual(candidates.filter((item) => item.name === 'Local run'), [
        { scope: 'personal', agentId: personal.id, name: personal.name, defaultProvider: 'claude-code', runnable: true },
        { scope: 'team', agentId: teamOne.id, teamId: 1, teamName: 'One', name: teamOne.name, defaultProvider: 'claude-code', runnable: true },
        { scope: 'team', agentId: teamTwo.id, teamId: 2, teamName: 'Two', name: teamTwo.name, defaultProvider: 'codex', runnable: true },
      ]);
      assert.deepEqual((await listLocalAgentConfigCandidates(observer)).filter((item) => item.name === 'Local run'), [
        { scope: 'team', agentId: teamOne.id, teamId: 1, teamName: 'One', name: teamOne.name, defaultProvider: 'claude-code', runnable: false },
      ]);
      assert.equal((await listLocalAgentConfigCandidates(outsider)).some((item) => item.name === 'Local run'), false);
      const target = { scope: 'team', teamId: 2, agentId: teamTwo.id };
      assert.deepEqual((await resolveAgentChatTarget(admin, target, false)).files, [
        { path: 'asset.bin', encoding: 'base64', content: 'AAE=' },
      ]);
      await assert.rejects(resolveAgentChatTarget(observer, { scope: 'team', teamId: 1, agentId: teamOne.id }, false), /观察者/);
      await assert.rejects(resolveAgentChatTarget(outsider, target, false), { code: 'TEAM_NOT_FOUND' });

      await execute('UPDATE weacon_teams SET archived_at = CURRENT_TIMESTAMP(3) WHERE id = 2');
      try {
        assert.equal((await listLocalAgentConfigCandidates(admin)).some((item) => item.teamId === 2), false);
        await assert.rejects(resolveAgentChatTarget(admin, target, false), { code: 'TEAM_ARCHIVED' });
      } finally {
        await execute('UPDATE weacon_teams SET archived_at = NULL WHERE id = 2');
      }
    });
    await t.test('Agent Chat references and mention jobs commit atomically, replay and use the chosen Provider', async () => {
      await connection.query(`CREATE TABLE weacon_tasks (task_id varchar(64) PRIMARY KEY, agent_id varchar(64), status varchar(32), worktree_status varchar(32), workspace_kind varchar(16), archived_at datetime(3))`);
      await connection.query(`CREATE TABLE weacon_task_chats (chat_id varchar(64) PRIMARY KEY, task_id varchar(64), owner_sso_id varchar(128), provider varchar(32), chat_kind varchar(32), title varchar(255), title_source varchar(32), session_id varchar(128), parent_chat_id varchar(64), settings_json json, last_user_message_at datetime(3))`);
      await connection.query(`CREATE TABLE weacon_chat_message_queue (chat_id varchar(64), message_id varchar(64) PRIMARY KEY, action_id varchar(64), status varchar(24), payload_json json, last_error text)`);
      await connection.query(statements(read('module/rds/migrations/012_subagent_runs_and_user_settings.sql'))[0]);
      await applyMigration('063_chat_sharing');
      await applyMigration('077_chat_creation_links_and_group_completion');
      await connection.query('ALTER TABLE weacon_users ADD COLUMN avatar varchar(255)');
      await execute("INSERT INTO weacon_tasks VALUES ('task', 'device', 'ready', 'ready', 'task', NULL)");
      await execute("INSERT INTO weacon_task_chats (chat_id, task_id, owner_sso_id, provider, chat_kind, title) VALUES ('main','task',?,'codex','task-chat','Main')", [admin.ssoId]);
      const rds = { queryWeaconRows: query, queryOneWeaconRow: tx.queryOne, executeWeacon: execute, withWeaconTransaction: transaction };
      const config = (await service.operateAgentConfig(admin, { operation: 'create', scope: 'team', teamId: 1,
        name: 'Team agent conversation', requestId: 'create-chat-target', defaultProvider: 'pi' })).agent;
      let selectedTeam = 1, insertFailure = false;
      const wokenMainChats = [];
      const fixture = groupInitializationLoader({
        'module/rds': rds, 'module/rds/index': rds,
        'module/rds/schema': { agentChatSchemaAvailable: async () => true, ensureChatMessageQueueSchema: async () => {},
          chatCreationLinksSchemaAvailable: async () => true },
        'module/auth/user-settings': { getSelectedTeamId: async () => selectedTeam },
        'module/auth/users': { getUserBySsoId: async () => ({ sso_id: admin.ssoId, email: admin.email, username: admin.username }) },
        'module/agents/registry': { dispatchAction: async () => ({ ok: true, body: { result: { agentChat: 1,
          providers: { pi: { available: true }, codex: { available: true } } } } }) },
        'module/tasks/registry': { createChat: async (row, transaction) => {
          await transaction.execute(`INSERT INTO weacon_task_chats (chat_id, task_id, owner_sso_id, provider, chat_kind, title, parent_chat_id, settings_json)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)`, [row.chatId, row.taskId, row.ownerSsoId, row.provider, row.chatKind, row.title, row.parentChatId ?? null, JSON.stringify(row.settings ?? {})]);
        } },
        'module/tasks/app-server': { chatSettings: (value) => value ?? {} },
        'module/tasks/resources': { resolveReadyResources: async () => [] },
        'module/tasks/create-task-chat': { recordTaskChatCreation: async () => {} },
        'module/tasks/subagent-inject': { drainMainChat: async (chatId) => { wokenMainChats.push(chatId); } },
        'module/tasks/chat-message-queue': {
          drainChatMessageQueue: async () => {},
          enqueueChatMessageInTransaction: async (transaction, item) => {
            if (insertFailure) throw new Error('injected queue write failure');
            await transaction.execute("INSERT INTO weacon_chat_message_queue (chat_id, message_id, action_id, status, payload_json) VALUES (?, ?, ?, 'queued', ?)",
              [item.chat.chat_id, item.messageId, item.actionId, JSON.stringify(item.payload)]);
          },
        },
      });
      const chats = fixture('module/tasks/agent-chats.ts');
      const dispatch = fixture('module/tasks/agent-chat-dispatch.ts');
      const target = { scope: 'team', teamId: 1, agentId: config.id };
      const create = { actor: admin, taskId: 'task', devboxId: 'device', target, requestId: 'direct-1' };
      const opened = await chats.createDirectAgentChat(create);
      assert.equal(opened.provider, 'pi');
      assert.deepEqual(await chats.createDirectAgentChat(create), opened);
      await assert.rejects(chats.createDirectAgentChat({ ...create, title: 'different' }), /已用于/);
      assert.deepEqual((await chats.listAgentChatTargets(observer)).agents, []);
      assert.equal((await chats.listAgentChatTargets(admin)).agents.find((item) => item.agentId === config.id).defaultProvider, 'pi');
      assert.match((await chats.prepareBoundAgentTurn({ chat_id: opened.chatId, task_id: 'task' }, admin.ssoId, 'hello')).text, /agent-runtime\/chats/);
      const token = `@agent:team:1:${config.id}`;
      const send = { actor: admin, messageId: 'message-1', text: `${token} review`,
        chat: { chat_id: 'main', task_id: 'task', owner_sso_id: admin.ssoId, provider: 'codex', chat_kind: 'task-chat' },
        task: { agent_id: 'device', task_id: 'task', worktree_status: 'ready', status: 'ready', repos: [] },
        mentions: [{ kind: 'agent', agentConfigId: config.id, agentScope: 'team', teamId: 1, token }],
        selectedTeam: true, resourceIds: [], observedPauseId: 'stop-before-send' };
      const setPause = (pauseId) => execute("UPDATE weacon_task_chats SET settings_json = ? WHERE chat_id = 'main'",
        [JSON.stringify({ subagentInjectionPauseId: pauseId, model: 'keep-model' })]);
      const readSettings = async () => {
        const row = await tx.queryOne("SELECT settings_json FROM weacon_task_chats WHERE chat_id = 'main'");
        return typeof row.settings_json === 'string' ? JSON.parse(row.settings_json) : row.settings_json;
      };
      await setPause(send.observedPauseId);
      insertFailure = true;
      await assert.rejects(dispatch.dispatchAgentMentionMessage(send), /injected queue write failure/);
      assert.deepEqual(await chats.listAgentChatChildren('main'), []);
      assert.equal((await readSettings()).subagentInjectionPauseId, send.observedPauseId);
      assert.deepEqual(wokenMainChats, []);
      assert.equal(Number((await tx.queryOne("SELECT COUNT(*) count FROM weacon_task_chats WHERE parent_chat_id = 'main'")).count), 0);
      assert.deepEqual(await query("SELECT target_chat_id FROM weacon_chat_creation_links WHERE source_chat_id = 'main'"), []);
      insertFailure = false;
      const children = await dispatch.dispatchAgentMentionMessage(send);
      assert.equal(children.length, 1);
      assert.equal(children[0].provider, 'pi');
      assert.deepEqual(await readSettings(), { model: 'keep-model' });
      assert.deepEqual(wokenMainChats, ['main']);
      await setPause('later-stop');
      assert.deepEqual(await dispatch.dispatchAgentMentionMessage({ ...send, observedPauseId: 'later-stop' }), children);
      assert.equal((await readSettings()).subagentInjectionPauseId, 'later-stop');
      assert.deepEqual(wokenMainChats, ['main']);
      const cards = await chats.listAgentChatChildren('main');
      assert.equal(cards[0].messageId, 'message-1');
      assert.equal(cards[0].status, 'queued');
      assert.equal(cards[0].chatId, children[0].chatId);
      assert.deepEqual(await query("SELECT target_chat_id, creation_kind, source_message_id FROM weacon_chat_creation_links WHERE source_chat_id = 'main'"), [
        { target_chat_id: children[0].chatId, creation_kind: 'agent_mention', source_message_id: 'message-1' },
      ]);
      await dispatch.dispatchAgentMentionMessage({ ...send, messageId: 'older-queued-message' });
      assert.equal((await readSettings()).subagentInjectionPauseId, 'later-stop');
      selectedTeam = 2;
      await assert.rejects(dispatch.dispatchAgentMentionMessage({ ...send, messageId: 'message-2' }), /当前团队/);
      const updated = (await service.operateAgentConfig(admin, { operation: 'update', scope: 'team', teamId: 1, id: config.id,
        expectedVersion: config.version, defaultProvider: 'codex' })).agent;
      assert.equal(updated.defaultProvider, 'codex');
      assert.equal((await tx.queryOne('SELECT provider FROM weacon_task_chats WHERE chat_id = ?', [opened.chatId])).provider, 'pi');
    });
    await t.test('old Platform Chat and Task deletes cascade creation links', async () => {
      await execute(`INSERT INTO weacon_task_chats (chat_id, task_id) VALUES
        ('legacy-source', 'legacy-source-task'), ('legacy-child', 'legacy-child-task'),
        ('legacy-target', 'legacy-bulk-task'), ('unrelated-source', 'unrelated-task'), ('unrelated-target', 'unrelated-task')`);
      await execute(`INSERT INTO weacon_chat_creation_links (source_chat_id, target_chat_id, creation_kind) VALUES
        ('legacy-source', 'legacy-child', 'cli_create'), ('legacy-child', 'legacy-target', 'cli_create'),
        ('unrelated-source', 'unrelated-target', 'cli_create')`);
      const targets = async () => (await query(`SELECT target_chat_id FROM weacon_chat_creation_links
        WHERE creation_kind = 'cli_create' ORDER BY target_chat_id`)).map(row => row.target_chat_id);

      await assert.rejects(transaction(async (tx) => {
        await tx.execute('DELETE FROM weacon_task_chats WHERE chat_id = ?', ['legacy-source']);
        assert.deepEqual(await targets(), ['legacy-target', 'unrelated-target']);
        throw new Error('rollback the old writer');
      }), /rollback the old writer/);
      assert.deepEqual(await targets(), ['legacy-child', 'legacy-target', 'unrelated-target']);

      await execute('DELETE FROM weacon_task_chats WHERE chat_id = ?', ['legacy-source']);
      assert.deepEqual(await targets(), ['legacy-target', 'unrelated-target']);
      await execute('DELETE FROM weacon_task_chats WHERE task_id = ?', ['legacy-bulk-task']);
      assert.deepEqual(await targets(), ['unrelated-target']);
    });
    await t.test('Agent history lists only discoverable conversations with the exact config binding', async () => {
      await connection.query('CREATE TABLE weacon_agents (agent_id varchar(64) PRIMARY KEY, owner_sso_id varchar(128))');
      await connection.query('CREATE TABLE weacon_requirements (id bigint unsigned PRIMARY KEY, team_id bigint unsigned, deleted_at datetime(3) NULL)');
      await connection.query('ALTER TABLE weacon_teams ADD COLUMN created_by varchar(128)');
      await connection.query('ALTER TABLE weacon_tasks ADD COLUMN requirement_id bigint unsigned, ADD COLUMN name varchar(128), ADD COLUMN repos JSON');
      await applyMigration('002_chat_collaboration');
      const sharingMigration = read('module/rds/migrations/037_devbox_team_shares.sql');
      await connection.query(statements(sharingMigration)[0]);
      await execute('INSERT INTO weacon_schema_migrations (version, checksum) VALUES (?, ?)', ['037', createHash('sha256').update(sharingMigration).digest('hex')]);

      const personalConfig = (await get(admin, 'personal')).agent;
      const teamConfig = (await get(admin, 'team')).agent;
      await execute("INSERT INTO weacon_users (sso_id, name, username, email) VALUES (?, 'Other', '', ?), ('outsider-legacy', 'Other', '', 'OTHER@example.com')", [outsider.ssoId, outsider.email]);
      await execute("INSERT INTO weacon_agents VALUES ('owner-box', ?), ('third-party-box', 'third-party'), ('shared-box', 'third-party')", [admin.ssoId]);
      await execute("INSERT INTO weacon_devbox_team_shares (agent_id, team_id, created_by) VALUES ('shared-box', 1, ?)", [admin.ssoId]);
      await execute("INSERT INTO weacon_requirements VALUES (1, 1, NULL), (2, 1, CURRENT_TIMESTAMP), (3, 2, NULL)");
      await execute(`INSERT INTO weacon_tasks (task_id, agent_id, requirement_id, name, repos) VALUES
        ('owner-task', 'owner-box', NULL, 'Owner task', '[]'),
        ('third-party-task', 'third-party-box', NULL, 'Other task', '[]'),
        ('shared-box-task', 'shared-box', NULL, 'Shared task', '[]'),
        ('requirement-task', 'third-party-box', 1, 'Requirement task', '[{"name":"repo","branch":"main"}]'),
        ('deleted-requirement-task', 'third-party-box', 2, 'Deleted requirement task', '[]'),
        ('other-team-task', 'third-party-box', 3, 'Other team task', '[]')`);

      async function insertChat(id, task, owner, config, { source = 'direct', parent = null, deleted = false, kind = 'agent-chat', missing = false } = {}) {
        if (!missing) {
          await execute('INSERT INTO weacon_task_chats (chat_id, task_id, owner_sso_id, session_id, chat_kind, title, provider) VALUES (?, ?, ?, ?, ?, ?, ?)',
            [id, task, owner, source === 'direct' ? null : `session-${id}`, kind, id, 'codex']);
        }
        if (config) {
          await execute(`INSERT INTO weacon_agent_chat_refs
            (chat_id, task_id, agent_config_id, agent_legacy_id, agent_scope, agent_team_id, agent_name, agent_revision_at_create,
             source, main_chat_id, initiator_sso_id, request_key, input_hash, created_at, chat_deleted_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '2026-01-01 00:00:00', IF(?, CURRENT_TIMESTAMP, NULL))`,
            [id, task, config.globalId, config.id, config.scope, config.teamId ?? null, config.name, config.revision,
              source, parent, owner, createHash('sha256').update(id).digest('hex'), 'b'.repeat(64), deleted]);
        }
      }

      await insertChat('owner-chat', 'owner-task', admin.ssoId, personalConfig);
      await insertChat('legacy-owned-chat', 'third-party-task', 'outsider-legacy', personalConfig, { source: 'fork' });
      await insertChat('parent', 'owner-task', admin.ssoId, null, { kind: 'task-chat' });
      await execute(`INSERT INTO weacon_chat_collaborations
        (chat_id, source_chat_id, source_task_id, source_owner_sso_id, target_owner_sso_id, prompt)
        VALUES ('parent', 'source', 'third-party-task', 'outsider-legacy', ?, 'private prompt')`, [admin.ssoId]);
      await insertChat('mentioned-child', 'owner-task', admin.ssoId, personalConfig, { source: 'mention', parent: 'parent' });
      await insertChat('deleted-chat', 'owner-task', admin.ssoId, personalConfig, { deleted: true });
      await insertChat('missing-chat', 'owner-task', admin.ssoId, personalConfig, { missing: true });
      await insertChat('unbound-agent-chat', 'owner-task', admin.ssoId, null);
      await insertChat('requirement-chat', 'requirement-task', 'third-party', teamConfig, { source: 'fork' });
      await insertChat('other-team-chat', 'other-team-task', 'third-party', teamConfig);
      await insertChat('deleted-requirement-chat', 'deleted-requirement-task', 'third-party', teamConfig);
      await insertChat('shared-box-chat', 'shared-box-task', 'third-party', teamConfig);
      await insertChat('private-team-config-chat', 'third-party-task', 'third-party', teamConfig);

      const personal = { type: 'personal' };
      const team = { type: 'team', teamId: 1 };
      assert.deepEqual((await listAgentChats(admin, personal, 7)).map(({ chatId }) => chatId), ['owner-chat', 'mentioned-child']);
      assert.deepEqual((await listAgentChats(outsider, personal, 7)).map(({ chatId }) => chatId), ['mentioned-child', 'legacy-owned-chat']);
      assert.deepEqual((await listAgentChats(admin, team, 7)).map(({ chatId }) => chatId), ['shared-box-chat', 'requirement-chat', 'other-team-chat']);
      assert.deepEqual(await listAgentChats(observer, team, 7), [{
        chatId: 'requirement-chat', sessionId: 'session-requirement-chat', taskId: 'requirement-task', taskName: 'Requirement task',
        ownerId: 'third-party', ownerName: 'third-party', ownerAvatar: null, provider: 'codex', title: 'requirement-chat', repos: ['repo'],
      }]);
      await assert.rejects(listAgentChats(outsider, team, 7), { code: 'TEAM_NOT_FOUND' });
      await assert.rejects(listAgentChats(admin, { type: 'team', teamId: 2 }, 7), { code: 'AGENT_NOT_FOUND' });
      await execute('DELETE FROM weacon_chat_collaborations WHERE chat_id = ?', ['parent']);
      assert.deepEqual((await listAgentChats(outsider, personal, 7)).map(({ chatId }) => chatId), ['legacy-owned-chat']);
    });
    await t.test('local Agent Chat binding fences device ownership and keeps native chat discovery personal', async () => {
      await applyMigration('068_local_terminal_chats');
      await connection.query('ALTER TABLE weacon_tasks ADD COLUMN owner_sso_id varchar(128)');
      await connection.query(`CREATE TABLE weacon_devbox_keys (
        id int AUTO_INCREMENT PRIMARY KEY, agent_id varchar(64), key_value varchar(80), owner_sso_id varchar(128), consumed_at datetime(3))`);
      await execute("INSERT INTO weacon_devbox_keys (agent_id, key_value, owner_sso_id, consumed_at) VALUES ('owner-box', 'consumed', ?, '2026-01-01')", [admin.ssoId]);
      await execute(`INSERT INTO weacon_tasks (task_id, agent_id, owner_sso_id, workspace_kind, requirement_id, name, repos)
        VALUES ('local-task', 'owner-box', ?, 'local', 1, 'main', '[]')`, [admin.ssoId]);
      await execute(`INSERT INTO weacon_task_chats (chat_id, task_id, owner_sso_id, session_id, chat_kind, title, provider)
        VALUES ('local-chat', 'local-task', ?, 'native-session', 'local-chat', 'native title', 'codex')`, [admin.ssoId]);
      const locatorId = 'a'.repeat(64);
      const bindingGeneration = 'b'.repeat(64);
      await execute(`INSERT INTO weacon_local_task_bindings (task_id, folder_id, branch_kind, branch_name, branch_identity, branch_key)
        VALUES ('local-task', 'local-folder', 'branch', 'main', 'main', ?)`, ['c'.repeat(64)]);
      await execute(`INSERT INTO weacon_local_chat_bindings (chat_id, task_id, folder_id, owner_sso_id, agent_id, provider,
          provider_home_key, native_session_id, session_key, locator_id, initial_cwd, latest_cwd, initial_branch, latest_branch, binding_generation)
        VALUES ('local-chat', 'local-task', 'local-folder', ?, 'owner-box', 'codex',
          'home', 'native-session', ?, ?, '/repo', '/repo', 'main', 'main', ?)`,
      [admin.ssoId, 'd'.repeat(64), locatorId, bindingGeneration]);

      const fixture = groupInitializationLoader({
        'module/rds': { queryWeaconRows: query, queryOneWeaconRow: tx.queryOne, executeWeacon: execute, withWeaconTransaction: transaction },
        'module/rds/index': { queryOneWeaconRow: tx.queryOne },
        'module/auth/user-settings': { getSelectedTeamId: () => assert.fail('local binding must not consult the selected team') },
        'module/agents/registry': {}, 'module/tasks/registry': {},
      });
      const { bindLocalAgentConversation, parseLocalAgentBindingRequest } = fixture('module/local-chats/agent-binding.ts');
      const [selected, different] = await Promise.all([get(admin, 'team'), get(admin, 'personal')]);
      const config = selected.agent;
      const identity = { agentId: 'owner-box', ownerSsoId: admin.ssoId, bindingKey: 'consumed', bindingGeneration };
      const input = parseLocalAgentBindingRequest({ agentId: identity.agentId, locatorId, chatId: 'local-chat',
        agentRef: { scope: 'team', teamId: 1, agentId: config.id }, configId: config.globalId, revision: config.revision - 1 });
      assert.throws(() => parseLocalAgentBindingRequest({ ...input, sessionId: 'forged' }), /无效/);
      await assert.rejects(bindLocalAgentConversation({ ...input, locatorId: 'f'.repeat(64) }, identity), { code: 'LOCAL_CHAT_NOT_REGISTERED' });
      await assert.rejects(bindLocalAgentConversation({ ...input, configId: different.agent.globalId }, identity), { code: 'LOCAL_AGENT_CONFIG_CHANGED' });
      await assert.rejects(bindLocalAgentConversation({ ...input, revision: config.revision + 1 }, identity), { code: 'LOCAL_AGENT_CONFIG_CHANGED' });
      await assert.rejects(bindLocalAgentConversation(input, { ...identity, bindingKey: 'revoked' }), { code: 'LOCAL_CHAT_BINDING_CHANGED' });
      observedQueries = [];
      let receipt;
      try {
        receipt = await bindLocalAgentConversation(input, identity);
        const configRead = observedQueries.find((sql) => sql.includes('FROM weacon_agent_configs config'));
        assert.ok(configRead);
        assert.doesNotMatch(configRead, /config\.\*|agents_md|\bskills\b/);
      } finally { observedQueries = undefined; }
      assert.equal(receipt.taskId, 'local-task');
      assert.equal(receipt.chatId, 'local-chat');
      assert.match(receipt.chatUrl, /\/tasks\?task=local-task&chat=local-chat$/);
      assert.deepEqual(await bindLocalAgentConversation({ ...input, revision: config.revision }, identity), receipt);
      const ref = await tx.queryOne("SELECT source, agent_revision_at_create FROM weacon_agent_chat_refs WHERE chat_id = 'local-chat'");
      assert.equal(ref.source, 'local');
      assert.equal(Number(ref.agent_revision_at_create), input.revision);
      assert.equal((await tx.queryOne("SELECT chat_kind FROM weacon_task_chats WHERE chat_id = 'local-chat'")).chat_kind, 'local-chat');
      await assert.rejects(bindLocalAgentConversation({ ...input, agentRef: { scope: 'personal', agentId: different.agent.id },
        configId: different.agent.globalId, revision: different.agent.revision }, identity), { code: 'LOCAL_AGENT_BINDING_CONFLICT' });

      const team = { type: 'team', teamId: 1 };
      const isLocal = (chat) => chat.chatId === 'local-chat';
      assert.equal((await listAgentChats(admin, team, config.id)).some(isLocal), true);
      assert.equal((await listAgentChats(observer, team, config.id)).some(isLocal), false);
      await execute("UPDATE weacon_local_task_bindings SET hidden_at = CURRENT_TIMESTAMP WHERE task_id = 'local-task'");
      assert.equal((await listAgentChats(admin, team, config.id)).some(isLocal), false);
      await assert.rejects(bindLocalAgentConversation(input, identity), { code: 'LOCAL_CHAT_NOT_REGISTERED' });
      await execute("UPDATE weacon_local_task_bindings SET hidden_at = NULL WHERE task_id = 'local-task'");
      await execute("UPDATE weacon_local_chat_bindings SET hidden_at = CURRENT_TIMESTAMP WHERE chat_id = 'local-chat'");
      assert.equal((await listAgentChats(admin, team, config.id)).some(isLocal), false);
    });
    await t.test('local Agent launch receipt is durable, owner-only and converges with native registration', async () => {
      const fixture = groupInitializationLoader({
        'module/rds': { queryWeaconRows: query, queryOneWeaconRow: tx.queryOne, executeWeacon: execute, withWeaconTransaction: transaction },
        'module/rds/index': { queryOneWeaconRow: tx.queryOne },
        'module/auth/user-settings': { getSelectedTeamId: () => assert.fail('local binding must not consult the selected team') },
        'module/agents/registry': {}, 'module/tasks/registry': { beginChatTitleGeneration: async () => false },
        'module/tasks/chat-title': {}, 'module/tasks/bus': { publishChatEvent() {} }, 'module/local-chats/notifications': { notifyLocalCompletion() {} },
        'module/teams/http': { teamActorIds: (actor) => [actor.email, actor.ssoId].filter(Boolean) },
      });
      const { identityKey, parseLocalChatEvent, LOCAL_CHAT_EVENT_PROVIDERS } = fixture('module/local-chats/protocol.ts');
      const { operateLocalAgentActivation, parseLocalAgentActivation } = fixture('module/local-chats/agent-activations.ts');
      const { bindLocalAgentConversation } = fixture('module/local-chats/agent-binding.ts');
      const { upsertLocalChat } = fixture('module/local-chats/index.ts');
      const { listAgentConversationItems } = fixture('module/tasks/list-agent-chats.ts');
      const owner = { type: 'team', teamId: 1 };
      const { agent: config } = await get(admin, 'team');
      const { agent: personal } = await get(admin, 'personal');
      const identity = { agentId: 'owner-box', ownerSsoId: admin.ssoId, bindingKey: 'consumed', bindingGeneration: identityKey('consumed') };
      const run = (input, as = identity) => operateLocalAgentActivation(parseLocalAgentActivation({ agentId: identity.agentId, ...input }), as);
      const native = (name, provider = 'codex') => ({ provider, providerHomeKey: identityKey('home', provider),
        nativeSessionId: `native-${name}`, locatorId: identityKey('locator', name) });
      const prepare = (requestId, attributes = native(requestId)) => ({ operation: 'prepare', requestId,
        agentRef: { scope: 'team', teamId: 1, agentId: config.id }, configId: config.globalId, revision: config.revision, ...attributes });
      const event = (attributes, rest = {}) => ({ protocolVersion: 1, eventId: randomUUID(), agentId: identity.agentId,
        provider: attributes.provider, providerHomeKey: attributes.providerHomeKey, locatorId: attributes.locatorId,
        sessionId: attributes.nativeSessionId, cwd: '/agent-local-tests', branchName: 'default', branchKind: 'non_git',
        eventType: 'prompt', sequence: 1, observedAt: new Date().toISOString(), runtimeState: 'running', ...rest });
      await assert.rejects(run(prepare('old-schema')), { code: 'LOCAL_AGENT_ACTIVATION_SCHEMA_REQUIRED' });
      assert.ok((await listAgentConversationItems(admin, owner, config.id)).every((item) => item.chatId));
      await applyMigration('076_local_agent_activations');
      await connection.query('ALTER TABLE weacon_tasks ADD COLUMN branch_name varchar(255), ADD COLUMN setup_status varchar(32), ADD COLUMN setup_blocking tinyint');
      await connection.query('ALTER TABLE weacon_task_chats ADD COLUMN status varchar(32)');

      const request = prepare('explicit-first');
      const pending = await run(request);
      assert.equal(pending.state, 'pending_native');
      assert.deepEqual(await run(request), pending);
      assert.deepEqual(await run({ operation: 'status', activationId: pending.activationId }), pending);
      assert.deepEqual(await run({ ...request, requestId: 'duplicate' }), pending);
      await assert.rejects(run({ ...request, configId: personal.globalId, agentRef: { scope: 'personal', agentId: personal.id } }),
        { code: 'LOCAL_AGENT_REQUEST_CONFLICT' });
      await assert.rejects(run({ ...request, requestId: 'other-target', configId: personal.globalId, agentRef: { scope: 'personal', agentId: personal.id } }),
        { code: 'LOCAL_AGENT_SESSION_CONFLICT' });
      assert.equal((await listAgentConversationItems(admin, owner, config.id)).find((entry) => entry.activationId === pending.activationId).chatId, null);
      assert.ok(!(await listAgentConversationItems(observer, owner, config.id)).some((entry) => entry.activationId === pending.activationId));
      assert.ok((await listAgentChats(admin, owner, config.id)).every((entry) => entry.chatId));
      const attach = { operation: 'attach', requestId: request.requestId, event: event(request) };
      await assert.rejects(run({ ...attach, event: event(native('wrong-session')) }), { code: 'LOCAL_AGENT_SESSION_MISMATCH' });
      const attached = await run(attach);
      assert.equal(attached.state, 'attached');
      assert.equal(attached.activationId, pending.activationId);
      assert.ok(attached.folderId);
      assert.deepEqual(await run(attach), attached);
      assert.equal((await upsertLocalChat(parseLocalChatEvent(attach.event), identity)).chatId, attached.chatId);
      assert.equal((await listAgentConversationItems(admin, owner, config.id)).find((entry) => entry.activationId === attached.activationId).chatId, attached.chatId);
      assert.ok(!(await listAgentConversationItems(observer, owner, config.id)).some((entry) => entry.activationId === attached.activationId));

      const ordinaryRequest = prepare('ordinary-first');
      const ordinary = await upsertLocalChat(parseLocalChatEvent(event(ordinaryRequest)), identity);
      const claimed = await run(ordinaryRequest);
      assert.equal(claimed.state, 'attached');
      assert.equal(claimed.chatId, ordinary.chatId);
      await execute('UPDATE weacon_local_chat_bindings SET hidden_at = CURRENT_TIMESTAMP WHERE chat_id = ?', [ordinary.chatId]);
      assert.equal((await run({ operation: 'status', requestId: ordinaryRequest.requestId })).code, 'LOCAL_AGENT_CHAT_HIDDEN');
      assert.equal((await run({ ...ordinaryRequest, requestId: 'hidden-restart', chatId: ordinary.chatId })).code, 'LOCAL_AGENT_CHAT_HIDDEN');
      assert.ok(!(await listAgentConversationItems(admin, owner, config.id)).some((entry) => entry.activationId === claimed.activationId));

      const mixed = prepare('legacy-bind-after-prepare');
      const mixedPending = await run(mixed);
      const legacyNative = await upsertLocalChat(parseLocalChatEvent(event(mixed)), identity);
      const legacyBind = { agentId: identity.agentId, chatId: legacyNative.chatId, locatorId: mixed.locatorId,
        agentRef: mixed.agentRef, configId: mixed.configId, revision: mixed.revision };
      await assert.rejects(bindLocalAgentConversation({ ...legacyBind, agentRef: { scope: 'personal', agentId: personal.id },
        configId: personal.globalId, revision: personal.revision }, identity), { code: 'LOCAL_AGENT_BINDING_CONFLICT' });
      await bindLocalAgentConversation(legacyBind, identity);
      const mixedAttached = await run({ operation: 'status', requestId: mixed.requestId });
      assert.equal(mixedAttached.activationId, mixedPending.activationId);
      assert.equal(mixedAttached.state, 'attached');
      assert.equal(mixedAttached.chatId, legacyNative.chatId);
      assert.equal((await listAgentConversationItems(admin, owner, config.id)).filter((entry) => entry.activationId === mixedPending.activationId).length, 1);

      for (const provider of ['dsh', 'antigravity']) {
        const extended = prepare(`${provider}-local`, native(`${provider}-local`, provider));
        const extendedEvent = parseLocalChatEvent(event(extended), LOCAL_CHAT_EVENT_PROVIDERS);
        await assert.rejects(upsertLocalChat(extendedEvent, identity), { code: 'LOCAL_AGENT_ACTIVATION_REQUIRED' });
        await run(extended);
        const activated = await run({ operation: 'attach', requestId: extended.requestId, event: extendedEvent });
        assert.equal((await upsertLocalChat({ ...extendedEvent, eventId: randomUUID(), sequence: 2 }, identity)).chatId, activated.chatId);
      }
      const terminal = await run(prepare('fail-record'));
      assert.equal((await run({ operation: 'fail', requestId: terminal.requestId, code: 'LOCAL_AGENT_HISTORY_UNAVAILABLE' })).state, 'failed');
      assert.equal((await listAgentConversationItems(admin, owner, config.id)).find((entry) => entry.activationId === terminal.activationId).registration, 'failed');

      const archived = await run(prepare('team-archived'));
      await execute('UPDATE weacon_teams SET archived_at = CURRENT_TIMESTAMP WHERE id = 1');
      const archivedStatus = await run({ operation: 'status', requestId: archived.requestId });
      assert.equal(archivedStatus.state, 'failed');
      assert.equal(archivedStatus.code, 'LOCAL_AGENT_ACCESS_REVOKED');
      assert.equal((await tx.queryOne('SELECT state FROM weacon_local_agent_activations WHERE activation_id = ?', [archived.activationId])).state, 'failed');
      await execute('UPDATE weacon_teams SET archived_at = NULL WHERE id = 1');

      const stale = await run(prepare('stale-generation'));
      await execute("INSERT INTO weacon_devbox_keys (agent_id, key_value, owner_sso_id, consumed_at) VALUES ('owner-box', 'new-key', ?, CURRENT_TIMESTAMP)", [admin.ssoId]);
      await assert.rejects(run({ operation: 'status', requestId: stale.requestId }), { code: 'LOCAL_CHAT_BINDING_CHANGED' });
      assert.ok(!(await listAgentConversationItems(admin, owner, config.id)).some((entry) => entry.activationId === stale.activationId));
    });
    await t.test('CLI Agent chat appears in the drawer and preserves its source, receipt, and runtime assets', async () => {
      await connection.query(statements(read('module/rds/migrations/065_bot_context_group_environment.sql'))[0]);
      const botConversations = statements(read('module/rds/migrations/020_user_bots.sql'))
        .find((sql) => sql.startsWith('CREATE TABLE IF NOT EXISTS `weacon_user_bot_conversations`'));
      await connection.query(botConversations);
      await execute(`INSERT INTO weacon_tasks (task_id, agent_id, owner_sso_id, status, worktree_status, workspace_kind, name, repos)
        VALUES ('cli-source-task', 'owner-box', ?, 'ready', 'ready', 'task', 'CLI source', '[]'),
               ('cli-target-task', 'shared-box', ?, 'ready', 'ready', 'task', 'CLI target', '[]')`, [admin.ssoId, admin.ssoId]);
      await execute(`INSERT INTO weacon_task_chats (chat_id, task_id, owner_sso_id, provider, chat_kind, title)
        VALUES ('cli-source-chat', 'cli-source-task', ?, 'codex', 'task-chat', 'CLI source')`, [admin.ssoId]);
      await execute(`INSERT INTO weacon_chat_message_attributions (chat_id, message_id, actor_sso_id, source, action_id, payload_hash)
        VALUES ('cli-source-chat', 'source-message', ?, 'web', 'source-action', ?)`, [admin.ssoId, 'a'.repeat(64)]);

      const assets = [{ path: 'assets/reference.bin', encoding: 'base64', content: 'AAE=' }];
      const config = (await service.operateAgentConfig(admin, { operation: 'create', scope: 'team', teamId: 2,
        name: 'CLI review Agent', requestId: 'cli-agent-config', defaultProvider: 'pi', agentsMd: 'Review files', files: assets })).agent;
      const rds = { queryWeaconRows: query, queryOneWeaconRow: tx.queryOne, executeWeacon: execute, withWeaconTransaction: transaction };
      const { devboxUsePredicate } = load('module/agents/access.ts');
      const findTask = (ownerId, taskId) => tx.queryOne('SELECT * FROM weacon_tasks WHERE owner_sso_id = ? AND task_id = ?', [ownerId, taskId]);
      const fixture = groupInitializationLoader({
        'module/rds': rds, 'module/rds/index': rds,
        'module/agents/access': { devboxUsePredicate,
          requireDevboxUse: async (id, actor) => { assert.equal(id, 'shared-box'); assert.equal(actor.ssoId, admin.ssoId); } },
        'module/analytics/events': { analyticsEventId: () => randomUUID(), recordAnalyticsBestEffort: async () => {} },
        'module/auth/user-settings': { getSelectedTeamId: async () => 1 },
        'module/auth/users': { getUserBySsoId: (id) => tx.queryOne('SELECT * FROM weacon_users WHERE sso_id = ?', [id]) },
        'module/agents/registry': { dispatchAction: async (id, action) => {
          assert.equal(id, 'shared-box');
          assert.equal(action.type, 'aiagent-capabilities');
          return { ok: true, body: { ok: true, result: { agentChat: 1, providers: { pi: { available: true } } } } };
        } },
        'module/tasks/registry': {
          getTaskForViewer: findTask, getTaskForChatOwner: findTask,
          getChatById: (id) => tx.queryOne('SELECT * FROM weacon_task_chats WHERE chat_id = ?', [id]),
          getChat: (ownerId, id) => tx.queryOne('SELECT * FROM weacon_task_chats WHERE owner_sso_id = ? AND chat_id = ?', [ownerId, id]),
          createChat: (row, trx) => trx.execute(`INSERT INTO weacon_task_chats (chat_id, task_id, owner_sso_id, provider, chat_kind, title)
            VALUES (?, ?, ?, ?, ?, ?)`, [row.chatId, row.taskId, row.ownerSsoId, row.provider, row.chatKind, row.title]),
        },
        'module/teams/http': { teamActorIds: (actor) => [actor.email, actor.ssoId].filter(Boolean) },
      });
      const { executeChatCreation, validateChatCreationRequest } = fixture('module/tasks/chat-cli-creation.ts');
      const { prepareBoundAgentTurn } = fixture('module/tasks/agent-chats.ts');
      const { listAgentConversationItems } = fixture('module/tasks/list-agent-chats.ts');
      const run = (input) => executeChatCreation(validateChatCreationRequest({ agentId: 'owner-box', ...input }), admin);
      const agentRef = { scope: 'team', teamId: 2, agentId: config.id };
      const requestId = randomUUID();
      const sourceTurn = { taskId: 'cli-source-task', chatId: 'cli-source-chat', provider: 'codex',
        actionId: 'source-action', messageId: 'source-message' };
      const request = { operation: 'create', taskId: 'cli-target-task', agentRef, requestId, sourceTurn };
      const created = (await run(request)).body;
      assert.equal(created.provider, 'pi');
      assert.equal((await run(request)).body.chatId, created.chatId);
      assert.equal((await run({ operation: 'create-receipt', requestId, sourceTurn })).body.chatId, created.chatId);
      const owner = { type: 'team', teamId: 2 };
      const listed = await listAgentConversationItems(admin, owner, config.id, true);
      assert.deepEqual(listed.map(({ chatId, sessionId, taskId, title }) => ({ chatId, sessionId, taskId, title })), [
        { chatId: created.chatId, sessionId: null, taskId: 'cli-target-task', title: config.name },
      ]);
      const link = await tx.queryOne(`SELECT source_chat_id, source_message_id, creation_kind, request_key
        FROM weacon_chat_creation_links WHERE target_chat_id = ?`, [created.chatId]);
      assert.deepEqual(link, { source_chat_id: 'cli-source-chat', source_message_id: 'source-message', creation_kind: 'cli_create',
        request_key: createHash('sha256').update(`${admin.ssoId}\0${requestId}`).digest('hex') });
      const firstTurn = await prepareBoundAgentTurn({ chat_id: created.chatId, task_id: 'cli-target-task' }, admin.ssoId, 'Review');
      assert.equal(firstTurn.runtime.agentConfigId, config.globalId);
      assert.equal(firstTurn.runtime.agentsMd, 'Review files');
      assert.deepEqual(firstTurn.runtime.files, assets);
      await service.operateAgentConfig(admin, { operation: 'update', scope: 'team', teamId: 2, id: config.id,
        expectedVersion: config.version, agentsMd: 'Review the latest configuration', files: [] });
      const latestTurn = await prepareBoundAgentTurn({ chat_id: created.chatId, task_id: 'cli-target-task' }, admin.ssoId, 'Review again');
      assert.equal(latestTurn.runtime.agentsMd, 'Review the latest configuration');
      assert.deepEqual(latestTurn.runtime.files, []);
      assert.equal(latestTurn.runtime.chatScoped, true);
      assert.notEqual(latestTurn.runtime.revision, firstTurn.runtime.revision);

      await execute("UPDATE weacon_task_chats SET allow_shared_continue = 1 WHERE chat_id = 'cli-source-chat'");
      await assert.rejects(run({ ...request, requestId: randomUUID() }), { status: 403 });
      await assert.rejects(run({ operation: 'create-receipt', requestId, sourceTurn }), { status: 403 });
      assert.equal((await listAgentConversationItems(admin, owner, config.id, true)).length, 1);
    });
    await t.test('share token and imports survive, revocation stops new imports, existing links remain readable', async () => {
      const imported = await registry.importUserAgentConfig('third', token, 'symlink');
      assert.equal(imported.readonly, true); assert.equal(imported.agentsMd, 'new personal prompt');
      const latest = (await get(admin, 'personal')).agent;
      await service.operateAgentConfig(admin, { operation: 'revoke-share', id: 7, expectedVersion: latest.version });
      await assert.rejects(registry.importUserAgentConfig('fourth', token, 'symlink'), { code: 'SHARE_NOT_FOUND' });
      assert.equal((await registry.resolveVisibleUserAgentConfig('third', 7)).readonly, true);
    });
    await t.test('Bot records a Team Agent Chat in a different team workspace and retains discovery ACL on replay', async (t) => {
      const originMigration = read('module/rds/migrations/065_bot_context_group_environment.sql');
      await execute('INSERT INTO weacon_schema_migrations (version, checksum) VALUES (?, ?)', ['065', createHash('sha256').update(originMigration).digest('hex')]);
      await connection.query('ALTER TABLE weacon_task_chats ADD COLUMN created_at datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3)');
      await connection.query('ALTER TABLE weacon_requirements ADD COLUMN feishu_chat_id varchar(128)');
      const groupWorktrees = statements(read('module/rds/migrations/020_user_bots.sql'))
        .find((sql) => sql.startsWith('CREATE TABLE IF NOT EXISTS `weacon_user_bot_group_worktrees`'));
      await connection.query(groupWorktrees);
      await connection.query('ALTER TABLE weacon_user_bot_group_worktrees ADD COLUMN agent_id varchar(64), ADD COLUMN assignment_position int unsigned');
      await applyMigration('036_user_bot_quoted_messages');
      await applyMigration('040_user_bot_message_analytics');
      await connection.query(statements(read('module/rds/migrations/050_scheduled_task_trigger_identity.sql'))[1]);
      await applyMigration('053_user_bot_external_app_senders');
      await applyMigration('059_user_bot_group_initializations');
      await connection.query(statements(originMigration)[1]);

      const botId = 25;
      const agentTeamId = 1;
      const workspaceTeamId = 2;
      const requirementId = 15;
      const botOwner = { ssoId: 'bot-chat-member', email: 'bot-chat-member@example.com', username: 'Bot Chat member' };
      const collaborator = { ssoId: 'bot-chat-collaborator', email: 'bot-chat-collaborator@example.com', username: 'Bot Chat collaborator' };
      const conversationId = 'bot-agent-conversation';
      const feishuChatId = 'oc_bot_agent_chat';
      const taskId = 'bot-agent-task';
      const devboxId = 'bot-agent-device';
      const acceptedConfig = (await service.operateAgentConfig(admin, { operation: 'create', scope: 'team', teamId: agentTeamId,
        name: 'Feishu Bot Agent', requestId: 'bot-agent-chat-config', defaultProvider: 'pi' })).agent;
      for (const user of [botOwner, observer, collaborator]) await execute('INSERT INTO weacon_users (sso_id, username, email) VALUES (?, ?, ?)', [user.ssoId, user.username, user.email]);
      for (const teamId of [agentTeamId, workspaceTeamId]) {
        await execute("INSERT INTO weacon_team_members (team_id, user_id, role) VALUES (?, ?, 'member'), (?, ?, 'member')",
          [teamId, botOwner.email, teamId, collaborator.email]);
      }
      await execute('INSERT INTO weacon_agents (agent_id, owner_sso_id) VALUES (?, ?)', [devboxId, botOwner.ssoId]);
      await execute('INSERT INTO weacon_requirements (id, team_id, feishu_chat_id) VALUES (?, ?, ?)', [requirementId, workspaceTeamId, feishuChatId]);
      await execute(`INSERT INTO weacon_tasks (task_id, agent_id, owner_sso_id, status, worktree_status, workspace_kind, requirement_id, name, repos)
        VALUES (?, ?, ?, 'ready', 'ready', 'task', ?, 'Bot Agent task', '[]')`, [taskId, devboxId, botOwner.ssoId, requirementId]);
      await execute(`INSERT INTO weacon_user_bots (id, owner_sso_id, app_id, app_secret_encrypted, conversation_enabled, worktree_agent_id,
        worktree_provider, worktree_team_agent_config_id, agent_config_id, allow_group_mentions_from_others)
        VALUES (?, ?, 'cli_collection', 'fake', 1, ?, 'codex', ?, ?, 1)`, [botId, botOwner.ssoId, devboxId, acceptedConfig.id, acceptedConfig.globalId]);
      t.after(() => execute('UPDATE weacon_user_bots SET conversation_enabled = 0 WHERE id = ?', [botId]));
      await execute(`INSERT INTO weacon_user_bot_group_worktrees (bot_id, owner_sso_id, feishu_chat_id, feishu_chat_name, team_id, requirement_id, task_id, agent_id)
        VALUES (?, ?, ?, 'Bot Agent group', ?, ?, ?, ?)`, [botId, botOwner.ssoId, feishuChatId, workspaceTeamId, requirementId, taskId, devboxId]);
      await execute(`INSERT INTO weacon_user_bot_conversations (conversation_id, bot_id, owner_sso_id, feishu_chat_id, sender_open_id)
        VALUES (?, ?, ?, ?, 'ou_collection')`, [conversationId, botId, botOwner.ssoId, feishuChatId]);
      const inbound = async (messageId, convId = conversationId, sender = botOwner, openId = 'ou_collection') => (await execute(`INSERT INTO weacon_user_bot_messages
        (bot_id, conversation_id, feishu_message_id, feishu_chat_id, chat_type, sender_open_id, sender_sso_id, message_type, status)
        VALUES (?, ?, ?, ?, 'group', ?, ?, 'text', 'processing')`, [botId, convId, messageId, feishuChatId, openId, sender.ssoId])).insertId;
      const sourceMessageId = await inbound('om_bot_agent_chat');
      const { createAndBindBotChat } = load('module/user-bot-gateway/store.ts');
      const input = { chatId: 'failed-bot-chat', conversationId, taskId, ownerSsoId: botOwner.ssoId, provider: 'codex', title: null,
        incrementGeneration: true, sourceMessageId,
        agentChat: { botId, configVersion: 1, feishuChatId, devboxId, actorSsoId: botOwner.ssoId, allowCrossTeam: false, config: acceptedConfig } };

      await connection.query(`CREATE TRIGGER refuse_bot_ref BEFORE INSERT ON weacon_agent_chat_refs FOR EACH ROW
        SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'injected Bot reference failure'`);
      try { await assert.rejects(createAndBindBotChat(input), /injected Bot reference failure/); }
      finally { await connection.query('DROP TRIGGER refuse_bot_ref'); }
      assert.equal(await tx.queryOne('SELECT chat_id FROM weacon_task_chats WHERE chat_id = ?', [input.chatId]), null);
      assert.deepEqual(await tx.queryOne('SELECT current_chat_id, generation FROM weacon_user_bot_conversations WHERE conversation_id = ?', [conversationId]),
        { current_chat_id: null, generation: 0 });
      assert.equal((await tx.queryOne('SELECT target_chat_id FROM weacon_user_bot_messages WHERE id = ?', [sourceMessageId])).target_chat_id, null);

      const chatId = 'bot-native-agent-chat';
      assert.equal(await createAndBindBotChat({ ...input, chatId }), chatId);
      assert.equal(await createAndBindBotChat({ ...input, chatId: 'retry-bot-chat' }), chatId);
      assert.deepEqual(await tx.queryOne('SELECT task_id, owner_sso_id, provider, chat_kind FROM weacon_task_chats WHERE chat_id = ?', [chatId]),
        { task_id: taskId, owner_sso_id: botOwner.ssoId, provider: 'codex', chat_kind: 'agent-chat' });
      assert.deepEqual(await tx.queryOne(`SELECT agent_config_id, agent_legacy_id, agent_scope, agent_team_id, agent_name,
        agent_revision_at_create, source, source_message_id, main_chat_id, initiator_sso_id FROM weacon_agent_chat_refs WHERE chat_id = ?`, [chatId]), {
        agent_config_id: acceptedConfig.globalId, agent_legacy_id: acceptedConfig.id, agent_scope: 'team', agent_team_id: agentTeamId,
        agent_name: acceptedConfig.name, agent_revision_at_create: acceptedConfig.revision, source: 'bot', source_message_id: String(sourceMessageId),
        main_chat_id: null, initiator_sso_id: botOwner.ssoId,
      });
      assert.deepEqual(await tx.queryOne('SELECT bot_id, source_message_id, feishu_chat_id, chat_type, requirement_id FROM weacon_bot_chat_origins WHERE chat_id = ?', [chatId]),
        { bot_id: botId, source_message_id: sourceMessageId, feishu_chat_id: feishuChatId, chat_type: 'group', requirement_id: requirementId });
      assert.deepEqual(await tx.queryOne('SELECT current_chat_id, generation FROM weacon_user_bot_conversations WHERE conversation_id = ?', [conversationId]),
        { current_chat_id: chatId, generation: 1 });
      assert.equal((await tx.queryOne('SELECT target_chat_id FROM weacon_user_bot_messages WHERE id = ?', [sourceMessageId])).target_chat_id, chatId);
      assert.equal(Number((await tx.queryOne('SELECT COUNT(*) AS count FROM weacon_task_chats WHERE task_id = ?', [taskId])).count), 1);
      assert.equal(Number((await tx.queryOne('SELECT COUNT(*) AS count FROM weacon_agent_chat_refs WHERE task_id = ?', [taskId])).count), 1);

      const owner = { type: 'team', teamId: agentTeamId };
      assert.deepEqual((await listAgentChats(botOwner, owner, acceptedConfig.id)).map((chat) => [chat.chatId, chat.source]), [[chatId, 'bot']]);
      assert.deepEqual(await listAgentChats(observer, owner, acceptedConfig.id), [], 'Agent team access does not grant access to another team workspace');
      await execute("INSERT INTO weacon_team_members (team_id, user_id, role) VALUES (?, ?, 'observer')", [workspaceTeamId, observer.email]);
      assert.deepEqual((await listAgentChats(observer, owner, acceptedConfig.id)).map((chat) => chat.chatId), [chatId]);
      await execute("INSERT INTO weacon_team_members (team_id, user_id, role) VALUES (?, ?, 'observer')", [workspaceTeamId, outsider.email]);
      await assert.rejects(listAgentChats(outsider, owner, acceptedConfig.id), { code: 'TEAM_NOT_FOUND' });
      await execute('UPDATE weacon_requirements SET deleted_at = CURRENT_TIMESTAMP WHERE id = ?', [requirementId]);
      assert.deepEqual(await listAgentChats(observer, owner, acceptedConfig.id), []);
      await execute('UPDATE weacon_requirements SET deleted_at = NULL WHERE id = ?', [requirementId]);

      const collaboratorConversationId = 'bot-agent-collaborator';
      await execute(`INSERT INTO weacon_user_bot_conversations (conversation_id, bot_id, owner_sso_id, feishu_chat_id, sender_open_id)
        VALUES (?, ?, ?, ?, 'ou_collaborator')`, [collaboratorConversationId, botId, botOwner.ssoId, feishuChatId]);
      const collaboratorMessageId = await inbound('om_bot_agent_collab', collaboratorConversationId, collaborator, 'ou_collaborator');
      const collaboration = { actorSsoId: collaborator.ssoId, sourceMessageId: 'om_bot_agent_collab', prompt: 'Can you check this?' };
      const collaboratorChat = { ...input, chatId: 'bot-agent-collab-chat', conversationId: collaboratorConversationId, sourceMessageId: collaboratorMessageId,
        agentChat: { ...input.agentChat, actorSsoId: collaborator.ssoId, collaboration } };
      await execute('DELETE FROM weacon_team_members WHERE team_id = ? AND user_id = ?', [agentTeamId, collaborator.email]);
      await assert.rejects(createAndBindBotChat(collaboratorChat), { code: 'TEAM_NOT_FOUND' });
      await execute("INSERT INTO weacon_team_members (team_id, user_id, role) VALUES (?, ?, 'observer')", [agentTeamId, collaborator.email]);
      await assert.rejects(createAndBindBotChat(collaboratorChat), /团队观察者无法运行团队 Agent/);
      assert.equal((await tx.queryOne('SELECT target_chat_id FROM weacon_user_bot_messages WHERE id = ?', [collaboratorMessageId])).target_chat_id, null);
      await execute("UPDATE weacon_team_members SET role = 'member' WHERE team_id = ? AND user_id = ?", [agentTeamId, collaborator.email]);
      assert.equal(await createAndBindBotChat(collaboratorChat), collaboratorChat.chatId);
      assert.equal(await createAndBindBotChat({ ...collaboratorChat, chatId: 'retry-collab-chat' }), collaboratorChat.chatId);
      assert.deepEqual(await tx.queryOne('SELECT source_owner_sso_id, target_owner_sso_id FROM weacon_chat_collaborations WHERE chat_id = ?', [collaboratorChat.chatId]),
        { source_owner_sso_id: collaborator.ssoId, target_owner_sso_id: botOwner.ssoId });

      await execute('DELETE FROM weacon_team_members WHERE team_id IN (?, ?) AND user_id = ?', [agentTeamId, workspaceTeamId, collaborator.email]);
      await execute('UPDATE weacon_user_bots SET allow_cross_team_group_mentions = 1, config_version = 2 WHERE id = ?', [botId]);
      const crossTeamChat = { ...collaboratorChat, chatId: 'bot-agent-cross-team-chat',
        sourceMessageId: await inbound('om_bot_agent_cross_team', collaboratorConversationId, collaborator, 'ou_collaborator'),
        agentChat: { ...collaboratorChat.agentChat, configVersion: 2, allowCrossTeam: true,
          collaboration: { ...collaboration, sourceMessageId: 'om_bot_agent_cross_team' } } };
      assert.equal(await createAndBindBotChat(crossTeamChat), crossTeamChat.chatId);
      assert.deepEqual(await tx.queryOne('SELECT agent_config_id, initiator_sso_id FROM weacon_agent_chat_refs WHERE chat_id = ?', [crossTeamChat.chatId]),
        { agent_config_id: acceptedConfig.globalId, initiator_sso_id: collaborator.ssoId });
      assert.deepEqual(await tx.queryOne('SELECT source_owner_sso_id, target_owner_sso_id FROM weacon_chat_collaborations WHERE chat_id = ?', [crossTeamChat.chatId]),
        { source_owner_sso_id: collaborator.ssoId, target_owner_sso_id: botOwner.ssoId });
      await assert.rejects(listAgentChats(collaborator, owner, acceptedConfig.id), { code: 'TEAM_NOT_FOUND' });

      const revokedOwnerMessageId = await inbound('om_revoked_bot_owner');
      const pendingCrossTeamChat = { ...crossTeamChat, chatId: 'unstarted-cross-team-chat',
        sourceMessageId: await inbound('om_unstarted_cross_team', collaboratorConversationId, collaborator, 'ou_collaborator') };
      await execute('DELETE FROM weacon_team_members WHERE team_id = ? AND user_id = ?', [agentTeamId, botOwner.email]);
      await assert.rejects(createAndBindBotChat({ ...input, chatId: 'revoked-owner-chat', sourceMessageId: revokedOwnerMessageId }), { code: 'TEAM_NOT_FOUND' });
      await assert.rejects(createAndBindBotChat(pendingCrossTeamChat), { code: 'TEAM_NOT_FOUND' });
      assert.equal((await tx.queryOne('SELECT target_chat_id FROM weacon_user_bot_messages WHERE id = ?', [revokedOwnerMessageId])).target_chat_id, null);
      await execute("INSERT INTO weacon_team_members (team_id, user_id, role) VALUES (?, ?, 'member')", [agentTeamId, botOwner.email]);
      await execute('UPDATE weacon_user_bots SET allow_group_mentions_from_others = 0, allow_cross_team_group_mentions = 0, config_version = 3 WHERE id = ?', [botId]);
      await assert.rejects(createAndBindBotChat(pendingCrossTeamChat), /Agent 绑定已变化/);
      assert.equal((await tx.queryOne('SELECT target_chat_id FROM weacon_user_bot_messages WHERE id = ?', [pendingCrossTeamChat.sourceMessageId])).target_chat_id, null);
      const { validateLegacyBotAgentFirstTurn, deferBotMessage, hasPinnedLegacyBotAgentChat, markBotMessageDispatching } = load('module/user-bot-gateway/store.ts');
      const olderTeamChat = { ...input, chatId: 'older-team-bot-chat', sourceMessageId: await inbound('om_older_team_agent'),
        agentChat: { ...input.agentChat, configVersion: 3, chatKind: 'task-chat' } };
      await assert.rejects(createAndBindBotChat(olderTeamChat), /会话资产隔离/);
      await createAndBindBotChat({ ...olderTeamChat, agentChat: undefined });
      assert.equal(await createAndBindBotChat({ ...olderTeamChat, chatId: 'retry-older-team-bot-chat' }), olderTeamChat.chatId);
      const olderTeamActionId = 'older-team-bot-action';
      assert.equal(await markBotMessageDispatching({ ...olderTeamChat, messageId: olderTeamChat.sourceMessageId, actionId: olderTeamActionId }), true);
      await validateLegacyBotAgentFirstTurn({ ...olderTeamChat, actionId: olderTeamActionId });
      await execute('UPDATE weacon_user_bots SET agent_config_id = NULL, worktree_team_agent_config_id = NULL, config_version = 4 WHERE id = ?', [botId]);
      const unboundMessageId = await inbound('om_unbound_bot');
      await assert.rejects(createAndBindBotChat({ ...input, chatId: 'stale-bot-agent-chat', sourceMessageId: unboundMessageId }));
      const unboundChat = { ...input, chatId: 'unbound-bot-group-chat', sourceMessageId: unboundMessageId, agentChat: undefined };
      assert.equal(await createAndBindBotChat(unboundChat), unboundChat.chatId);
      assert.equal((await tx.queryOne('SELECT chat_kind FROM weacon_task_chats WHERE chat_id = ?', [unboundChat.chatId])).chat_kind, 'task-chat');
      assert.equal(await tx.queryOne('SELECT chat_id FROM weacon_agent_chat_refs WHERE chat_id = ?', [unboundChat.chatId]), null);
      assert.deepEqual(new Set((await listAgentChats(admin, owner, acceptedConfig.id)).map((chat) => chat.chatId)),
        new Set([chatId, collaboratorChat.chatId, crossTeamChat.chatId]));

      await t.test('legacy and native retries keep the original message target across capability changes', async () => {
        const personal = (await service.operateAgentConfig(botOwner, { operation: 'create', scope: 'personal',
          name: 'Compatible Bot Agent', requestId: 'bot-compatible-config' })).agent;
        await execute('UPDATE weacon_user_bots SET worktree_agent_config_id = ?, agent_config_id = ?, config_version = 5 WHERE id = ?',
          [personal.id, personal.globalId, botId]);
        const generation = (await tx.queryOne('SELECT generation FROM weacon_user_bot_conversations WHERE conversation_id = ?', [conversationId])).generation;
        const compatible = { ...input, chatId: 'legacy-personal-bot-chat', sourceMessageId: await inbound('om_legacy_compatible'),
          agentChat: { ...input.agentChat, configVersion: 5, config: personal, chatKind: 'task-chat' } };
        const retry = { ...compatible, chatId: 'retry-legacy-personal-bot-chat', agentChat: { ...compatible.agentChat, chatKind: 'agent-chat' } };
        assert.equal(await createAndBindBotChat(compatible), compatible.chatId);
        assert.equal(await createAndBindBotChat(retry), compatible.chatId);
        assert.equal((await tx.queryOne('SELECT chat_kind FROM weacon_task_chats WHERE chat_id = ?', [compatible.chatId])).chat_kind, 'task-chat');
        assert.equal(await tx.queryOne('SELECT chat_id FROM weacon_agent_chat_refs WHERE chat_id = ?', [compatible.chatId]), null);
        assert.equal(await hasPinnedLegacyBotAgentChat(compatible.chatId, compatible.sourceMessageId), true);
        assert.equal(await hasPinnedLegacyBotAgentChat(compatible.chatId, sourceMessageId), false);
        assert.equal(await hasPinnedLegacyBotAgentChat(chatId, sourceMessageId), false);
        await execute('UPDATE weacon_user_bots SET config_version = 6 WHERE id = ?', [botId]);
        await assert.rejects(createAndBindBotChat({ ...retry, agentChat: { ...retry.agentChat, configVersion: 6 } }), /绑定或配置已变化/);
        await execute('UPDATE weacon_user_bots SET config_version = 5 WHERE id = ?', [botId]);

        const compatibleActionId = 'bot-compatible-legacy-action';
        assert.equal(await markBotMessageDispatching({ ...compatible, messageId: compatible.sourceMessageId, actionId: compatibleActionId }), true);
        const legacyTurn = { ...compatible, actionId: compatibleActionId };
        await validateLegacyBotAgentFirstTurn(legacyTurn);
        await assert.rejects(validateLegacyBotAgentFirstTurn({ ...legacyTurn, actionId: 'other-legacy-action' }), /已失效/);
        const updated = { ...compatible.agentChat, config: { ...personal, revision: personal.revision + 1 } };
        await assert.rejects(validateLegacyBotAgentFirstTurn({ ...legacyTurn, agentChat: updated }), /配置已更新/);
        await execute('DELETE FROM weacon_team_members WHERE team_id = ? AND user_id = ?', [workspaceTeamId, botOwner.email]);
        await assert.rejects(validateLegacyBotAgentFirstTurn(legacyTurn), /需求不可访问/);
        await execute("INSERT INTO weacon_team_members (team_id, user_id, role) VALUES (?, ?, 'member')", [workspaceTeamId, botOwner.email]);
        await execute("UPDATE weacon_user_bot_messages SET status = 'processing' WHERE id = ?", [compatible.sourceMessageId]);

        const native = { ...retry, chatId: 'native-personal-bot-chat', sourceMessageId: await inbound('om_native_compatible') };
        assert.equal(await createAndBindBotChat(native), native.chatId);
        assert.equal(await createAndBindBotChat({ ...native, chatId: 'retry-native-personal-bot-chat', agentChat: compatible.agentChat }), native.chatId);
        assert.equal((await tx.queryOne('SELECT generation FROM weacon_user_bot_conversations WHERE conversation_id = ?', [conversationId])).generation, generation + 2);

        const unrelatedMessageId = await inbound('om_wrong_compatible_origin');
        await execute('UPDATE weacon_user_bot_messages SET target_task_id = ?, target_chat_id = ?, target_provider = ? WHERE id = ?',
          [taskId, compatible.chatId, compatible.provider, unrelatedMessageId]);
        await assert.rejects(createAndBindBotChat({ ...retry, sourceMessageId: unrelatedMessageId }), /与原对话来源不符/);
        await execute('DELETE FROM weacon_task_chats WHERE chat_id = ?', [compatible.chatId]);
        await assert.rejects(createAndBindBotChat(retry), /已变化或被删除/);

        const actionId = 'bot-compatible-deferred-action';
        const dispatchTarget = { messageId: native.sourceMessageId, chatId: native.chatId, taskId, provider: native.provider, actionId };
        assert.equal(await markBotMessageDispatching(dispatchTarget), true);
        assert.equal(await markBotMessageDispatching(dispatchTarget), false);
        await deferBotMessage(native.sourceMessageId, 'retry capability probe', 2, 'wrong-action');
        assert.equal((await tx.queryOne('SELECT status FROM weacon_user_bot_messages WHERE id = ?', [native.sourceMessageId])).status, 'dispatching');
        await execute("INSERT INTO weacon_action_dispatches (action_id, agent_id, action_type) VALUES (?, ?, 'task-chat-send-codex')", [actionId, devboxId]);
        await deferBotMessage(native.sourceMessageId, 'retry capability probe', 2, actionId);
        assert.equal((await tx.queryOne('SELECT status FROM weacon_user_bot_messages WHERE id = ?', [native.sourceMessageId])).status, 'dispatching');
        await execute('DELETE FROM weacon_action_dispatches WHERE action_id = ?', [actionId]);
        await deferBotMessage(native.sourceMessageId, 'retry capability probe', 2, actionId);
        assert.deepEqual(await tx.queryOne('SELECT status, action_id, target_chat_id FROM weacon_user_bot_messages WHERE id = ?', [native.sourceMessageId]),
          { status: 'queued', action_id: actionId, target_chat_id: native.chatId });
        await execute("UPDATE weacon_user_bot_messages SET status = 'processing' WHERE id = ?", [native.sourceMessageId]);
        assert.equal(await markBotMessageDispatching({ ...dispatchTarget, actionId: 'other-action-after-reclaim' }), false);
        assert.equal(await markBotMessageDispatching(dispatchTarget), true);
      });
    });
    await t.test('personal Bot topic settings resolve a Team Agent by its own team and recheck Owner membership at runtime', async () => {
      const member = { ssoId: 'member-sso', email: 'member@example.com', username: 'Member' };
      await execute('INSERT INTO weacon_users (sso_id, name, username, email) VALUES (?, ?, ?, ?)', [member.ssoId, member.username, member.username, member.email]);
      await execute("INSERT INTO weacon_team_members (team_id, user_id, role) VALUES (1, ?, 'member')", [member.email]);
      await execute(`INSERT INTO weacon_user_bots (id, owner_sso_id, app_id, app_secret_encrypted, owner_open_id, conversation_enabled, system_prompt)
        VALUES (3, ?, 'cli_member', 'fake', 'ou_member', 1, 'private prompt')`, [member.ssoId]);
      const { updateUserBotWorktreeConfig } = load('module/user-bots/configuration.ts');
      const { listEnabledBotRuntimeConfigs, updateUserBotConfig } = load('module/user-bots/registry.ts');
      const team = (await get(admin, 'team')).agent;
      const values = {
        actor: member, botId: 3, expectedConfigVersion: 1, agentId: null, provider: null, repositoryTemplateId: null,
        userAgentConfigId: null, teamAgentConfigId: team.id, groupReplyMode: 'update_card',
        allowGroupMentionsFromOthers: false, allowCrossTeamGroupMentions: false, systemPrompt: 'fallback',
        topicAutoReply: { topicAutoReplyEnabled: true, topicAutoReplyScope: 'all', topicAutoReplyChatIds: [] },
      };
      const saved = await updateUserBotWorktreeConfig(values);
      assert.equal(saved.scope, 'user');
      assert.equal(saved.teamId, null);
      assert.equal(saved.worktreeAgentConfigId, null);
      assert.equal(saved.worktreeTeamAgentConfigId, team.id);
      assert.equal(saved.agentConfigId, team.globalId);
      assert.equal(saved.systemPrompt, 'private prompt');
      assert.equal(saved.topicAutoReplyEnabled, true);
      const [runtime] = await listEnabledBotRuntimeConfigs();
      assert.equal(runtime.id, saved.id);
      assert.equal(runtime.systemPrompt, 'private prompt');
      assert.equal((await botBindings.resolveBotAgentConfig(runtime)).agentsMd, 'team prompt');
      assert.equal((await botBindings.resolveBotAgentConfig({ ...runtime, agentConfigId: undefined })).agentsMd, 'team prompt');
      const usage = { operation: 'usage', scope: 'team', teamId: team.teamId, id: team.id };
      assert.deepEqual((await service.operateAgentConfig(member, usage)).bots.map((bot) => bot.id), [2, 3]);
      const adminUsage = await service.operateAgentConfig(admin, usage);
      assert.deepEqual(adminUsage.bots.map((bot) => bot.id), [2]);
      assert.equal(adminUsage.botCount, 2);
      assert.equal(adminUsage.canDelete, false);
      await assert.rejects(service.operateAgentConfig(admin, { ...usage, operation: 'delete', expectedVersion: team.version }), { code: 'AGENT_IN_USE' });
      assert.equal((await tx.queryOne('SELECT agent_config_id FROM weacon_user_bots WHERE id = 3')).agent_config_id, team.globalId);

      await execute("UPDATE weacon_team_members SET role = 'observer' WHERE team_id = 1 AND user_id = ?", [member.email]);
      assert.equal(await botBindings.resolveBotAgentConfig(runtime), null);
      await assert.rejects(updateUserBotWorktreeConfig({ ...values, expectedConfigVersion: 2 }), { status: 403 });

      await execute('DELETE FROM weacon_team_members WHERE team_id = 1 AND user_id = ?', [member.email]);
      assert.equal(await botBindings.resolveBotAgentConfig(runtime), null);
      assert.equal(await botBindings.resolveBotAgentConfig({ ...runtime, agentConfigId: undefined }), null);
      await assert.rejects(updateUserBotWorktreeConfig({ ...values, expectedConfigVersion: 2 }), { code: 'TEAM_NOT_FOUND' });
      const privateUpdate = await updateUserBotConfig({ ownerSsoId: member.ssoId, botId: 3, expectedConfigVersion: 2,
        privateChat: { enabled: false, agentId: null, taskId: null, provider: null, systemPrompt: 'updated private prompt', validateTarget: false } });
      assert.equal(privateUpdate.agentConfigId, team.globalId);
      assert.equal(privateUpdate.systemPrompt, 'updated private prompt');
      const cleared = await updateUserBotWorktreeConfig({ ...values, expectedConfigVersion: 3, teamAgentConfigId: null,
        systemPrompt: privateUpdate.systemPrompt });
      assert.equal(cleared.worktreeTeamAgentConfigId, null);
      assert.equal(cleared.agentConfigId, null);
      assert.equal(cleared.systemPrompt, 'updated private prompt');
    });
    await t.test('deleting a Team Agent detaches personal Bots and preserves other Bot bindings', async () => {
      const botOwner = { ssoId: 'departing-member-sso', email: 'departing-member@example.com', username: 'Departing member' };
      await execute('INSERT INTO weacon_users (sso_id, username, email) VALUES (?, ?, ?)', [botOwner.ssoId, botOwner.username, botOwner.email]);
      await execute("INSERT INTO weacon_team_members (team_id, user_id, role) VALUES (1, ?, 'member')", [botOwner.email]);
      await execute("INSERT INTO weacon_user_bots (id, owner_sso_id, app_id, app_secret_encrypted) VALUES (4, ?, 'cli_departing', 'fake')", [botOwner.ssoId]);
      const { updateUserBotWorktreeConfig } = load('module/user-bots/configuration.ts');
      const { agent: team } = await service.operateAgentConfig(admin, { operation: 'create', scope: 'team', teamId: 1,
        name: 'Personal Bot only', requestId: 'personal-bot-only-team-agent' });
      const memberUsage = await service.operateAgentConfig(botOwner, { operation: 'usage', scope: 'team', teamId: 1, id: team.id });
      assert.equal(memberUsage.botCount, 0);
      assert.equal(memberUsage.canDelete, true);
      const selection = {
        actor: botOwner, botId: 4, expectedConfigVersion: 1, agentId: null, provider: null, repositoryTemplateId: null,
        userAgentConfigId: null, teamAgentConfigId: team.id, groupReplyMode: 'update_card',
        allowGroupMentionsFromOthers: false, allowCrossTeamGroupMentions: false, systemPrompt: '',
      };
      const saved = await updateUserBotWorktreeConfig(selection);
      await execute('DELETE FROM weacon_team_members WHERE team_id = 1 AND user_id = ?', [botOwner.email]);
      const related = { scope: 'team', teamId: team.teamId, id: team.id };
      const usage = await service.operateAgentConfig(admin, { ...related, operation: 'usage' });
      assert.equal(usage.botCount, 1);
      assert.equal(usage.canDelete, true);
      assert.deepEqual(usage.bots, []);
      const botBinding = (id) => tx.queryOne(`SELECT agent_config_id, worktree_agent_config_id, worktree_team_agent_config_id, config_version
        FROM weacon_user_bots WHERE id = ?`, [id]);
      const otherBot = await botBinding(2);

      await service.operateAgentConfig(admin, { ...related, operation: 'delete', expectedVersion: team.version });
      assert.deepEqual(await botBinding(4), { agent_config_id: null, worktree_agent_config_id: null,
        worktree_team_agent_config_id: null, config_version: saved.configVersion + 1 });
      assert.deepEqual(await botBinding(2), otherBot);
      await assert.rejects(get(admin, 'team', team.id), { code: 'AGENT_NOT_FOUND' });
      await assert.rejects(updateUserBotWorktreeConfig({ ...selection, expectedConfigVersion: saved.configVersion, teamAgentConfigId: null }), { status: 409 });
    });
    await t.test('members can replace and clear only same-team Agent bindings with both versions checked', async () => {
      const actor = { ssoId: 'binding-member', email: 'binding@example.com', username: 'Binding' };
      await execute("INSERT INTO weacon_team_members (team_id, user_id, role) VALUES (1, ?, 'member')", [actor.email]);
      await execute(`INSERT INTO weacon_user_bots (id, scope, team_id, owner_sso_id, app_id, app_secret_encrypted, system_prompt)
        VALUES (11, 'team', 1, 'owner', 'cli_binding', 'fake', 'keep prompt'), (12, 'team', 2, 'owner', 'cli_foreign', 'fake', '')`);
      const { agent } = await service.operateAgentConfig(actor, { operation: 'create', scope: 'team', teamId: 1,
        name: 'Member binding', requestId: 'member-bind' });
      const request = { operation: 'bind', scope: 'team', teamId: 1, id: agent.id, botId: 11, expectedVersion: agent.version, expectedConfigVersion: 1 };
      const act = (changes = {}) => service.operateAgentConfig(actor, { ...request, ...changes });
      const read = () => tx.queryOne('SELECT agent_config_id, worktree_team_agent_config_id, config_version, system_prompt FROM weacon_user_bots WHERE id = 11');
      await assert.rejects(act({ botId: 12 }), { code: 'BINDING_SCOPE_MISMATCH' });
      await assert.rejects(act({ botId: 1 }), { code: 'BINDING_SCOPE_MISMATCH' });
      await assert.rejects(act({ expectedVersion: 'team:999' }), { code: 'CONFIG_CHANGED' });
      await assert.rejects(service.operateAgentConfig(observer, request), { code: 'TEAM_AGENT_READ_ONLY' });
      await assert.rejects(load('module/user-bots/config-access.ts').getEditableBotRow(actor, 11), { status: 403 });
      assert.equal((await act()).configVersion, 2);
      assert.deepEqual(await read(), { agent_config_id: agent.globalId, worktree_team_agent_config_id: agent.id, config_version: 2, system_prompt: 'keep prompt' });
      await assert.rejects(act({ operation: 'unbind' }), { code: 'BINDING_CHANGED' });
      await assert.rejects(service.operateAgentConfig(actor, { operation: 'delete', scope: 'team', teamId: 1, id: agent.id, expectedVersion: agent.version }), { code: 'AGENT_IN_USE' });
      const other = (await get(actor, 'team')).agent;
      const v2 = { protocolVersion: 2, type: 'team', teamId: 1, id: other.globalId, expectedVersion: other.unifiedVersion, botId: 11 };
      await service.operateAgentConfig(actor, { ...v2, operation: 'bind', expectedConfigVersion: 2 });
      assert.equal((await read()).worktree_team_agent_config_id, other.id);
      await assert.rejects(act({ operation: 'unbind', expectedConfigVersion: 3 }), { code: 'BINDING_CHANGED' });
      await service.operateAgentConfig(actor, { ...v2, operation: 'unbind', expectedConfigVersion: 3 });
      assert.deepEqual(await read(), { agent_config_id: null, worktree_team_agent_config_id: null, config_version: 4, system_prompt: 'keep prompt' });
    });
    await t.test('Bot binding and deletion use the canonical target; unbind clears aliases and deletion keeps a tombstone mapping', async () => {
      const team = (await get(admin, 'team')).agent;
      await assert.rejects(service.operateAgentConfig(admin, { operation: 'delete', scope: 'team', teamId: 1, id: 7, expectedVersion: team.version }), { code: 'AGENT_IN_USE' });
      await service.operateAgentConfig(admin, { operation: 'unbind', scope: 'team', teamId: 1, id: 7, expectedVersion: team.version, botId: 2, expectedConfigVersion: 1 });
      const bot = await tx.queryOne('SELECT * FROM weacon_user_bots WHERE id = 2');
      assert.equal(bot.agent_config_id, null); assert.equal(bot.worktree_team_agent_config_id, null);
      await service.operateAgentConfig(admin, { operation: 'delete', scope: 'team', teamId: 1, id: 7, expectedVersion: team.version });
      assert.ok(await tx.queryOne("SELECT agent_config_id FROM weacon_agent_config_legacy_ids WHERE legacy_type = 'team' AND legacy_id = 7"));
      await assert.rejects(get(admin, 'team'), { code: 'AGENT_NOT_FOUND' });
      assert.equal((await get(admin, 'personal')).agent.id, 7);
    });
    await t.test('dispatch settings enforce template team and machine ownership, preserve old updates and clear explicitly', async () => {
      await applyMigration('081_agent_workspace_dispatch');
      await connection.query('CREATE TABLE weacon_requirement_templates (id bigint unsigned PRIMARY KEY, team_id bigint unsigned, name varchar(128))');
      await execute("INSERT INTO weacon_requirement_templates VALUES (1,1,'One'),(2,2,'Two')");
      await execute("INSERT INTO weacon_agents (agent_id, owner_sso_id) VALUES ('own','owner'),('peer','other')");
      await execute("INSERT INTO weacon_devbox_team_shares (agent_id, team_id, created_by) VALUES ('peer',1,?)", [outsider.ssoId]);
      let selectedTeam = 1;
      const rds = { queryWeaconRows: query, queryOneWeaconRow: tx.queryOne, executeWeacon: execute, withWeaconTransaction: transaction };
      const fixture = groupInitializationLoader({ 'module/rds': rds, 'module/rds/index': rds,
        'module/auth/user-settings': { getSelectedTeamId: async () => selectedTeam },
        'module/teams/http': { teamActorIds: (actor) => [actor.email, actor.ssoId] } });
      const store = fixture('module/agent-configs/store.ts');
      const personal = { type: 'personal' }, team = { type: 'team', teamId: 1 };
      const create = (owner, name, repositoryTemplate, devboxIds) => store.createConfig(admin, owner,
        { operation: 'create', name, requestId: randomUUID(), repositoryTemplate, devboxIds });
      const template = { id: 1, teamId: 1 };
      await assert.rejects(create(personal, 'Invalid personal', template, ['peer']), /不在可选范围/);
      await assert.rejects(create(team, 'Invalid team', template, ['own']), /不在可选范围/);
      await assert.rejects(create(team, 'Invalid repo', { id: 2, teamId: 2 }, ['peer']), /当前团队/);
      const owned = await create(personal, 'Configured personal', template, ['own']);
      const shared = await create(team, 'Configured team', template, ['peer']);
      assert.deepEqual(shared.devboxIds, ['peer']);
      assert.equal(owned.repositoryTemplate.name, 'One');
      selectedTeam = 2;
      const renamed = await store.updateConfig(admin, personal, owned.id, {
        operation: 'update', name: 'Renamed personal', expectedVersion: owned.version,
      });
      assert.deepEqual(renamed.repositoryTemplate, owned.repositoryTemplate);
      assert.deepEqual(renamed.devboxIds, owned.devboxIds);
      await assert.rejects(store.updateConfig(admin, personal, owned.id, {
        operation: 'update', expectedVersion: owned.version, devboxIds: [],
      }), { code: 'CONFIG_CHANGED' });
      const cleared = await store.updateConfig(admin, personal, owned.id, {
        operation: 'update', expectedVersion: renamed.version, repositoryTemplate: null, devboxIds: [],
      });
      assert.equal(cleared.repositoryTemplate, null);
      assert.deepEqual(cleared.devboxIds, []);
    });
    await t.test('workspace bindings require a ready Task on an eligible DevBox, preserve settings and can be cleared', async () => {
      // Workspace columns were applied with the consolidated migration above.
      await execute(`INSERT INTO weacon_tasks (task_id, agent_id, owner_sso_id, status, worktree_status, workspace_kind, name, repos)
        VALUES ('bound-ready', 'peer', ?, 'ready', 'ready', 'task', 'Ready', '[]'),
               ('bound-off-pool', 'own', ?, 'ready', 'ready', 'task', 'Personal', '[]'),
               ('bound-preparing', 'peer', ?, 'creating', 'creating', 'task', 'Preparing', '[]')`,
      [outsider.ssoId, admin.ssoId, outsider.ssoId]);
      const rds = { queryWeaconRows: query, queryOneWeaconRow: tx.queryOne, executeWeacon: execute, withWeaconTransaction: transaction };
      const fixture = groupInitializationLoader({ 'module/rds': rds, 'module/rds/index': rds,
        'module/teams/http': { teamActorIds: (actor) => [actor.email, actor.ssoId] },
        'module/agents/access': {}, 'module/tasks/registry': {}, 'module/analytics/events': {},
        'module/tasks/orchestrator-queue-compat.mjs': { orchestratorQueueReady: () => true } });
      const { createConfig, readConfigReference, updateConfig } = fixture('module/agent-configs/store.ts');
      const team = { type: 'team', teamId: 1 };
      const workspace = { devboxId: 'peer', taskId: 'bound-ready' };
      const create = (boundWorkspace) => createConfig(admin, team, { operation: 'create', name: 'Binding fixture',
        requestId: randomUUID(), repositoryTemplate: { id: 1, teamId: 1 }, devboxIds: ['peer'], boundWorkspace });
      await assert.rejects(create({ devboxId: 'own', taskId: 'bound-off-pool' }), /无权使用/);
      await assert.rejects(create({ devboxId: 'peer', taskId: 'bound-preparing' }), /尚未就绪/);
      const bound = await create(workspace);
      assert.deepEqual(bound.boundWorkspace, workspace);
      assert.deepEqual((await readConfigReference(admin, team, bound.id, undefined, true)).boundWorkspace, workspace);
      const renamed = await updateConfig(admin, team, bound.id, { operation: 'update', expectedVersion: bound.version, name: 'Renamed' });
      assert.deepEqual(renamed.boundWorkspace, workspace);
      const cleared = await updateConfig(admin, team, bound.id, { operation: 'update', expectedVersion: renamed.version, boundWorkspace: null });
      assert.equal(cleared.boundWorkspace, null);
      assert.equal(cleared.repositoryTemplate.id, 1);
      assert.deepEqual(cleared.devboxIds, ['peer']);
    });
    await t.test('team admins can grant only their own private machines to an individual Agent', async () => {
      await connection.query(`ALTER TABLE weacon_agents ADD COLUMN id bigint AUTO_INCREMENT UNIQUE,
        ADD COLUMN device_type varchar(16) DEFAULT 'devbox', ADD COLUMN transport_mode varchar(16) DEFAULT 'direct',
        ADD COLUMN connection_status varchar(16), ADD COLUMN last_connected_at timestamp NULL,
        ADD COLUMN last_report_at timestamp DEFAULT CURRENT_TIMESTAMP`);
      await applyMigration('086_agent_devbox_grants');
      assert.deepEqual(await query('SELECT * FROM weacon_agent_devbox_grants'), [], 'never backfill shared machines');
      await execute("INSERT INTO weacon_team_members (team_id, user_id, role) VALUES (1, ?, 'admin')", [outsider.email]);
      await execute("INSERT INTO weacon_devbox_team_shares (agent_id, team_id, created_by) VALUES ('own',2,?),('third-party-box',2,?)",
        [admin.ssoId, outsider.ssoId]);
      const rds = { queryWeaconRows: query, queryOneWeaconRow: tx.queryOne, executeWeacon: execute, withWeaconTransaction: transaction };
      const fixture = groupInitializationLoader({ 'module/rds': rds, 'module/rds/index': rds,
        'module/teams/http': { teamActorIds: (actor) => [actor.email, actor.ssoId] },
        'module/agents/registry': {}, 'module/tasks/registry': {}, 'module/analytics/events': {},
        'module/tasks/chat-creation-targets': { listChatCreationTasks: async (_actor, ids) => ids },
        'module/repository-templates': { listRepositoryTemplates: async () => [] },
        'module/tasks/orchestrator-queue-compat.mjs': { orchestratorQueueReady: () => true } });
      const { createConfig, readConfig, updateConfig } = fixture('module/agent-configs/store.ts');
      const { getDispatchSettingsOptions } = fixture('module/agent-configs/dispatch-settings.ts');
      const { canUseDevbox } = fixture('module/agents/access.ts');
      const team = { type: 'team', teamId: 1 };
      const options = (actor, id) => getDispatchSettingsOptions(actor, team, id);
      const list = (await options(admin)).devboxes;
      assert.equal(list.find(box => box.id === 'own').private, true);
      assert.equal(list.find(box => box.id === 'peer').private, undefined);
      assert.ok(!list.some(box => box.id === 'third-party-box'));
      assert.deepEqual((await options(observer)).devboxes, []);
      assert.deepEqual((await options(admin, 'own')).tasks, ['own']);
      const create = (actor, devboxIds, boundWorkspace) => createConfig(actor, team, {
        operation: 'create', name: randomUUID(), requestId: randomUUID(), devboxIds, boundWorkspace,
      });
      const update = (actor, config, fields) => updateConfig(actor, team, config.id, {
        operation: 'update', expectedVersion: config.version, ...fields,
      });
      const workspace = { devboxId: 'own', taskId: 'bound-off-pool' };
      await assert.rejects(create(admin, ['third-party-box']), /不在可选范围/);
      await assert.rejects(create(admin, [], { devboxId: 'own', taskId: 'bound-ready' }), /无权使用/);
      const pool = await create(admin, ['own', 'peer']);
      const bound = await create(admin, [], workspace);
      assert.deepEqual(pool.agentOnlyDevboxes.map(box => box.id), ['own']);
      assert.equal(bound.agentOnlyDevboxes[0].taskId, workspace.taskId);
      assert.equal(await canUseDevbox('own', outsider), false);
      await assert.rejects(options(outsider, 'own'), /不在当前 Agent 的可选范围/);
      await assert.rejects(create(outsider, ['own']), /不在可选范围/);
      await assert.rejects(update(outsider, pool, { boundWorkspace: workspace }), /无权使用/);
      await assert.rejects(update(outsider, bound, { devboxIds: ['own'] }), /不在可选范围/);
      const member = { ssoId: 'third-party', email: 'editor@example.com', username: 'Editor' };
      await execute("INSERT INTO weacon_team_members (team_id, user_id, role) VALUES (1, ?, 'member'), (1, ?, 'admin')",
        [member.email, member.ssoId]);
      const edited = await update(member, pool, { agentsMd: 'Updated by a member', devboxIds: ['peer', 'own'] });
      assert.equal(edited.updatedBy, member.ssoId);
      assert.equal(edited.agentOnlyDevboxes[0].id, 'own');
      await assert.rejects(update(member, edited, { devboxIds: ['third-party-box'] }), { status: 403 });
      await assert.rejects(update(member, edited, { boundWorkspace: workspace }), /无权使用/);
      const reorder = await update(outsider, edited, { devboxIds: ['own', 'peer'] });
      assert.equal(reorder.agentOnlyDevboxes[0].id, 'own');
      assert.equal((await update(admin, bound, { boundWorkspace: null })).agentOnlyDevboxes, undefined);
      const current = () => readConfig(outsider, team, pool.id);
      await execute("UPDATE weacon_agents SET owner_sso_id = 'new-owner' WHERE agent_id = 'own'");
      assert.equal((await current()).agentOnlyDevboxes, undefined);
      await execute("UPDATE weacon_agents SET owner_sso_id = 'owner' WHERE agent_id = 'own'");
      await execute("UPDATE weacon_team_members SET role = 'member' WHERE team_id = 1 AND user_id = ?", [admin.email]);
      assert.equal((await current()).agentOnlyDevboxes, undefined);
      await execute("UPDATE weacon_team_members SET role = 'admin' WHERE team_id = 1 AND user_id = ?", [admin.email]);
      await update(outsider, reorder, { devboxIds: ['peer'] });
      assert.deepEqual(await query('SELECT * FROM weacon_agent_devbox_grants'), []);
      await assert.rejects(create(outsider, ['own']), /不在可选范围/);
    });
  } finally {
    await connection.query(`DROP DATABASE ${database}`);
    await connection.end();
  }
});
