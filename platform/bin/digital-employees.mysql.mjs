import { testSocket } from './test-socket.mjs';
if (!testSocket) throw new Error('Run pnpm run test:sql for a disposable MySQL instance');
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import test from 'node:test';
import mysql from 'mysql2/promise';
import { load } from './digital-employee-fixture.mjs';
import * as commands from '../module/user-bot-gateway/commands.ts';
import * as externalAppPolicy from '../module/user-bot-gateway/external-app-policy.mjs';

const options = { socketPath: testSocket, user: 'root' };
const schema = { ensureTeamSchema: async () => {}, ensureDigitalEmployeesSchema: async () => {},
  digitalEmployeesSchemaAvailable: async () => true, digitalEmployeePrincipalsSchemaAvailable: async () => true };

function signal() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { resolve, wait: async () => {
    let timer;
    try { await Promise.race([promise, new Promise((_done, reject) => { timer = setTimeout(() => reject(Error('test barrier timed out')), 5000); })]); }
    finally { clearTimeout(timer); }
  } };
}

async function database(t, { fullSchema = false, through = 67 } = {}) {
  const name = `weacon_employee_test_${randomUUID().replaceAll('-', '')}`;
  const admin = await mysql.createConnection(options);
  const pool = mysql.createPool({ ...options, database: name, connectionLimit: 4 });
  t.after(async () => { await pool.end(); await admin.query(`DROP DATABASE IF EXISTS \`${name}\``); await admin.end(); });
  await admin.query(`CREATE DATABASE \`${name}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`);
  if (fullSchema) {
    const dir = new URL('../module/rds/migrations/', import.meta.url);
    for (const file of readdirSync(dir).filter((file) => /^\d+_.*\.sql$/.test(file) && Number(file.split('_')[0]) <= through).sort()) {
      for (const sql of readFileSync(new URL(file, dir), 'utf8').split(/;\s*(?:\n|$)/).map((value) => value.trim()).filter(Boolean)) await pool.query(sql);
    }
  } else {
    await pool.query(`CREATE TABLE weacon_users (id bigint unsigned AUTO_INCREMENT PRIMARY KEY,
      sso_id varchar(128) NOT NULL UNIQUE, email varchar(255)) ENGINE=InnoDB`);
    await pool.query('CREATE TABLE weacon_user_bot_messages (id bigint unsigned PRIMARY KEY) ENGINE=InnoDB');
    await pool.query('CREATE TABLE weacon_user_bot_outbox (id bigint unsigned PRIMARY KEY) ENGINE=InnoDB');
    for (const file of ['066_main_bot_notify.sql', '067_digital_employee_principals.sql']) {
      const sql = readFileSync(new URL(`../module/rds/migrations/${file}`, import.meta.url), 'utf8');
      for (const statement of sql.split(/;\s*(?:\n|$)/).map((value) => value.trim()).filter(Boolean)) await pool.query(statement);
    }
    // Only columns referenced by the account-deletion service are needed here.
    for (const table of ['weacon_agents', 'weacon_tasks', 'weacon_requirements']) {
      await pool.query(`CREATE TABLE ${table} (owner_sso_id varchar(128)) ENGINE=InnoDB`);
    }
    await pool.query('CREATE TABLE weacon_team_members (user_id varchar(128)) ENGINE=InnoDB');
    await pool.query('CREATE TABLE weacon_user_bots (id bigint PRIMARY KEY, owner_sso_id varchar(128)) ENGINE=InnoDB');
    await pool.query('CREATE TABLE weacon_user_settings (sso_id varchar(128)) ENGINE=InnoDB');
  }
  await pool.query("INSERT INTO weacon_users (sso_id, email) VALUES ('owner-a', 'alias-a@example.test'), ('owner-b', 'alias-b@example.test')");
  const runtimeSchema = { ...schema, digitalEmployeePrincipalsSchemaAvailable: async () => through >= 67,
    ensureUserBotTopicSchema: async () => {} };
  const hooks = {};
  const adapter = (client, transactional = false) => {
    const query = async (sql, args = []) => {
      if (transactional) await hooks.beforeQuery?.(sql, args);
      const rows = (await client.execute(sql, args))[0];
      if (transactional) await hooks.afterQuery?.(sql, args);
      return rows;
    };
    return { query, queryOne: async (sql, args) => (await query(sql, args))[0] ?? null,
      execute: async (sql, args = []) => (await client.execute(sql, args))[0] };
  };
  const db = adapter(pool);
  const rds = { queryWeaconRows: db.query, queryOneWeaconRow: db.queryOne, executeWeacon: db.execute,
    withWeaconTransaction: async (run) => {
      const connection = await pool.getConnection();
      try {
        await connection.query('SET SESSION TRANSACTION ISOLATION LEVEL REPEATABLE READ');
        await connection.query('SET SESSION innodb_lock_wait_timeout = 3');
        await connection.beginTransaction();
        const result = await run(adapter(connection, true));
        await connection.commit();
        return result;
      } catch (error) { await connection.rollback(); throw error; }
      finally { connection.release(); }
    } };
  const auth = load('module/auth/digital-employees.ts', { '../rds': rds, '../rds/schema': runtimeSchema,
    '../lark/users': { resolveLarkUserByEmail: async (email) => ({ userId: email.split('@')[0] }) } });
  const service = load('module/super-admin/service.ts', { '../rds': rds, '../rds/schema': runtimeSchema, './errors': load('module/super-admin/errors.ts') });
  return { auth, service, db, hooks, rds, schema: runtimeSchema };
}

