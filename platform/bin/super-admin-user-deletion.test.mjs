import assert from 'node:assert/strict';
import test from 'node:test';
import { load } from './digital-employee-fixture.mjs';

function fixture({ available = true, failDelete = false, refs = 0 } = {}) {
  const state = { user: { id: 7, sso_id: 'owner-sso', email: 'owner@example.test' },
    grants: [{ owner: 'owner-sso', revoked: false }, { owner: 'owner@example.test', revoked: false }, { owner: 'other', revoked: false }],
    calls: [] };
  const queryOne = async (sql) => sql.includes('COUNT(*)') ? { team_count: refs } : state.user;
  const service = load('module/super-admin/service.ts', {
    './errors': load('module/super-admin/errors.ts'),
    '../rds/schema': { ensureTeamSchema: async () => {}, digitalEmployeesSchemaAvailable: async () => available },
    '../rds': { queryOneWeaconRow: queryOne, withWeaconTransaction: async (run) => {
      const snapshot = structuredClone({ user: state.user, grants: state.grants });
      try {
        return await run({ queryOne: async (sql) => { state.calls.push(sql); return state.user; }, query: async () => [],
          execute: async (sql, args) => {
            state.calls.push(sql);
            if (sql.includes('UPDATE weacon_user_digital_employees')) for (const grant of state.grants) {
              if (args.includes(grant.owner)) grant.revoked = true;
            }
            if (sql.includes('DELETE FROM weacon_users')) {
              if (failDelete) throw Error('delete failed');
              state.user = null;
            }
            return { affectedRows: 1 };
          } });
      } catch (error) { Object.assign(state, snapshot); throw error; }
    } },
  });
  return { state, service };
}

test('deleting an owner revokes SSO and email grants in the same transaction, preserving other owners', async () => {
  const { state, service } = fixture();
  await service.deleteAdminUser(7, ['admin']);
  assert.equal(state.user, null);
  assert.deepEqual(state.grants.map((grant) => grant.revoked), [true, true, false]);
  assert.match(state.calls[0], /FROM weacon_users.*FOR UPDATE/);
});

test('a failed account deletion rolls back employee revocations', async () => {
  const { state, service } = fixture({ failDelete: true });
  await assert.rejects(service.deleteAdminUser(7, ['admin']), /delete failed/);
  assert.equal(state.user.sso_id, 'owner-sso');
  assert.ok(state.grants.every((grant) => !grant.revoked));
});

test('account deletion remains available when migration 067 is absent', async () => {
  const { state, service } = fixture({ available: false });
  await service.deleteAdminUser(7, ['admin']);
  assert.equal(state.user, null);
  assert.ok(state.calls.every((sql) => !sql.includes('weacon_user_digital_employees')));
});

test('self-deletion and referenced users remain protected without revoking any grants', async () => {
  for (const options of [{ actors: ['owner@example.test'] }, { refs: 1, actors: ['admin'] }]) {
    const { state, service } = fixture(options);
    await assert.rejects(service.deleteAdminUser(7, options.actors));
    assert.ok(state.user);
    assert.ok(state.grants.every((grant) => !grant.revoked));
    assert.equal(state.calls.length, 0);
  }
});
