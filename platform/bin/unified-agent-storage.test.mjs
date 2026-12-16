import assert from 'node:assert/strict';
import test from 'node:test';
import { groupInitializationLoader } from './group-initialization-test-loader.mjs';

// Both import spellings must share the isolated pool adapter.
const storageLoader = (rds) => groupInitializationLoader({ 'module/rds': rds, 'module/rds/index': rds });

const checksum = '80c57d514c8f06faad68eaabec7d2dc3d1a4f70076d4b2f1ecfe6d0a78401209';
const actor = { ssoId: 'owner', email: '', username: '' };
const timestamp = '2026-12-01T00:00:00.000Z';
const gateRow = (sql) => sql.includes('weacon_schema_migrations') ? { checksum } : { setting_value: 'unified' };

test('parallel mutations complete when transactions occupy every pool connection', async () => {
  const capacity = 2;
  let held = 0, completed = 0, externalQueriesWhileFull = 0, transactionGateQueries = 0;
  let releaseBarrier;
  const barrier = new Promise((resolve) => { releaseBarrier = resolve; });
  const rows = new Map([1, 2].map((id) => [id, {
    id, legacy_id: id, type: 'personal', owner_sso_id: actor.ssoId, team_id: null,
    name: `Agent ${id}`, agents_md: '', skills: [], revision: 1, created_by: actor.ssoId, updated_by: actor.ssoId,
    source_snapshot: null, created_at: timestamp, updated_at: timestamp,
  }]));
  const rds = {
    queryOneWeaconRow: async (sql) => {
      if (held === capacity) {
        externalQueriesWhileFull++;
        // A real bounded pool queues until one of the owning transactions releases.
        await new Promise(() => {});
      }
      return gateRow(sql);
    },
    withWeaconTransaction: async (fn) => {
      held++;
      if (held === capacity) releaseBarrier();
      await barrier;
      const tx = {
        async queryOne(sql, params) {
          assert.equal(this, tx, 'queries must retain the transaction receiver');
          if (sql.includes('weacon_schema_migrations') || sql.includes('weacon_platform_settings')) {
            transactionGateQueries++;
            return gateRow(sql);
          }
          if (sql.includes('FROM weacon_agent_configs')) return { ...rows.get(params[1]) };
          throw new Error(`Unexpected query: ${sql}`);
        },
        async execute(sql, params) {
          if (sql.startsWith('UPDATE weacon_agent_configs')) {
            const row = rows.get(params[4]);
            Object.assign(row, { name: params[0], agents_md: params[1], skills: params[2], revision: row.revision + 1 });
          } else assert.match(sql, /^INSERT INTO weacon_agent_config_changes/);
          return { insertId: 0, affectedRows: 1 };
        },
      };
      try { return await fn(tx); }
      finally { held--; completed++; }
    },
  };
  const store = storageLoader(rds)('module/agent-configs/store.ts');
  let timeout;
  try {
    const result = await Promise.race([
      Promise.all([1, 2].map((id) => store.updateConfig(actor, { type: 'personal' }, id,
        { operation: 'update', expectedVersion: 'agent:1', name: `Updated ${id}` }))),
      new Promise((_, reject) => { timeout = setTimeout(() => reject(new Error('mutations blocked waiting for a second pool connection')), 1000); }),
    ]);
    assert.deepEqual(result.map((config) => config.name), ['Updated 1', 'Updated 2']);
    assert.deepEqual(result.map((config) => config.revision), [2, 2]);
  } finally { clearTimeout(timeout); }
  assert.equal(completed, capacity);
  assert.equal(held, 0);
  assert.equal(externalQueriesWhileFull, 0);
  assert.equal(transactionGateQueries, 8);
});

test('transaction-local gates remain uncached and reject maintenance or a wrong schema', async () => {
  const load = storageLoader({
    queryOneWeaconRow: async () => { throw new Error('must reuse the existing transaction connection'); },
  });
  const { ensureUnifiedAgentStorage } = load('module/agent-configs/storage.ts');
  let state = 'unified', migrationChecksum = checksum;
  const tx = { async queryOne(sql) {
    assert.equal(this, tx);
    return sql.includes('weacon_schema_migrations') ? { checksum: migrationChecksum } : { setting_value: state };
  } };
  await ensureUnifiedAgentStorage(tx);
  state = 'maintenance';
  await assert.rejects(ensureUnifiedAgentStorage(tx), { code: 'AGENT_STORAGE_NOT_READY' });
  state = 'unified'; migrationChecksum = 'wrong';
  await assert.rejects(ensureUnifiedAgentStorage(tx), { code: 'SCHEMA_REQUIRED' });
});

test('Bot binding validation reuses the transaction even when clearing the binding', async () => {
  const load = storageLoader({
    queryOneWeaconRow: async () => { throw new Error('must not acquire a second pool connection'); },
  });
  const { lockBotAgentBinding } = load('module/user-bots/agent-config-bindings.ts');
  const calls = [];
  const tx = { async queryOne(sql) { assert.equal(this, tx); calls.push(sql); return gateRow(sql); } };
  await lockBotAgentBinding(tx, actor, { scope: 'user', owner_sso_id: actor.ssoId }, { userAgentConfigId: null, teamAgentConfigId: null });
  assert.equal(calls.length, 2);
});