test('RR: different owners add different employees concurrently without gap-lock deadlocks', async (t) => {
  const f = await database(t);
  const ready = signal();
  let readers = 0;
  f.hooks.afterQuery = async (sql, args) => {
    if (sql.includes('FROM weacon_user_digital_employees') && args.length === 1) {
      if (++readers === 2) ready.resolve();
      await ready.wait();
    }
  };
  const results = await Promise.allSettled([f.auth.addDigitalEmployee('owner-a', 'employee-a@example.test'), f.auth.addDigitalEmployee('owner-b', 'employee-b@example.test')]);
  assert.deepEqual(results.map((result) => result.status), ['fulfilled', 'fulfilled']);
  assert.equal((await f.db.queryOne('SELECT COUNT(*) AS count FROM weacon_user_digital_employees WHERE revoked_at IS NULL')).count, 2);
});

test('RR: competing owners of the same employee still produce one grant and a domain rejection', async (t) => {
  const f = await database(t);
  const results = await Promise.allSettled([f.auth.addDigitalEmployee('owner-a', 'employee@example.test'), f.auth.addDigitalEmployee('owner-b', 'employee@example.test')]);
  assert.equal(results.filter((result) => result.status === 'fulfilled').length, 1);
  const rejected = results.find((result) => result.status === 'rejected');
  assert.ok(rejected.reason instanceof f.auth.DigitalEmployeeInputError);
  assert.match(rejected.reason.message, /其他用户授权/);
  assert.equal((await f.db.queryOne('SELECT COUNT(*) AS count FROM weacon_user_digital_employees WHERE revoked_at IS NULL')).count, 1);
});

test('RR: one owner can add different employees concurrently', async (t) => {
  const f = await database(t);
  await Promise.all([f.auth.addDigitalEmployee('owner-a', 'employee-a@example.test'), f.auth.addDigitalEmployee('owner-a', 'employee-b@example.test')]);
  assert.equal((await f.auth.listDigitalEmployees('owner-a')).length, 2);
});

test('owner deletion revokes both identity aliases and allows a new owner to bind the employee', async (t) => {
  const f = await database(t);
  await f.auth.addDigitalEmployee('owner-a', 'employee@example.test');
  await f.db.execute("INSERT INTO weacon_user_digital_employees (owner_sso_id,email,feishu_user_id) VALUES ('alias-a@example.test','legacy@example.test','legacy')");
  const { id } = await f.db.queryOne("SELECT id FROM weacon_users WHERE sso_id = 'owner-a'");
  await f.service.deleteAdminUser(id, ['admin']);
  assert.equal((await f.db.queryOne('SELECT COUNT(*) AS count FROM weacon_user_digital_employees WHERE revoked_at IS NULL')).count, 0);
  await f.auth.addDigitalEmployee('owner-b', 'employee@example.test');
  assert.equal((await f.auth.findDigitalEmployeePrincipal('employee', 'employee@example.test')).ownerSsoId, 'owner-b');
});

