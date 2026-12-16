import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const directory = path.dirname(fileURLToPath(import.meta.url));
const filesSource = fs.readFileSync(path.resolve(directory, '../module/agents/files.ts'), 'utf8');
const registrySource = fs.readFileSync(path.resolve(directory, '../module/agents/registry.ts'), 'utf8');

test('file download chunks explicitly skip RDS action persistence', () => {
	const binaryReader = filesSource.match(/export async function readAgentFileBinaryChunk[\s\S]*?\n}/)?.[0] ?? '';
	assert.match(binaryReader, /persist: false/);
	assert.match(binaryReader, /allowReverse = false/);
	assert.match(binaryReader, /directOnly: !allowReverse/);
	assert.match(filesSource, /options\?\.directOnly && agent\.device_type === 'local'/);
	assert.match(registrySource, /const persist = !UNLOGGED_QUERY_ACTIONS\.has\(action\.type\) && \(opts\.persist \?\? !EPHEMERAL_ACTIONS\.has\(action\.type\)\)/);
});
