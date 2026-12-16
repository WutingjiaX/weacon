import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const platformRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function sourceFiles(root) {
	const files = [];
	for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
		const target = path.join(root, entry.name);
		if (entry.isDirectory()) files.push(...sourceFiles(target));
		else if (/\.(?:ts|tsx)$/.test(entry.name)) files.push(target);
	}
	return files;
}

function difference(left, right) {
	return [...left].filter((value) => !right.has(value)).sort();
}

test('RDS allowlist covers runtime SQL and migrated Weacon tables', () => {
	const rdsSource = fs.readFileSync(path.join(platformRoot, 'module', 'rds', 'index.ts'), 'utf8');
	const allowlistBlock = rdsSource.match(/const WEACON_TABLES = new Set\(\[([\s\S]*?)\]\)/)?.[1];
	assert.ok(allowlistBlock, 'WEACON_TABLES declaration not found');
	const allowlist = new Set([...allowlistBlock.matchAll(/weacon_[a-z0-9_]+/g)].map((match) => match[0]));

	const runtimeTables = new Set();
	const sqlTablePattern = /\b(?:from|join|into|update|delete\s+from)\s+`?(weacon_[a-z0-9_]+)/gi;
	for (const root of ['app', 'module']) {
		for (const file of sourceFiles(path.join(platformRoot, root))) {
			const source = fs.readFileSync(file, 'utf8');
			for (const match of source.matchAll(sqlTablePattern)) runtimeTables.add(match[1].toLowerCase());
		}
	}

	const migratedTables = new Set();
	const migrationDir = path.join(platformRoot, 'module', 'rds', 'migrations');
	for (const entry of fs.readdirSync(migrationDir)) {
		if (!entry.endsWith('.sql')) continue;
		const migration = fs.readFileSync(path.join(migrationDir, entry), 'utf8');
		for (const match of migration.matchAll(/CREATE TABLE IF NOT EXISTS `?(weacon_[a-z0-9_]+)/gi)) {
			migratedTables.add(match[1].toLowerCase());
		}
	}

	assert.deepEqual(difference(runtimeTables, allowlist), [], 'runtime SQL references non-allowlisted tables');
	assert.deepEqual(difference(migratedTables, allowlist), [], 'migrations create non-allowlisted tables');
});