test('historical orphan grants are revoked on rebinding and old authorization IDs remain invalid', async (t) => {
  const f = await database(t);
  await f.auth.addDigitalEmployee('owner-a', 'employee@example.test');
  const original = await f.auth.findDigitalEmployeePrincipal('employee', 'employee@example.test');
  await f.db.execute("DELETE FROM weacon_users WHERE sso_id = 'owner-a'");
  await f.auth.addDigitalEmployee('owner-b', 'employee@example.test');
  const current = await f.auth.findDigitalEmployeePrincipal('employee', 'employee@example.test');
  assert.equal(current.ownerSsoId, 'owner-b');
  assert.notEqual(current.id, original.id);
  assert.ok((await f.db.queryOne('SELECT revoked_at FROM weacon_user_digital_employees WHERE id = ?', [original.id])).revoked_at);
  await assert.rejects(f.auth.validateDigitalEmployeeGrant('owner-a', { ...original, version: 2, botOwnerSsoId: 'bot-owner' }), /撤销|变更/);
});

test('an addition that acquires the owner first is revoked by the waiting account deletion', async (t) => {
  const f = await database(t);
  const held = signal(), release = signal(), deleting = signal();
  const { id } = await f.db.queryOne("SELECT id FROM weacon_users WHERE sso_id = 'owner-a'");
  f.hooks.afterQuery = async (sql) => {
    if (sql.startsWith('SELECT sso_id FROM weacon_users WHERE sso_id = ? FOR UPDATE')) { held.resolve(); await release.wait(); }
  };
  f.hooks.beforeQuery = async (sql) => { if (sql.startsWith('SELECT id FROM weacon_users WHERE sso_id = ? FOR UPDATE')) deleting.resolve(); };
  const adding = f.auth.addDigitalEmployee('owner-a', 'employee@example.test');
  await held.wait();
  const deletion = f.service.deleteAdminUser(id, ['admin']);
  await deleting.wait();
  release.resolve();
  await Promise.all([adding, deletion]);
  assert.equal((await f.db.queryOne('SELECT COUNT(*) AS count FROM weacon_user_digital_employees WHERE revoked_at IS NULL')).count, 0);
});

test('an addition waiting behind account deletion cannot insert an orphan grant', async (t) => {
  const f = await database(t);
  const held = signal(), release = signal(), adding = signal();
  const { id } = await f.db.queryOne("SELECT id FROM weacon_users WHERE sso_id = 'owner-a'");
  f.hooks.afterQuery = async (sql) => {
    if (sql.startsWith('SELECT id FROM weacon_users WHERE sso_id = ? FOR UPDATE')) { held.resolve(); await release.wait(); }
  };
  f.hooks.beforeQuery = async (sql) => { if (sql.startsWith('SELECT sso_id FROM weacon_users WHERE sso_id = ? FOR UPDATE')) adding.resolve(); };
  const deletion = f.service.deleteAdminUser(id, ['admin']);
  await held.wait();
  const addition = f.auth.addDigitalEmployee('owner-a', 'employee@example.test').then(() => null, (error) => error);
  await adding.wait();
  release.resolve();
  await deletion;
  assert.match((await addition).message, /当前用户已不可用/);
  assert.equal((await f.db.queryOne('SELECT COUNT(*) AS count FROM weacon_user_digital_employees WHERE revoked_at IS NULL')).count, 0);
});

