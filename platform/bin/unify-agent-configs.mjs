#!/usr/bin/env node
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const storageKey = 'agent-config-storage-v1';
const checksum = createHash('sha256').update(readFileSync(path.join(root, 'module/rds/migrations/074_unified_agent_configs.sql'))).digest('hex');
const parseJson = (value) => typeof value === 'string' ? JSON.parse(value) : value;
const safeId = (value) => {
  const id = Number(value);
  if (!Number.isSafeInteger(id) || id < 0) throw new Error('Unsafe Agent ID; migration aborted');
  return id;
};
const content = (row) => JSON.stringify([row.name, row.agents_md, parseJson(row.skills), new Date(row.created_at).toISOString(), new Date(row.updated_at).toISOString()]);

export function parseOptions(args) {
  const allowed = new Set(['--apply', '--writers-stopped', '--help']);
  if (args.some((arg) => !allowed.has(arg))) throw new Error('Unknown option');
  const apply = args.includes('--apply');
  if (apply && !args.includes('--writers-stopped')) throw new Error('--apply requires --writers-stopped: stop ALL Platform HTTP and background writers first');
  return { apply, help: args.includes('--help') };
}

/** Caller runs this in ONE transaction after retiring all legacy writers. No DDL. */
export async function migrateUnifiedAgents(tx, { legacyHighWatermark, apply = false } = {}) {
  const migration = await tx.queryOne('SELECT checksum FROM weacon_schema_migrations WHERE version = ?', ['074']);
  if (migration?.checksum !== checksum) throw new Error('Apply schema migration 074 with the expected checksum first');
  const state = await tx.queryOne('SELECT setting_value FROM weacon_platform_settings WHERE setting_key = ? FOR UPDATE', [storageKey]);
  if (state?.setting_value === 'unified') return { activated: true, alreadyActive: true };
  if (state) throw new Error('Unexpected Agent storage state');
  const personal = await tx.query('SELECT id, owner_sso_id FROM weacon_user_agent_configs ORDER BY id FOR UPDATE');
  const team = await tx.query('SELECT id, team_id FROM weacon_team_agent_configs ORDER BY id FOR UPDATE');
  const imports = await tx.query('SELECT * FROM weacon_user_agent_config_imports ORDER BY id FOR UPDATE');
  const bots = await tx.query('SELECT id, scope, team_id, owner_sso_id, worktree_agent_config_id, worktree_team_agent_config_id, agent_config_id FROM weacon_user_bots ORDER BY id FOR UPDATE');
  const counts = { personal: personal.length, team: team.length, imports: imports.length,
    boundBots: bots.filter((bot) => bot.worktree_agent_config_id != null || bot.worktree_team_agent_config_id != null).length };
  if (!apply) return { activated: false, ...counts };
  if (legacyHighWatermark === undefined) throw new Error('Both legacy AUTO_INCREMENT high watermarks are required');
  const highWatermark = [...personal, ...team].reduce((maximum, row) => Math.max(maximum, safeId(row.id)), safeId(legacyHighWatermark));
  for (const table of ['weacon_agent_configs', 'weacon_agent_config_legacy_ids', 'weacon_agent_config_imports']) {
    if (Number((await tx.queryOne(`SELECT COUNT(*) AS count FROM ${table}`)).count)) throw new Error(`Target table ${table} is not empty; refusing to overwrite`);
  }
  if (bots.some((row) => row.agent_config_id != null)) throw new Error('Canonical Bot bindings already exist before activation');
  // Reserve above deleted legacy IDs too. Rolled-back allocations may leave harmless gaps.
  const seed = highWatermark + 1;
  safeId(seed);
  await tx.execute(`INSERT INTO weacon_agent_configs (id, type, owner_sso_id, name, agents_md, skills, created_by, updated_by)
    VALUES (?, 'personal', '__weacon_migration__', '__allocator__', '', '[]', '__migration__', '__migration__')`, [seed]);
  await tx.execute('DELETE FROM weacon_agent_configs WHERE id = ?', [seed]);
  const mapping = new Map();
  for (const [type, rows] of [['personal', personal], ['team', team]]) {
    for (const source of rows) {
      const table = type === 'personal' ? 'weacon_user_agent_configs' : 'weacon_team_agent_configs';
      const row = await tx.queryOne(`SELECT * FROM ${table} WHERE id = ? FOR UPDATE`, [source.id]);
      if (!row) throw new Error('Source changed during migration; all writers must be stopped');
      const values = [type, type === 'personal' ? row.owner_sso_id : null, type === 'team' ? row.team_id : null,
        row.name, row.agents_md, JSON.stringify(parseJson(row.skills)), type === 'team' ? row.revision : 1,
        row.share_token ?? null, type === 'personal' ? row.owner_sso_id : row.created_by,
        type === 'personal' ? row.owner_sso_id : row.updated_by,
        row.source_snapshot == null ? null : JSON.stringify(parseJson(row.source_snapshot)), row.created_at, row.updated_at];
      const columns = 'type, owner_sso_id, team_id, name, agents_md, skills, revision, share_token, created_by, updated_by, source_snapshot, created_at, updated_at';
      const inserted = await tx.execute(`INSERT INTO weacon_agent_configs (${type === 'personal' ? 'id, ' : ''}${columns}) VALUES (${values.map(() => '?').join(', ')}${type === 'personal' ? ', ?' : ''})`, type === 'personal' ? [row.id, ...values] : values);
      const id = type === 'personal' ? safeId(row.id) : safeId(inserted.insertId);
      mapping.set(`${type}:${row.id}`, { id, row: source, type });
      await tx.execute('INSERT INTO weacon_agent_config_legacy_ids (legacy_type, legacy_id, agent_config_id) VALUES (?, ?, ?)', [type, row.id, id]);
      const copied = await tx.queryOne('SELECT * FROM weacon_agent_configs WHERE id = ?', [id]);
      if (!copied || content(copied) !== content(row) || copied.share_token !== (row.share_token ?? null)
        || Number(copied.revision) !== Number(type === 'team' ? row.revision : 1)
        || copied.type !== type || copied.owner_sso_id !== (type === 'personal' ? row.owner_sso_id : null)
        || (copied.team_id == null ? null : Number(copied.team_id)) !== (type === 'team' ? Number(row.team_id) : null)
        || copied.created_by !== values[8] || copied.updated_by !== values[9]
        || JSON.stringify(parseJson(copied.source_snapshot)) !== JSON.stringify(row.source_snapshot == null ? null : parseJson(row.source_snapshot))) {
        throw new Error('Agent copy verification failed; transaction aborted');
      }
    }
  }
  for (const row of imports) {
    const target = mapping.get(`personal:${row.agent_config_id}`);
    if (!target) throw new Error('Orphan personal import; repair legacy data before migration');
    await tx.execute('INSERT INTO weacon_agent_config_imports (id, importer_sso_id, agent_config_id, created_at) VALUES (?, ?, ?, ?)', [row.id, row.importer_sso_id, target.id, row.created_at]);
  }
  for (const bot of bots) {
    if (bot.worktree_agent_config_id != null && bot.worktree_team_agent_config_id != null) throw new Error('Bot has conflicting legacy bindings');
    const type = bot.worktree_team_agent_config_id != null ? 'team' : 'personal';
    const oldId = bot.worktree_team_agent_config_id ?? bot.worktree_agent_config_id;
    if (oldId == null) continue;
    const target = mapping.get(`${type}:${oldId}`);
    if (!target) throw new Error('Bot references a missing Agent');
    if (type === 'team' && (bot.scope !== 'team' || Number(bot.team_id) !== Number(target.row.team_id))) throw new Error('Bot references a different team Agent');
    if (type === 'personal' && bot.owner_sso_id !== target.row.owner_sso_id
      && !imports.some((row) => row.importer_sso_id === bot.owner_sso_id && Number(row.agent_config_id) === Number(oldId))) throw new Error('Bot Owner cannot access its personal Agent');
    await tx.execute('UPDATE weacon_user_bots SET agent_config_id = ?, updated_at = updated_at WHERE id = ?', [target.id, bot.id]);
    const bound = await tx.queryOne('SELECT agent_config_id FROM weacon_user_bots WHERE id = ?', [bot.id]);
    if (Number(bound?.agent_config_id) !== target.id) throw new Error('Bot binding verification failed');
  }
  if (Number((await tx.queryOne('SELECT COUNT(*) AS count FROM weacon_agent_configs')).count) !== personal.length + team.length
    || Number((await tx.queryOne('SELECT COUNT(*) AS count FROM weacon_agent_config_imports')).count) !== imports.length) throw new Error('Migration row count mismatch');
  // Historical audit/receipts/mentions intentionally retain V1 IDs. Every V1 read uses aliases.
  // Token values and timestamps are unchanged; existing personal content hashes remain valid.
  await tx.execute('INSERT INTO weacon_platform_settings (setting_key, setting_value) VALUES (?, ?)', [storageKey, 'unified']);
  return { activated: true, alreadyActive: false, ...counts };
}

