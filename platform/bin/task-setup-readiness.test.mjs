import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { blockingSetupFailure } from '../module/tasks/setup-readiness.js';

const platformRoot = path.resolve(import.meta.dirname, '..');
const registry = fs.readFileSync(path.join(platformRoot, 'module/tasks/registry.ts'), 'utf8');
const lifecycle = registry.slice(
	registry.indexOf('export async function updateTaskSetupLifecycle'),
	registry.indexOf('/** Delete a task', registry.indexOf('export async function updateTaskSetupLifecycle')),
);
const callbackRoute = fs.readFileSync(path.join(platformRoot, 'app/api/callback/route.ts'), 'utf8');
const agentTasks = fs.readFileSync(path.join(platformRoot, '../weacon-agent/src/actions/tasks.ts'), 'utf8');

test('tasks without blocking setup become conversationally ready at worktree completion', () => {
	assert.match(lifecycle, /status = IF\(\? = 1, 'preparing', 'ready'\), setup_blocking = \?/);
	assert.match(lifecycle, /setup_status = 'running', status = IF\(setup_blocking = 1, 'preparing', 'ready'\)/);
});

test('finishing blocking setup makes the task ready while non-blocking setup continues', () => {
	const blockingDone = lifecycle.slice(
		lifecycle.indexOf("stage === 'setup-blocking-done'"),
		lifecycle.indexOf("stage === 'setup-blocking-failed'"),
	);
	assert.match(blockingDone, /setup_status = 'blocking_succeeded', status = 'ready'/);
	assert.doesNotMatch(blockingDone, /status = 'preparing'/);
});

test('cancelling after every blocking step completed preserves conversational readiness', () => {
	const cancelled = lifecycle.slice(
		lifecycle.indexOf("stage === 'cancelled'"),
		lifecycle.indexOf("stage === 'done'"),
	);
	assert.match(cancelled, /payload\.blockingCompleted === true/);
	assert.match(cancelled, /setup_status IN \('blocking_succeeded', 'succeeded', 'warning'\)/);
	assert.match(cancelled, /IF\(\? = 1, 'blocking_succeeded'/);
	assert.match(cancelled, /'ready', IF\(worktree_status = 'ready', 'setup_failed', 'failed'\)/);
});

test('automation retry terminal callbacks reconcile the task setup lifecycle', () => {
	assert.match(callbackRoute, /if \(localOnly && taskId\)/);
	assert.doesNotMatch(callbackRoute, /localOnly && body\.actionType === 'task-create' && taskId/);
	const localBranch = callbackRoute.slice(
		callbackRoute.indexOf('const isHookAction'),
		callbackRoute.indexOf('const recorded = await recordCallback'),
	);
	assert.match(localBranch, /await applyGroupSetupLifecycle/);
	assert.doesNotMatch(localBranch, /catch\s*\(/);
	assert.match(agentTasks, /const currentSteps = listTaskAutomationRuns\(taskId, resolved\.steps\)/);
	assert.match(agentTasks, /await report\(blockingFailure \? 'failed' : 'done'/);
});

test('a fully successful retry clears setup failure and reopens the blocking chat gate', () => {
	const done = lifecycle.slice(
		lifecycle.indexOf("stage === 'done'"),
		lifecycle.indexOf("stage === 'failed'"),
	);
	assert.match(done, /setup_status = \?, setup_error = NULL/);
	assert.match(done, /'ready_with_warnings', 'ready'/);
	assert.deepEqual(blockingSetupFailure({
		setup_blocking: 1,
		setup_status: 'failed',
		setup_error: 'install failed',
	}), {
		code: 'TASK_SETUP_FAILED',
		error: 'install failed',
		setupStatus: 'failed',
	});
	assert.equal(blockingSetupFailure({
		setup_blocking: 1,
		setup_status: 'succeeded',
		setup_error: null,
	}), null);
	assert.equal(blockingSetupFailure({
		setup_blocking: 1,
		setup_status: 'warning',
		setup_error: null,
	}), null);
});
