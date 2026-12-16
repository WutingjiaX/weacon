import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

const platformRoot = path.resolve(import.meta.dirname, '..');
const registry = fs.readFileSync(path.join(platformRoot, 'module/tasks/registry.ts'), 'utf8');
const callbackRoute = fs.readFileSync(path.join(platformRoot, 'app/api/callback/route.ts'), 'utf8');

const appendTaskRepo = registry.slice(
	registry.indexOf('export async function appendTaskRepo'),
	registry.indexOf('export interface ViewerTask'),
);
const callbackHandler = callbackRoute.slice(
	callbackRoute.indexOf("body.actionType === 'task-add-repo'"),
	callbackRoute.indexOf('return NextResponse.json({ ok: true', callbackRoute.indexOf("body.actionType === 'task-add-repo'")),
);

test('adding a task repo locks and updates cwd plus repos in one transaction', () => {
	assert.match(appendTaskRepo, /withWeaconTransaction/);
	assert.match(appendTaskRepo, /SELECT \* FROM weacon_tasks WHERE task_id = \? FOR UPDATE/);
	assert.match(appendTaskRepo, /transaction\.execute\([\s\S]*UPDATE weacon_task_chats/);
	assert.match(appendTaskRepo, /transaction\.execute\([\s\S]*UPDATE weacon_tasks/);
	assert.match(appendTaskRepo, /JSON_REMOVE\(COALESCE\(settings_json, JSON_OBJECT\(\)\), '\$\.cwdRepo'\)/);
	assert.match(appendTaskRepo, /LEFT\([\s\S]*CHAR_LENGTH\(\?\) \+ 1[\s\S]*= CONCAT\(\?, '\/'\)/);
	assert.doesNotMatch(appendTaskRepo, /'\$\.cwdRepo', \?/);
	assert.doesNotMatch(appendTaskRepo, /LIKE CONCAT/);
});

test('task-add-repo callback propagates state-write failures for durable retry', () => {
	assert.match(callbackHandler, /await appendTaskRepo/);
	assert.doesNotMatch(callbackHandler, /catch\s*\(/);
});
