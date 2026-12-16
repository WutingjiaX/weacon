#!/usr/bin/env node

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import mysql from 'mysql2/promise';
import { databaseSettings } from '../module/db/settings.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const migrationDir = path.join(root, 'module/rds/migrations');
const LEGACY_CHECKSUMS = new Map([
  ['046', new Set(['db285e416225fb6a1b1ec009e7ec01add9679762c773d23e03fe7d0ff0fb712b'])],
]);

function migrationFiles() {
  return fs.readdirSync(migrationDir).filter((name) => /^\d+_.*\.sql$/.test(name)).sort();
}

function statements(sql) {
  return sql.split(/;\s*(?:\n|$)/).map((statement) => statement.trim()).filter(Boolean);
}

// Check the stored checksum before executing any DDL. Several MySQL ALTER
// statements cannot be applied a second time once their columns exist.
export async function applyMigration(client, file) {
  if (!/^\d+_[a-z0-9_-]+\.sql$/.test(file)) throw new Error('Invalid migration name');
  const version = file.slice(0, file.indexOf('_'));
  const name = file.slice(file.indexOf('_') + 1, -'.sql'.length).replaceAll('_', ' ');
  const sql = fs.readFileSync(path.join(migrationDir, file), 'utf8');
  const checksum = crypto.createHash('sha256').update(sql).digest('hex');
  const [migrationTable] = await client.query(
    `SELECT COUNT(*) AS count
       FROM information_schema.TABLES
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'weacon_schema_migrations'`,
  );
  if (Number(migrationTable[0].count) > 0) {
    const [rows] = await client.query(
      'SELECT checksum FROM weacon_schema_migrations WHERE version = ?',
      [version],
    );
    if (rows[0]?.checksum === checksum || LEGACY_CHECKSUMS.get(version)?.has(rows[0]?.checksum)) return null;
    if (rows[0]) throw new Error(`Migration checksum mismatch: ${file}`);
  }
  for (const statement of statements(sql)) await client.query(statement);
  await client.query(
    'INSERT INTO weacon_schema_migrations (version, name, checksum) VALUES (?, ?, ?)',
    [version, name, checksum],
  );
  return { version, name, checksum };
}

async function main() {
  const client = await mysql.createConnection({
    ...databaseSettings(), timezone: 'Z', namedPlaceholders: true,
  });
  try {
    await client.query("SET time_zone = '+00:00'");
    const [[lock]] = await client.query("SELECT GET_LOCK(CONCAT('weacon:', SHA1(DATABASE())), 30) AS acquired");
    if (lock.acquired !== 1) throw new Error('Could not acquire schema migration lock');
    const [[initial]] = await client.query(
      'SELECT COUNT(*) AS tables_found FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE()',
    );
    const empty = Number(initial.tables_found) === 0;
    const applied = [];
    for (const file of migrationFiles()) {
      const record = await applyMigration(client, file);
      if (record) applied.push(record);
    }
    // Only a new, empty schema has no prior writers, IDs or bindings to migrate.
    // Existing deployments keep their explicit stopped-writer migration path.
    if (empty) {
      await client.execute(
        'INSERT INTO weacon_platform_settings (setting_key, setting_value) VALUES (?, ?)',
        ['agent-config-storage-v1', 'unified'],
      );
    }
    console.log(JSON.stringify({ applied }, null, 2));
  } finally {
    await client.end();
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
