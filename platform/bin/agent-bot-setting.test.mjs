import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

const root = path.resolve(import.meta.dirname, '..');
const read = (file) => fs.readFileSync(path.join(root, file), 'utf8');

test('agent bot-setting authenticates machine ownership and exposes create and poll operations', () => {
	const route = read('app/api/agents/bot-setting/route.ts');
	assert.match(route, /authenticateBoundAgent/);
	assert.match(route, /startProvisioning\(ownerSsoId, name\)/);
	assert.match(route, /pollProvisioning\(ownerSsoId, jobId\)/);
});

test('agent bot-setting updates only explicitly supplied config sections and fields', () => {
	const route = read('app/api/agents/bot-setting/route.ts');
	const registry = read('module/user-bots/registry.ts');
	assert.match(route, /section\(config, 'privateChat'\)/);
	assert.match(route, /section\(config, 'groupChat'\)/);
	assert.match(route, /Object\.prototype\.hasOwnProperty/);
	assert.match(route, /必须是 boolean/);
	assert.match(route, /updateUserBotConfig/);
	assert.match(registry, /expectedConfigVersion/);
	assert.match(registry, /FOR UPDATE/);
	assert.match(registry, /UPDATE weacon_user_bots SET owner_open_id/);
});

test('agent bot-setting exposes owner-scoped cancellation', () => {
	const route = read('app/api/agents/bot-setting/route.ts');
	const jobs = read('module/user-bots/provisioning/jobs.ts');
	assert.match(route, /body\.operation === 'cancel'/);
	assert.match(route, /cancelProvisioning\(ownerSsoId, jobId\)/);
	assert.match(jobs, /job\.cancelRequested = true/);
	assert.match(jobs, /if \(job\.cancelRequested\) \{ job\.jar\.clear\(\); jobs\.delete\(job\.id\); \}/);
});