async function main() {
  const options = parseOptions(process.argv.slice(2));
  if (options.help) {
    console.log('Usage: node --conditions=react-server --env-file=.env platform/bin/unify-agent-configs.mjs [--apply --writers-stopped]\nDefault: read-only validation/preview. Apply: stop ALL old/new Platform HTTP and background writers; back up DB; run once; start only this unified-capable release. Old tables remain frozen for inspection. Never roll back to a legacy-only release after activation.');
    return;
  }
  const rds = await import('../module/rds/index.ts');
  try {
    const sql = `SELECT AUTO_INCREMENT AS next_id FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME IN ('weacon_user_agent_configs', 'weacon_team_agent_configs')`;
    const { getPool } = await import('../module/db/pool.ts');
    const [counters] = await getPool().query(sql);
    if (!Array.isArray(counters) || counters.length !== 2) throw new Error('Cannot read both legacy allocators');
    const legacyHighWatermark = Math.max(...counters.map((row) => Math.max(0, safeId(row.next_id ?? 1) - 1)));
    const result = await rds.withWeaconTransaction((tx) => migrateUnifiedAgents(tx, { apply: options.apply, legacyHighWatermark }));
    console.log(JSON.stringify(result));
  } finally { await rds.closeRdsClient(); }
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => { console.error(error.message); process.exitCode = 1; });
}