for (const { through, delegator } of [{ through: 66, delegator: 'owner-b' }, { through: 67, delegator: 'owner-b' }, { through: 67, delegator: 'owner-a' }]) {
  test(`real migrations through ${through}: inbox SQL validates ${delegator} employee messages and rejects revoked or transferred grants`, async (t) => {
    const f = await database(t, { fullSchema: true, through });
    await f.db.execute(`INSERT INTO weacon_user_bots (id, owner_sso_id, app_id, app_secret_encrypted, owner_open_id,
      conversation_enabled, allow_group_mentions_from_others, allow_cross_team_group_mentions)
      VALUES (1, 'owner-b', 'test-app', 'test-secret', 'owner-open', 1, 1, 0)`);
    // The test must use the real message table without manufacturing an owner column.
    assert.equal((await f.db.query("SHOW COLUMNS FROM weacon_user_bot_messages LIKE 'owner_sso_id'")).length, 0);
    const config = { id: 1, ownerSsoId: 'owner-b', ownerOpenId: 'owner-open', allowGroupMentionsFromOthers: true, allowCrossTeamGroupMentions: false };
    const gateway = load('module/user-bot-gateway/digital-employees.ts', {
      '../rds': f.rds, '../rds/schema': f.schema, '../auth/digital-employees': f.auth,
      './group-worktrees': { getGroupWorktreeBinding: async () => ({ requirement_id: 7,
        owner_sso_id: (await f.db.queryOne('SELECT owner_sso_id FROM weacon_user_bots WHERE id = 1')).owner_sso_id }) },
      '../teams': { resolveRequirementForTask: async (_id, actor) => { assert.equal(actor, delegator); return { id: 7 }; } },
    });
    const store = load('module/user-bot-gateway/store.ts', {
      'node:crypto': { randomUUID }, '../rds': f.rds, '../rds/schema': f.schema,
      './commands': commands, './external-app-policy.mjs': externalAppPolicy,
      './command-policy': { commandNeedsGroupTarget: () => true },
      '../user-bots/credentials': { encryptBotSecret: (text) => text },
      '../analytics/bot-links': { publicBotTasksUrl: () => 'https://example.test/tasks' },
    });
    const incoming = async (grant, target = config) => {
      const feishuMessageId = randomUUID();
      await store.recordIncomingBotMessage({ botId: 1, ownerSsoId: target.ownerSsoId, ownerOpenId: target.ownerOpenId,
        feishuMessageId, feishuChatId: 'group', feishuCreateTime: Date.now(), senderOpenId: grant ? 'employee-open' : target.ownerOpenId,
        senderKind: 'user', senderExternalId: grant ? 'user:employee-open' : `user:${target.ownerOpenId}`,
        senderAppId: null, senderOpenBotId: null, senderSsoId: grant ? null : target.ownerSsoId,
        digitalEmployee: grant, allowGroupMentionsFromOthers: true, allowCrossTeamGroupMentions: false,
        privateTargetConfigured: false, groupTargetReady: true, chatType: 'group', messageType: 'text', content: 'weather', mentionedBot: true });
      return f.db.queryOne('SELECT * FROM weacon_user_bot_messages WHERE feishu_message_id = ?', [feishuMessageId]);
    };
    const ordinary = await incoming(null);
    assert.equal(await gateway.validateDigitalEmployeeMessage(ordinary.id), null);
    await f.auth.addDigitalEmployee(delegator, 'employee@example.test');
    const grant = await gateway.resolveDigitalEmployee(config, 'employee', async () => 'employee@example.test');
    const message = await incoming(grant);
    assert.equal(message.status, 'queued');
    assert.equal((await gateway.validateDigitalEmployeeMessage(message.id, grant)).ownerSsoId, delegator);
    await f.auth.revokeDigitalEmployee(delegator, grant.id);
    await assert.rejects(gateway.validateDigitalEmployeeMessage(message.id, grant), /撤销/);
    await f.auth.addDigitalEmployee(delegator, 'employee@example.test');
    await assert.rejects(gateway.validateDigitalEmployeeMessage(message.id, grant), /撤销/);
    await f.db.execute("UPDATE weacon_user_bots SET owner_sso_id = 'owner-a', owner_open_id = 'new-owner-open' WHERE id = 1");
    await assert.rejects(gateway.validateDigitalEmployeeMessage(message.id, grant), /所有者已变更/);
    if (through >= 67) {
      const nextConfig = { ...config, ownerSsoId: 'owner-a', ownerOpenId: 'new-owner-open' };
      const nextGrant = await gateway.resolveDigitalEmployee(nextConfig, 'employee', async () => 'employee@example.test');
      const next = await incoming(nextGrant, nextConfig);
      // Conversation ownership is historical; each v2 message has its own trusted Bot-owner snapshot.
      assert.equal((await f.db.queryOne('SELECT owner_sso_id FROM weacon_user_bot_conversations WHERE conversation_id = ?', [next.conversation_id])).owner_sso_id, 'owner-b');
      assert.equal((await gateway.validateDigitalEmployeeMessage(next.id, nextGrant)).ownerSsoId, delegator);
    }
  });
}
