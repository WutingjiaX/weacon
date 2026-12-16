import { currentSchema } from './schema-test-contract.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const registry = fs.readFileSync(path.join(root, 'module/agents/registry.ts'), 'utf8');
const keys = fs.readFileSync(path.join(root, 'module/devbox/keys.ts'), 'utf8');
const runtimeSchema = fs.readFileSync(path.join(root, 'module/rds/schema.ts'), 'utf8');
const deployCli = fs.readFileSync(path.join(root, 'bin/weacon-platform.js'), 'utf8');
const migrationCli = fs.readFileSync(path.join(root, 'bin/migrate-rds-schema.mjs'), 'utf8');

test('existing agents and binding keys remain DevBox/direct-http by default', () => {
  assert.match(keys, /deviceType: DeviceType = 'devbox'/);
  assert.match(registry, /input\.deviceType \?\? 'devbox'/);
  assert.match(registry, /input\.deviceType === 'local' \? 'reverse-sse' : 'direct-http'/);
});

test('migration runner accepts only the known legacy checksum for migration 046', () => {
  assert.match(migrationCli, /\['046', new Set\(\['db285e416225fb6a1b1ec009e7ec01add9679762c773d23e03fe7d0ff0fb712b'\]\)\]/);
  assert.match(migrationCli, /LEGACY_CHECKSUMS\.get\(version\)\?\.has\(rows\[0\]\?\.checksum\)/);
});

test('only explicitly local agents use reverse dispatch', () => {
  assert.match(registry, /if \(agent\.device_type === 'local'\)/);
  assert.match(registry, /dispatchReverseAction/);
  assert.match(registry, /const url = `http:\/\/\$\{agent\.ip\}:\$\{agent\.port\}\/action`/);
});

test('runtime and deployment CLI require the same schema migration', () => {
  const expected = /EXPECTED_VERSION = '([^']+)'[\s\S]*?EXPECTED_CHECKSUM = '([^']+)'/;
  assert.deepEqual(runtimeSchema.match(expected)?.slice(1), deployCli.match(expected)?.slice(1));
  const compatible = /const COMPATIBLE_SCHEMAS = new Map\(\[([\s\S]*?)\]\)/;
  const normalize = (value) => value?.replace(/\s+/g, '');
  assert.equal(normalize(runtimeSchema.match(compatible)?.[1]), normalize(deployCli.match(compatible)?.[1]));
  assert.match(runtimeSchema, /ALLOW_NEWER_MIGRATIONS = true/);
  assert.match(deployCli, /ALLOW_NEWER_MIGRATIONS = true/);
  assert.match(runtimeSchema, /assertAppliedMigration\('Weacon Platform', EXPECTED_VERSION, EXPECTED_CHECKSUM\)/);
  assert.match(deployCli, /rows\.find\(\(row\) => row\.version === EXPECTED_VERSION\)/);
  assert.match(runtimeSchema, /\['035', '82b613cae0117293de2220403d4e5fc20a281af902f0cf7bbf79df70e23eee98'\]/);
  assert.ok(runtimeSchema.includes(`EXPECTED_VERSION = '${currentSchema.version}'`));
  assert.ok(runtimeSchema.includes(`EXPECTED_CHECKSUM = '${currentSchema.checksum}'`));
  assert.match(runtimeSchema, /ensureClaudeAutoContinueSchema/);
});
